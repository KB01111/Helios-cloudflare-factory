import type { AgentRoleId } from '../../../shared/helios/agents';
import type {
	McpPermissionScope,
	McpServerRegistration,
	McpToolCapability,
} from '../../../shared/helios/github-mcp-security';
import { SsrfGuard } from '../security/ssrf-guard';
import type {
	AgentMcpPolicy,
	McpLocalToolHandler,
	McpServerCatalogEntry,
	McpToolCallResult,
} from './types';

// ========================================
// BUILT-IN MCP SERVER IDS
// ========================================

export const BUILT_IN_MCP_SERVER_IDS = {
	GITHUB: 'helios-mcp-github',
	CLOUDFLARE_DOCS: 'helios-mcp-cloudflare-docs',
	TECH_DOCS: 'helios-mcp-tech-docs',
	BROWSER_AUTOMATION: 'helios-mcp-browser-automation',
	DATABASE_INSPECTION: 'helios-mcp-database-inspection',
	EXTERNAL_DEV_TOOLS: 'helios-mcp-external-dev-tools',
} as const;

export const CLOUDFLARE_DOCS_MCP_URL = 'https://docs.mcp.cloudflare.com/mcp';

export const DEFAULT_TECH_DOCS_ALLOWLIST: ReadonlyArray<string> = [
	'developers.cloudflare.com',
	'docs.mcp.cloudflare.com',
	'developer.mozilla.org',
	'react.dev',
	'zod.dev',
	'hono.dev',
	'orm.drizzle.team',
	'bun.sh',
	'nodejs.org',
	'docs.python.org',
	'doc.rust-lang.org',
	'nextjs.org',
	'tailwindcss.com',
	'vitejs.dev',
];

// ========================================
// 4. BROWSER AUTOMATION FREE-TIER BUDGET GUARD (10 MIN/DAY)
// ========================================

export const FREE_BROWSER_RUN_DAILY_SECONDS = 600; // 10 minutes/day on Cloudflare Browser Run Free

export interface BrowserBudgetStatus {
	readonly dateUtc: string;
	readonly usedSeconds: number;
	readonly remainingSeconds: number;
	readonly limitSeconds: number;
	readonly exhausted: boolean;
}

export class BrowserAutomationBudgetGuard {
	private readonly maxDailySeconds: number;
	private usageByDate = new Map<string, number>();

	constructor(maxDailySeconds = FREE_BROWSER_RUN_DAILY_SECONDS) {
		this.maxDailySeconds = maxDailySeconds;
	}

	public getStatus(now = new Date()): BrowserBudgetStatus {
		const dateUtc = now.toISOString().slice(0, 10);
		const usedSeconds = this.usageByDate.get(dateUtc) ?? 0;
		const remainingSeconds = Math.max(0, this.maxDailySeconds - usedSeconds);
		return {
			dateUtc,
			usedSeconds,
			remainingSeconds,
			limitSeconds: this.maxDailySeconds,
			exhausted: remainingSeconds <= 0,
		};
	}

	public tryConsume(
		estimatedSeconds: number,
		now = new Date(),
	): {
		readonly allowed: boolean;
		readonly status: BrowserBudgetStatus;
		readonly fallbackRecommendation?: string;
	} {
		const safeSeconds = Math.max(1, Math.ceil(estimatedSeconds));
		const current = this.getStatus(now);
		if (current.usedSeconds + safeSeconds > this.maxDailySeconds) {
			return {
				allowed: false,
				status: current,
				fallbackRecommendation:
					'Cloudflare Browser Run free 10-minute/day allowance would be exceeded; route browser check to ephemeral Modal/local sandbox Playwright instead.',
			};
		}

		const nextUsed = current.usedSeconds + safeSeconds;
		this.usageByDate.set(current.dateUtc, nextUsed);
		const updated = this.getStatus(now);
		return {
			allowed: true,
			status: updated,
		};
	}
}

// ========================================
// 5. DATABASE INSPECTION READ-ONLY SQL GUARD
// ========================================

export interface SqlReadOnlyValidationResult {
	readonly allowed: boolean;
	readonly normalizedSql?: string;
	readonly reason?: string;
}

const FORBIDDEN_SQL_KEYWORDS: ReadonlyArray<RegExp> = [
	/\bINSERT\b/i,
	/\bUPDATE\b/i,
	/\bDELETE\b/i,
	/\bDROP\b/i,
	/\bALTER\b/i,
	/\bCREATE\b/i,
	/\bREPLACE\b/i,
	/\bTRUNCATE\b/i,
	/\bATTACH\b/i,
	/\bDETACH\b/i,
	/\bVACUUM\b/i,
	/\bREINDEX\b/i,
	/\bBEGIN\b/i,
	/\bCOMMIT\b/i,
	/\bROLLBACK\b/i,
	/\bSAVEPOINT\b/i,
	/\bGRANT\b/i,
	/\bREVOKE\b/i,
	/\bLOAD_EXTENSION\b/i,
];

function stripSqlCommentsAndLiteralsForScan(sql: string): string {
	// Replace single-quoted string literals with empty literals to avoid false positives on text values
	const withoutStrings = sql.replace(/'(?:''|[^'])*'/g, "''");
	// Strip -- line comments and /* */ block comments so hidden statements are exposed or rejected
	return withoutStrings
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/--[^\r\n]*/g, ' ');
}

export function validateReadOnlySqlQuery(rawSql: string): SqlReadOnlyValidationResult {
	if (typeof rawSql !== 'string' || rawSql.trim().length === 0) {
		return { allowed: false, reason: 'SQL query must be a non-empty string.' };
	}

	if (rawSql.includes('\0')) {
		return { allowed: false, reason: 'SQL query contains null bytes.' };
	}

	const trimmed = rawSql.trim().replace(/;+$/g, '').trim();
	const scanText = stripSqlCommentsAndLiteralsForScan(trimmed).trim();

	if (scanText.length === 0) {
		return { allowed: false, reason: 'SQL query is empty after comment stripping.' };
	}

	// Block multi-statement queries (any remaining semicolon)
	if (scanText.includes(';')) {
		return {
			allowed: false,
			reason: 'Multi-statement SQL queries are strictly forbidden in read-only inspection mode.',
		};
	}

	// Block any write / DDL / PRAGMA statements
	if (/\bPRAGMA\b/i.test(scanText)) {
		return {
			allowed: false,
			reason: 'PRAGMA statements are disallowed in free-form queries; use db_inspect_schema instead.',
		};
	}

	for (const forbidden of FORBIDDEN_SQL_KEYWORDS) {
		if (forbidden.test(scanText)) {
			return {
				allowed: false,
				reason: `Forbidden SQL keyword matched (${forbidden.source}); only read-only SELECT queries are permitted.`,
			};
		}
	}

	// Must begin with SELECT, WITH (CTE), or EXPLAIN QUERY PLAN SELECT
	const startsWithReadOnly =
		/^(?:SELECT\b|WITH\b[\s\S]*\bSELECT\b|EXPLAIN\s+(?:QUERY\s+PLAN\s+)?SELECT\b)/i.test(
			scanText,
		);
	if (!startsWithReadOnly) {
		return {
			allowed: false,
			reason: 'Only SELECT, WITH ... SELECT, or EXPLAIN QUERY PLAN SELECT queries are allowed.',
		};
	}

	return {
		allowed: true,
		normalizedSql: trimmed,
	};
}

// ========================================
// WORKER-SAFE CATALOG BUILDER OPTIONS
// ========================================

export interface DatabaseInspectorAdapter {
	readonly listTables: () => Promise<Array<{ readonly name: string; readonly sql: string }>>;
	readonly executeReadOnlySelect: (
		sql: string,
		limit: number,
	) => Promise<Array<Record<string, unknown>>>;
}

export interface BrowserAutomationAdapter {
	readonly navigateAndSnapshot: (params: {
		readonly url: string;
		readonly backend: 'cloudflare_browser_run' | 'sandbox_playwright';
	}) => Promise<{ readonly title: string; readonly textSnapshot: string; readonly durationSeconds: number }>;
	readonly checkConsoleErrors: (params: {
		readonly url: string;
		readonly backend: 'cloudflare_browser_run' | 'sandbox_playwright';
	}) => Promise<{ readonly errors: string[]; readonly durationSeconds: number }>;
}

export interface GitHubMcpAdapter {
	readonly getRepo?: (owner: string, repo: string) => Promise<Record<string, unknown>>;
	readonly listPullRequests?: (owner: string, repo: string) => Promise<Array<Record<string, unknown>>>;
	readonly listIssues?: (owner: string, repo: string) => Promise<Array<Record<string, unknown>>>;
}

export interface BuiltInCatalogOptions {
	readonly userId: string;
	readonly projectId?: string;
	readonly nowIso?: string;
	readonly fetchFn?: typeof fetch;
	readonly techDocsAllowedDomains?: ReadonlyArray<string>;
	readonly browserBudgetGuard?: BrowserAutomationBudgetGuard;
	readonly browserAdapter?: BrowserAutomationAdapter;
	readonly dbAdapter?: DatabaseInspectorAdapter;
	readonly githubAdapter?: GitHubMcpAdapter;
	readonly allowLocalDevBrowserHttp?: boolean;
}

function makeTextResult(text: string, isError = false): McpToolCallResult {
	return {
		isError,
		content: [{ type: 'text', text }],
	};
}

function createGitHubLocalHandler(adapter?: GitHubMcpAdapter): McpLocalToolHandler {
	return async (toolName, args) => {
		const owner = typeof args.owner === 'string' ? args.owner.trim() : '';
		const repo = typeof args.repo === 'string' ? args.repo.trim() : '';
		if (!owner || !repo) {
			return makeTextResult('Missing required string arguments: owner and repo.', true);
		}
		if (!adapter) {
			return makeTextResult(
				JSON.stringify({
					status: 'unconfigured_adapter',
					toolName,
					repository: `${owner}/${repo}`,
					note: 'Connect a GitHub App installation or PAT via Helios Secrets to execute live GitHub MCP calls.',
				}),
			);
		}

		if (toolName === 'github_get_repo' && adapter.getRepo) {
			const data = await adapter.getRepo(owner, repo);
			return makeTextResult(JSON.stringify(data));
		}
		if (toolName === 'github_list_pull_requests' && adapter.listPullRequests) {
			const data = await adapter.listPullRequests(owner, repo);
			return makeTextResult(JSON.stringify(data));
		}
		if (toolName === 'github_list_issues' && adapter.listIssues) {
			const data = await adapter.listIssues(owner, repo);
			return makeTextResult(JSON.stringify(data));
		}

		return makeTextResult(`Unsupported GitHub MCP tool "${toolName}".`, true);
	};
}

function createTechDocsLocalHandler(options: {
	readonly allowedDomains: ReadonlyArray<string>;
	readonly fetchFn: typeof fetch;
}): McpLocalToolHandler {
	const ssrfGuard = new SsrfGuard({
		allowLocalDevHttp: false,
		allowedDomains: options.allowedDomains,
	});

	return async (toolName, args) => {
		if (toolName !== 'fetch_technical_doc' && toolName !== 'fetch_llms_txt') {
			return makeTextResult(`Unsupported tech-docs tool "${toolName}".`, true);
		}

		const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
		const ssrf = ssrfGuard.validate(rawUrl);
		if (!ssrf.allowed || !ssrf.normalizedUrl) {
			return makeTextResult(
				`Blocked technical documentation URL: ${ssrf.reason ?? 'disallowed URL'}`,
				true,
			);
		}

		const response = await options.fetchFn(ssrf.normalizedUrl, {
			method: 'GET',
			headers: { Accept: 'text/markdown, text/plain, text/html' },
		});
		if (!response.ok) {
			return makeTextResult(
				`Documentation fetch failed with HTTP ${response.status}.`,
				true,
			);
		}
		const body = await response.text();
		const maxBytes = 40_000;
		return makeTextResult(body.slice(0, maxBytes));
	};
}

function createBrowserAutomationLocalHandler(options: {
	readonly budgetGuard: BrowserAutomationBudgetGuard;
	readonly adapter?: BrowserAutomationAdapter;
	readonly allowLocalDevHttp?: boolean;
}): McpLocalToolHandler {
	const ssrfGuard = new SsrfGuard({
		allowLocalDevHttp: options.allowLocalDevHttp ?? false,
	});

	return async (toolName, args) => {
		const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
		const ssrf = ssrfGuard.validate(rawUrl);
		if (!ssrf.allowed || !ssrf.normalizedUrl) {
			return makeTextResult(
				`Browser target URL blocked by SSRF guard: ${ssrf.reason ?? 'disallowed URL'}`,
				true,
			);
		}

		const requestedBackend =
			args.backend === 'sandbox_playwright'
				? 'sandbox_playwright'
				: 'cloudflare_browser_run';
		const estimatedSeconds =
			typeof args.estimatedSeconds === 'number' && args.estimatedSeconds > 0
				? args.estimatedSeconds
				: 15;

		if (requestedBackend === 'cloudflare_browser_run') {
			const budget = options.budgetGuard.tryConsume(estimatedSeconds);
			if (!budget.allowed) {
				return makeTextResult(
					JSON.stringify({
						error: 'BROWSER_RUN_FREE_BUDGET_EXCEEDED',
						remainingSeconds: budget.status.remainingSeconds,
						limitSeconds: budget.status.limitSeconds,
						recommendation: budget.fallbackRecommendation,
					}),
					true,
				);
			}
		}

		if (!options.adapter) {
			return makeTextResult(
				JSON.stringify({
					toolName,
					url: ssrf.normalizedUrl,
					backend: requestedBackend,
					budgetRemainingSeconds: options.budgetGuard.getStatus().remainingSeconds,
					status: 'adapter_not_attached',
				}),
			);
		}

		if (toolName === 'browser_navigate_and_snapshot') {
			const snap = await options.adapter.navigateAndSnapshot({
				url: ssrf.normalizedUrl,
				backend: requestedBackend,
			});
			return makeTextResult(JSON.stringify(snap));
		}

		if (toolName === 'browser_check_console_errors') {
			const result = await options.adapter.checkConsoleErrors({
				url: ssrf.normalizedUrl,
				backend: requestedBackend,
			});
			return makeTextResult(JSON.stringify(result));
		}

		return makeTextResult(`Unsupported browser automation tool "${toolName}".`, true);
	};
}

function createDatabaseInspectionLocalHandler(
	adapter?: DatabaseInspectorAdapter,
): McpLocalToolHandler {
	return async (toolName, args) => {
		if (toolName === 'db_inspect_schema') {
			if (!adapter) {
				return makeTextResult(
					JSON.stringify({
						status: 'adapter_not_attached',
						tables: [],
					}),
				);
			}
			const tables = await adapter.listTables();
			return makeTextResult(JSON.stringify({ tables }));
		}

		if (toolName === 'db_readonly_query') {
			const rawSql = typeof args.sql === 'string' ? args.sql : '';
			const validation = validateReadOnlySqlQuery(rawSql);
			if (!validation.allowed || !validation.normalizedSql) {
				return makeTextResult(
					`SQL query rejected by read-only guard: ${validation.reason ?? 'disallowed SQL'}`,
					true,
				);
			}
			const requestedLimit =
				typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit > 0
					? Math.min(args.limit, 100)
					: 50;

			if (!adapter) {
				return makeTextResult(
					JSON.stringify({
						status: 'adapter_not_attached',
						validatedSql: validation.normalizedSql,
						limit: requestedLimit,
						rows: [],
					}),
				);
			}

			const rows = await adapter.executeReadOnlySelect(
				validation.normalizedSql,
				requestedLimit,
			);
			return makeTextResult(
				JSON.stringify({
					rowCount: rows.length,
					limit: requestedLimit,
					rows: rows.slice(0, requestedLimit),
				}),
			);
		}

		return makeTextResult(`Unsupported database inspection tool "${toolName}".`, true);
	};
}

/**
 * Template helper to build a strictly scoped, SSRF-validated external developer MCP server registration.
 */
export function createApprovedExternalMcpServer(input: {
	readonly id: string;
	readonly userId: string;
	readonly projectId?: string;
	readonly name: string;
	readonly description: string;
	readonly endpointUrl: string;
	readonly allowedDomains: ReadonlyArray<string>;
	readonly agentRoleAllowlist: ReadonlyArray<AgentRoleId>;
	readonly allowedTools: ReadonlyArray<string>;
	readonly capabilities?: ReadonlyArray<McpToolCapability>;
	readonly permissions?: ReadonlyArray<McpPermissionScope>;
	readonly authType?: 'none' | 'bearer_secret' | 'oauth' | 'custom_header';
	readonly secretRefId?: string;
	readonly requiresApproval?: boolean;
	readonly freeOnlyApproved?: boolean;
	readonly nowIso?: string;
}): McpServerCatalogEntry {
	const guard = new SsrfGuard({
		allowLocalDevHttp: false,
		allowedDomains: input.allowedDomains,
	});
	const check = guard.validate(input.endpointUrl);
	if (!check.allowed) {
		throw new Error(
			`External MCP server "${input.id}" failed SSRF/domain validation: ${check.reason ?? 'disallowed URL'}`,
		);
	}

	const now = input.nowIso ?? new Date().toISOString();
	const registration: McpServerRegistration = {
		id: input.id,
		userId: input.userId,
		...(input.projectId ? { projectId: input.projectId } : {}),
		name: input.name,
		description: input.description,
		transport: 'streamable_http',
		endpointUrl: check.normalizedUrl,
		authType: input.authType ?? 'none',
		...(input.secretRefId ? { secretRefId: input.secretRefId } : {}),
		permissions: [...(input.permissions ?? ['read_only'])],
		agentRoleAllowlist: [...input.agentRoleAllowlist],
		allowedTools: [...input.allowedTools],
		deniedTools: [],
		capabilities: [...(input.capabilities ?? [])],
		requiresApproval: input.requiresApproval ?? true,
		freeOnlyApproved: input.freeOnlyApproved ?? true,
		timeoutMs: 30_000,
		status: 'active',
		createdAt: now,
		updatedAt: now,
	};

	return {
		id: registration.id,
		category: 'external_developer_tool',
		registration,
		freeTierNote:
			'User-approved external Streamable HTTP MCP server; egress restricted to explicit domain allowlist.',
		egressAllowedDomains: [...input.allowedDomains],
	};
}

export function createBuiltInMcpCatalog(
	options: BuiltInCatalogOptions,
): McpServerCatalogEntry[] {
	const now = options.nowIso ?? new Date().toISOString();
	const fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
	const techDocsDomains =
		options.techDocsAllowedDomains ?? DEFAULT_TECH_DOCS_ALLOWLIST;
	const browserBudgetGuard =
		options.browserBudgetGuard ?? new BrowserAutomationBudgetGuard();

	// 1. GitHub MCP Integration
	const githubEntry: McpServerCatalogEntry = {
		id: BUILT_IN_MCP_SERVER_IDS.GITHUB,
		category: 'github',
		freeTierNote:
			'Uses GitHub Free REST/GraphQL API (5,000 req/hr authenticated). Write actions require explicit approval.',
		egressAllowedDomains: ['api.github.com'],
		localHandler: createGitHubLocalHandler(options.githubAdapter),
		registration: {
			id: BUILT_IN_MCP_SERVER_IDS.GITHUB,
			userId: options.userId,
			...(options.projectId ? { projectId: options.projectId } : {}),
			name: 'GitHub Repository MCP',
			description:
				'Scoped repository metadata, pull requests, diffs, and issues integration via GitHub API.',
			transport: 'streamable_http',
			authType: 'bearer_secret',
			permissions: ['read_only', 'read_write'],
			agentRoleAllowlist: [
				'software_architect',
				'project_manager',
				'frontend_engineer',
				'backend_engineer',
				'code_reviewer',
				'devops_engineer',
			],
			allowedTools: [
				'github_get_repo',
				'github_list_pull_requests',
				'github_list_issues',
			],
			deniedTools: ['github_delete_repo', 'github_force_push_main'],
			capabilities: [
				{
					name: 'github_get_repo',
					description: 'Inspect repository metadata and default branch.',
					inputSchema: {
						type: 'object',
						properties: {
							owner: { type: 'string' },
							repo: { type: 'string' },
						},
						required: ['owner', 'repo'],
					},
					readOnly: true,
					destructive: false,
					requiresApproval: false,
				},
				{
					name: 'github_list_pull_requests',
					description: 'List open pull requests for a repository.',
					inputSchema: {
						type: 'object',
						properties: {
							owner: { type: 'string' },
							repo: { type: 'string' },
						},
						required: ['owner', 'repo'],
					},
					readOnly: true,
					destructive: false,
					requiresApproval: false,
				},
				{
					name: 'github_list_issues',
					description: 'List open issues for a repository.',
					inputSchema: {
						type: 'object',
						properties: {
							owner: { type: 'string' },
							repo: { type: 'string' },
						},
						required: ['owner', 'repo'],
					},
					readOnly: true,
					destructive: false,
					requiresApproval: false,
				},
			],
			requiresApproval: false,
			freeOnlyApproved: true,
			timeoutMs: 20_000,
			status: 'active',
			createdAt: now,
			updatedAt: now,
		},
	};

	// 2. Cloudflare Documentation MCP (https://docs.mcp.cloudflare.com/mcp)
	const cloudflareDocsEntry: McpServerCatalogEntry = {
		id: BUILT_IN_MCP_SERVER_IDS.CLOUDFLARE_DOCS,
		category: 'cloudflare_docs',
		freeTierNote:
			'Official public Cloudflare Documentation MCP server over Streamable HTTP ($0, no API key required).',
		egressAllowedDomains: ['docs.mcp.cloudflare.com'],
		registration: {
			id: BUILT_IN_MCP_SERVER_IDS.CLOUDFLARE_DOCS,
			userId: options.userId,
			...(options.projectId ? { projectId: options.projectId } : {}),
			name: 'Cloudflare Documentation MCP',
			description:
				'Official Cloudflare developer documentation search over Streamable HTTP.',
			transport: 'streamable_http',
			endpointUrl: CLOUDFLARE_DOCS_MCP_URL,
			authType: 'none',
			permissions: ['read_only'],
			agentRoleAllowlist: [
				'software_architect',
				'backend_engineer',
				'frontend_engineer',
				'database_engineer',
				'devops_engineer',
				'security_engineer',
				'documentation_engineer',
			],
			allowedTools: [
				'search_cloudflare_documentation',
				'migrate_pages_to_workers_guide',
			],
			deniedTools: [],
			capabilities: [
				{
					name: 'search_cloudflare_documentation',
					description:
						'Search live Cloudflare Workers, D1, Durable Objects, Workflows, and AI documentation.',
					inputSchema: {
						type: 'object',
						properties: { query: { type: 'string' } },
						required: ['query'],
					},
					readOnly: true,
					destructive: false,
					requiresApproval: false,
				},
				{
					name: 'migrate_pages_to_workers_guide',
					description: 'Retrieve Cloudflare Pages to Workers migration guidance.',
					inputSchema: { type: 'object', properties: {} },
					readOnly: true,
					destructive: false,
					requiresApproval: false,
				},
			],
			requiresApproval: false,
			freeOnlyApproved: true,
			timeoutMs: 20_000,
			status: 'active',
			createdAt: now,
			updatedAt: now,
		},
	};

	// 3. Technical Documentation Retrieval MCP
	const techDocsEntry: McpServerCatalogEntry = {
		id: BUILT_IN_MCP_SERVER_IDS.TECH_DOCS,
		category: 'tech_docs',
		freeTierNote:
			'Direct HTTPS documentation & llms.txt retrieval guarded by SSRF + technical documentation domain allowlist ($0).',
		egressAllowedDomains: techDocsDomains,
		localHandler: createTechDocsLocalHandler({
			allowedDomains: techDocsDomains,
			fetchFn,
		}),
		registration: {
			id: BUILT_IN_MCP_SERVER_IDS.TECH_DOCS,
			userId: options.userId,
			...(options.projectId ? { projectId: options.projectId } : {}),
			name: 'Technical Documentation Retrieval MCP',
			description:
				'Fetches official framework/SDK documentation and llms.txt pages from allowlisted HTTPS documentation hosts.',
			transport: 'streamable_http',
			authType: 'none',
			permissions: ['read_only', 'network'],
			agentRoleAllowlist: [
				'software_architect',
				'frontend_engineer',
				'backend_engineer',
				'database_engineer',
				'ui_ux_engineer',
				'documentation_engineer',
			],
			allowedTools: ['fetch_technical_doc', 'fetch_llms_txt'],
			deniedTools: [],
			capabilities: [
				{
					name: 'fetch_technical_doc',
					description: 'Fetch a technical documentation page from an allowlisted domain.',
					inputSchema: {
						type: 'object',
						properties: { url: { type: 'string' } },
						required: ['url'],
					},
					readOnly: true,
					destructive: false,
					requiresApproval: false,
				},
				{
					name: 'fetch_llms_txt',
					description: 'Fetch an allowlisted domain llms.txt index.',
					inputSchema: {
						type: 'object',
						properties: { url: { type: 'string' } },
						required: ['url'],
					},
					readOnly: true,
					destructive: false,
					requiresApproval: false,
				},
			],
			requiresApproval: false,
			freeOnlyApproved: true,
			timeoutMs: 15_000,
			status: 'active',
			createdAt: now,
			updatedAt: now,
		},
	};

	// 4. Browser Automation MCP (budget-gated to 10 min/day free Browser Run or sandbox Playwright)
	const browserEntry: McpServerCatalogEntry = {
		id: BUILT_IN_MCP_SERVER_IDS.BROWSER_AUTOMATION,
		category: 'browser_automation',
		freeTierNote:
			'Budget-gated to Cloudflare Browser Run Free (10 min/day / 600s) with automatic fallback recommendation to sandbox Playwright.',
		egressAllowedDomains: [],
		localHandler: createBrowserAutomationLocalHandler({
			budgetGuard: browserBudgetGuard,
			adapter: options.browserAdapter,
			allowLocalDevHttp: options.allowLocalDevBrowserHttp,
		}),
		registration: {
			id: BUILT_IN_MCP_SERVER_IDS.BROWSER_AUTOMATION,
			userId: options.userId,
			...(options.projectId ? { projectId: options.projectId } : {}),
			name: 'Browser Automation MCP (Budget-Gated)',
			description:
				'Headless browser inspection & console verification gated to 10 min/day free Browser Run or sandbox Playwright.',
			transport: 'streamable_http',
			authType: 'none',
			permissions: ['read_only', 'network'],
			agentRoleAllowlist: ['qa_engineer', 'ui_ux_engineer', 'frontend_engineer'],
			allowedTools: [
				'browser_navigate_and_snapshot',
				'browser_check_console_errors',
			],
			deniedTools: [],
			capabilities: [
				{
					name: 'browser_navigate_and_snapshot',
					description:
						'Navigate to a verified HTTPS preview URL and capture DOM/text snapshot within free budget.',
					inputSchema: {
						type: 'object',
						properties: {
							url: { type: 'string' },
							backend: {
								type: 'string',
								enum: ['cloudflare_browser_run', 'sandbox_playwright'],
							},
							estimatedSeconds: { type: 'number' },
						},
						required: ['url'],
					},
					readOnly: true,
					destructive: false,
					requiresApproval: false,
				},
				{
					name: 'browser_check_console_errors',
					description:
						'Inspect console errors on a verified HTTPS preview URL within free budget.',
					inputSchema: {
						type: 'object',
						properties: {
							url: { type: 'string' },
							backend: {
								type: 'string',
								enum: ['cloudflare_browser_run', 'sandbox_playwright'],
							},
							estimatedSeconds: { type: 'number' },
						},
						required: ['url'],
					},
					readOnly: true,
					destructive: false,
					requiresApproval: false,
				},
			],
			requiresApproval: false,
			freeOnlyApproved: true,
			timeoutMs: 30_000,
			status: 'active',
			createdAt: now,
			updatedAt: now,
		},
	};

	// 5. Database Inspection MCP (read-only schema & SELECT-only query guard)
	const dbEntry: McpServerCatalogEntry = {
		id: BUILT_IN_MCP_SERVER_IDS.DATABASE_INSPECTION,
		category: 'database_inspection',
		freeTierNote:
			'Read-only D1 / SQLite schema inspection and single-statement SELECT queries (capped at 100 rows to protect D1 free row quotas).',
		egressAllowedDomains: [],
		localHandler: createDatabaseInspectionLocalHandler(options.dbAdapter),
		registration: {
			id: BUILT_IN_MCP_SERVER_IDS.DATABASE_INSPECTION,
			userId: options.userId,
			...(options.projectId ? { projectId: options.projectId } : {}),
			name: 'Database Inspection MCP (Read-Only)',
			description:
				'Read-only database schema inspection and SELECT-only query runner.',
			transport: 'streamable_http',
			authType: 'none',
			permissions: ['read_only'],
			agentRoleAllowlist: [
				'database_engineer',
				'backend_engineer',
				'software_architect',
				'qa_engineer',
				'security_engineer',
			],
			allowedTools: ['db_inspect_schema', 'db_readonly_query'],
			deniedTools: ['db_execute_write', 'db_drop_table'],
			capabilities: [
				{
					name: 'db_inspect_schema',
					description: 'List D1/SQLite table definitions in read-only mode.',
					inputSchema: { type: 'object', properties: {} },
					readOnly: true,
					destructive: false,
					requiresApproval: false,
				},
				{
					name: 'db_readonly_query',
					description:
						'Execute a validated single-statement read-only SELECT query (max 100 rows).',
					inputSchema: {
						type: 'object',
						properties: {
							sql: { type: 'string' },
							limit: { type: 'number' },
						},
						required: ['sql'],
					},
					readOnly: true,
					destructive: false,
					requiresApproval: false,
				},
			],
			requiresApproval: false,
			freeOnlyApproved: true,
			timeoutMs: 15_000,
			status: 'active',
			createdAt: now,
			updatedAt: now,
		},
	};

	// 6. Approved External Developer Tools template (disabled until user configures an endpoint)
	const externalTemplateEntry: McpServerCatalogEntry = {
		id: BUILT_IN_MCP_SERVER_IDS.EXTERNAL_DEV_TOOLS,
		category: 'external_developer_tool',
		freeTierNote:
			'Template for user-approved external Streamable HTTP developer MCP tools; requires explicit approval and HTTPS domain allowlist.',
		egressAllowedDomains: [],
		registration: {
			id: BUILT_IN_MCP_SERVER_IDS.EXTERNAL_DEV_TOOLS,
			userId: options.userId,
			...(options.projectId ? { projectId: options.projectId } : {}),
			name: 'Approved External Developer Tools (Template)',
			description:
				'Disabled template for registering custom Streamable HTTP MCP servers with strict role & tool allowlists.',
			transport: 'streamable_http',
			authType: 'bearer_secret',
			permissions: ['read_only'],
			agentRoleAllowlist: ['software_architect', 'devops_engineer'],
			allowedTools: [],
			deniedTools: [],
			capabilities: [],
			requiresApproval: true,
			freeOnlyApproved: true,
			timeoutMs: 30_000,
			status: 'disabled',
			createdAt: now,
			updatedAt: now,
		},
	};

	return [
		githubEntry,
		cloudflareDocsEntry,
		techDocsEntry,
		browserEntry,
		dbEntry,
		externalTemplateEntry,
	];
}

/**
 * Default least-privilege per-agent MCP allowlist policies.
 * Each role gets ONLY the specific tools needed for its engineering discipline.
 */
export function createDefaultAgentMcpPolicies(): AgentMcpPolicy[] {
	return [
		{
			roleId: 'product_manager',
			allowedToolsByServer: {},
		},
		{
			roleId: 'project_manager',
			allowedToolsByServer: {
				[BUILT_IN_MCP_SERVER_IDS.GITHUB]: ['github_list_issues', 'github_list_pull_requests'],
			},
		},
		{
			roleId: 'software_architect',
			allowedToolsByServer: {
				[BUILT_IN_MCP_SERVER_IDS.GITHUB]: ['github_get_repo'],
				[BUILT_IN_MCP_SERVER_IDS.CLOUDFLARE_DOCS]: [
					'search_cloudflare_documentation',
					'migrate_pages_to_workers_guide',
				],
				[BUILT_IN_MCP_SERVER_IDS.TECH_DOCS]: ['fetch_technical_doc', 'fetch_llms_txt'],
				[BUILT_IN_MCP_SERVER_IDS.DATABASE_INSPECTION]: ['db_inspect_schema'],
			},
		},
		{
			roleId: 'frontend_engineer',
			allowedToolsByServer: {
				[BUILT_IN_MCP_SERVER_IDS.CLOUDFLARE_DOCS]: ['search_cloudflare_documentation'],
				[BUILT_IN_MCP_SERVER_IDS.TECH_DOCS]: ['fetch_technical_doc', 'fetch_llms_txt'],
				[BUILT_IN_MCP_SERVER_IDS.BROWSER_AUTOMATION]: ['browser_check_console_errors'],
			},
		},
		{
			roleId: 'backend_engineer',
			allowedToolsByServer: {
				[BUILT_IN_MCP_SERVER_IDS.GITHUB]: ['github_get_repo', 'github_list_pull_requests'],
				[BUILT_IN_MCP_SERVER_IDS.CLOUDFLARE_DOCS]: ['search_cloudflare_documentation'],
				[BUILT_IN_MCP_SERVER_IDS.TECH_DOCS]: ['fetch_technical_doc', 'fetch_llms_txt'],
				[BUILT_IN_MCP_SERVER_IDS.DATABASE_INSPECTION]: [
					'db_inspect_schema',
					'db_readonly_query',
				],
			},
		},
		{
			roleId: 'database_engineer',
			allowedToolsByServer: {
				[BUILT_IN_MCP_SERVER_IDS.CLOUDFLARE_DOCS]: ['search_cloudflare_documentation'],
				[BUILT_IN_MCP_SERVER_IDS.TECH_DOCS]: ['fetch_technical_doc'],
				[BUILT_IN_MCP_SERVER_IDS.DATABASE_INSPECTION]: [
					'db_inspect_schema',
					'db_readonly_query',
				],
			},
		},
		{
			roleId: 'ui_ux_engineer',
			allowedToolsByServer: {
				[BUILT_IN_MCP_SERVER_IDS.TECH_DOCS]: ['fetch_technical_doc'],
				[BUILT_IN_MCP_SERVER_IDS.BROWSER_AUTOMATION]: [
					'browser_navigate_and_snapshot',
					'browser_check_console_errors',
				],
			},
		},
		{
			roleId: 'qa_engineer',
			allowedToolsByServer: {
				[BUILT_IN_MCP_SERVER_IDS.BROWSER_AUTOMATION]: [
					'browser_navigate_and_snapshot',
					'browser_check_console_errors',
				],
				[BUILT_IN_MCP_SERVER_IDS.DATABASE_INSPECTION]: ['db_readonly_query'],
			},
		},
		{
			roleId: 'security_engineer',
			allowedToolsByServer: {
				[BUILT_IN_MCP_SERVER_IDS.CLOUDFLARE_DOCS]: ['search_cloudflare_documentation'],
				[BUILT_IN_MCP_SERVER_IDS.DATABASE_INSPECTION]: ['db_inspect_schema'],
			},
		},
		{
			roleId: 'code_reviewer',
			allowedToolsByServer: {
				[BUILT_IN_MCP_SERVER_IDS.GITHUB]: [
					'github_get_repo',
					'github_list_pull_requests',
				],
			},
		},
		{
			roleId: 'devops_engineer',
			allowedToolsByServer: {
				[BUILT_IN_MCP_SERVER_IDS.GITHUB]: [
					'github_get_repo',
					'github_list_pull_requests',
				],
				[BUILT_IN_MCP_SERVER_IDS.CLOUDFLARE_DOCS]: [
					'search_cloudflare_documentation',
					'migrate_pages_to_workers_guide',
				],
			},
		},
		{
			roleId: 'documentation_engineer',
			allowedToolsByServer: {
				[BUILT_IN_MCP_SERVER_IDS.CLOUDFLARE_DOCS]: ['search_cloudflare_documentation'],
				[BUILT_IN_MCP_SERVER_IDS.TECH_DOCS]: ['fetch_technical_doc', 'fetch_llms_txt'],
			},
		},
	];
}
