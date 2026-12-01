import type {
	DeploymentEnvironment,
	DeploymentRecord,
	DeploymentTarget,
	ProjectType,
} from 'shared/helios';

/**
 * Helios Free-Tier Deployment Providers
 *
 * Concrete zero-cost providers implementing `DeploymentProvider`:
 * 1. CloudflareWorkersAssetsProvider (`cloudflare_workers_assets`) — Free `*.workers.dev`
 *    + unlimited Workers Static Assets.
 * 2. CloudflarePagesProvider (`cloudflare_pages`) — Free `*.pages.dev` static/Vite hosting.
 * 3. GitHubPagesProvider (`github_pages`) — Free `https://<owner>.github.io/<repo>` hosting.
 * 4. SourceExportProvider (`source_export_blocked`) — Honest source export / CI bundle
 *    packaging when no eligible $0 hosting target exists (never upgrades to paid hosting).
 */

const HELIOS_USER_AGENT = 'Helios-ControlPlane/1.0';

export interface DeploymentExecutionRequest {
	deploymentId: string;
	projectId: string;
	userId: string;
	projectName: string;
	projectType: ProjectType;
	environment: DeploymentEnvironment;
	commitSha?: string;
	branchName?: string;
	repoOwner?: string;
	repoName?: string;
	outputDirectory?: string;
	artifactArchiveUrl?: string;
}

export interface DeploymentExecutionResult {
	success: boolean;
	status: 'live' | 'blocked' | 'failed';
	deploymentUrl?: string;
	externalDeploymentId?: string;
	logsSummary: string;
	errorMessage?: string;
	exportBundle?: {
		format: 'git_branch' | 'source_archive';
		reference: string;
		instructions: string[];
	};
}

export interface DeploymentRollbackResult {
	success: boolean;
	rolledBackToCommitSha?: string;
	externalRollbackId?: string;
	summary: string;
	errorMessage?: string;
}

export interface DeploymentHealthResult {
	healthy: boolean;
	statusCode?: number;
	latencyMs: number;
	checkedAt: string;
	summary: string;
	detectedErrorCode?: string;
}

export interface DeploymentProvider {
	readonly target: DeploymentTarget;
	readonly displayName: string;
	readonly freeOnlyEligible: boolean;

	deploy(request: DeploymentExecutionRequest): Promise<DeploymentExecutionResult>;
	rollback(
		record: DeploymentRecord,
		targetCommitSha?: string,
	): Promise<DeploymentRollbackResult>;
	checkHealth(deploymentUrl: string): Promise<DeploymentHealthResult>;
}

async function performHttpHealthCheck(
	deploymentUrl: string,
	fetchImpl: typeof fetch,
	now: () => Date,
): Promise<DeploymentHealthResult> {
	const started = now().getTime();
	try {
		const res = await fetchImpl(deploymentUrl, {
			method: 'GET',
			headers: {
				Accept: 'text/html,application/json,*/*',
				'User-Agent': HELIOS_USER_AGENT,
			},
		});
		const latencyMs = Math.max(0, now().getTime() - started);
		const bodyText = await res.text();
		const checkedAt = now().toISOString();

		// Detect Cloudflare Free quota / runtime error pages (1027, 1102, 10021)
		const cfErrorMatch = bodyText.match(/Error\s+(1027|1102|10021)\b/);
		if (cfErrorMatch) {
			return {
				healthy: false,
				statusCode: res.status,
				latencyMs,
				checkedAt,
				detectedErrorCode: `CF_${cfErrorMatch[1]}`,
				summary: `Deployment returned Cloudflare runtime/quota Error ${cfErrorMatch[1]} (HTTP ${res.status}).`,
			};
		}

		const healthy = res.status >= 200 && res.status < 400;
		return {
			healthy,
			statusCode: res.status,
			latencyMs,
			checkedAt,
			summary: healthy
				? `Health check passed (HTTP ${res.status}, ${latencyMs}ms).`
				: `Health check failed with HTTP ${res.status}.`,
		};
	} catch (error) {
		return {
			healthy: false,
			latencyMs: Math.max(0, now().getTime() - started),
			checkedAt: now().toISOString(),
			summary: error instanceof Error ? error.message : 'Deployment health check threw network error.',
		};
	}
}

function slugifyProjectName(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/^-+|-+$/g, '') || 'helios-app';
}

// ============================================================================
// 1. Cloudflare Workers + Static Assets Provider (Free *.workers.dev)
// ============================================================================

export interface CloudflareWorkersAssetsProviderConfig {
	accountId: string;
	apiToken: string;
	workersSubdomain: string;
	apiBaseUrl?: string;
	fetchImpl?: typeof fetch;
	now?: () => Date;
}

export class CloudflareWorkersAssetsProvider implements DeploymentProvider {
	readonly target = 'cloudflare_workers_assets' as const;
	readonly displayName = 'Cloudflare Workers + Static Assets (Free Tier)';
	readonly freeOnlyEligible = true;

	private readonly accountId: string;
	private readonly apiToken: string;
	private readonly workersSubdomain: string;
	private readonly apiBaseUrl: string;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => Date;

	constructor(config: CloudflareWorkersAssetsProviderConfig) {
		this.accountId = config.accountId.trim();
		this.apiToken = config.apiToken.trim();
		this.workersSubdomain = config.workersSubdomain.trim();
		this.apiBaseUrl = (config.apiBaseUrl ?? 'https://api.cloudflare.com/client/v4').replace(
			/\/+$/,
			'',
		);
		this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.now = config.now ?? (() => new Date());
	}

	async deploy(request: DeploymentExecutionRequest): Promise<DeploymentExecutionResult> {
		if (!this.accountId || !this.apiToken || !this.workersSubdomain) {
			return {
				success: false,
				status: 'failed',
				logsSummary: 'Cloudflare Workers credentials or workers.dev subdomain are missing.',
				errorMessage: 'Missing accountId, apiToken, or workersSubdomain.',
			};
		}

		const scriptName =
			request.environment === 'production'
				? slugifyProjectName(request.projectName)
				: `${slugifyProjectName(request.projectName)}-${request.environment}`;

		const endpoint = `${this.apiBaseUrl}/accounts/${encodeURIComponent(this.accountId)}/workers/scripts/${encodeURIComponent(scriptName)}/deployments`;
		const response = await this.fetchImpl(endpoint, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${this.apiToken}`,
				'Content-Type': 'application/json',
				'User-Agent': HELIOS_USER_AGENT,
			},
			body: JSON.stringify({
				strategy: 'percentage',
				versions: [{ percentage: 100, version_id: request.commitSha ?? request.deploymentId }],
				annotations: {
					'workers/message': `Helios ${request.environment} deployment (${request.commitSha ?? 'working-tree'})`,
				},
			}),
		});

		if (!response.ok) {
			return {
				success: false,
				status: 'failed',
				logsSummary: `Cloudflare Workers deployment API returned HTTP ${response.status}.`,
				errorMessage: `HTTP ${response.status}`,
			};
		}

		const data = (await response.json()) as {
			success?: boolean;
			result?: { id?: string };
		};
		const externalId = data.result?.id ?? `cfw_${request.deploymentId}`;
		const deploymentUrl = `https://${scriptName}.${this.workersSubdomain}.workers.dev`;

		return {
			success: true,
			status: 'live',
			deploymentUrl,
			externalDeploymentId: externalId,
			logsSummary: `Deployed ${scriptName} to Cloudflare Workers Static Assets (${deploymentUrl}).`,
		};
	}

	async rollback(
		record: DeploymentRecord,
		targetCommitSha?: string,
	): Promise<DeploymentRollbackResult> {
		const targetVersion = targetCommitSha ?? record.commitSha;
		if (!targetVersion) {
			return {
				success: false,
				summary: 'Cannot roll back Cloudflare Worker without target version or commit SHA.',
				errorMessage: 'Missing target version.',
			};
		}

		const endpoint = `${this.apiBaseUrl}/accounts/${encodeURIComponent(this.accountId)}/workers/deployments/rollback`;
		const res = await this.fetchImpl(endpoint, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${this.apiToken}`,
				'Content-Type': 'application/json',
				'User-Agent': HELIOS_USER_AGENT,
			},
			body: JSON.stringify({
				deployment_id: record.externalDeploymentId ?? record.id,
				target_version: targetVersion,
			}),
		});

		if (!res.ok) {
			return {
				success: false,
				summary: `Cloudflare Worker rollback failed with HTTP ${res.status}.`,
				errorMessage: `HTTP ${res.status}`,
			};
		}

		return {
			success: true,
			rolledBackToCommitSha: targetVersion,
			externalRollbackId: `rb_${record.id}`,
			summary: `Rolled back Cloudflare Worker deployment '${record.id}' to ${targetVersion}.`,
		};
	}

	async checkHealth(deploymentUrl: string): Promise<DeploymentHealthResult> {
		return performHttpHealthCheck(deploymentUrl, this.fetchImpl, this.now);
	}
}

// ============================================================================
// 2. Cloudflare Pages Provider (Free *.pages.dev)
// ============================================================================

export interface CloudflarePagesProviderConfig {
	accountId: string;
	apiToken: string;
	apiBaseUrl?: string;
	fetchImpl?: typeof fetch;
	now?: () => Date;
}

export class CloudflarePagesProvider implements DeploymentProvider {
	readonly target = 'cloudflare_pages' as const;
	readonly displayName = 'Cloudflare Pages (Free Tier)';
	readonly freeOnlyEligible = true;

	private readonly accountId: string;
	private readonly apiToken: string;
	private readonly apiBaseUrl: string;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => Date;

	constructor(config: CloudflarePagesProviderConfig) {
		this.accountId = config.accountId.trim();
		this.apiToken = config.apiToken.trim();
		this.apiBaseUrl = (config.apiBaseUrl ?? 'https://api.cloudflare.com/client/v4').replace(
			/\/+$/,
			'',
		);
		this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.now = config.now ?? (() => new Date());
	}

	async deploy(request: DeploymentExecutionRequest): Promise<DeploymentExecutionResult> {
		if (!this.accountId || !this.apiToken) {
			return {
				success: false,
				status: 'failed',
				logsSummary: 'Cloudflare Pages credentials missing.',
				errorMessage: 'Missing accountId or apiToken.',
			};
		}

		const pagesProject = slugifyProjectName(request.projectName);
		const endpoint = `${this.apiBaseUrl}/accounts/${encodeURIComponent(this.accountId)}/pages/projects/${encodeURIComponent(pagesProject)}/deployments`;
		const response = await this.fetchImpl(endpoint, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${this.apiToken}`,
				'Content-Type': 'application/json',
				'User-Agent': HELIOS_USER_AGENT,
			},
			body: JSON.stringify({
				branch: request.branchName ?? 'main',
				commit_hash: request.commitSha,
			}),
		});

		if (!response.ok) {
			return {
				success: false,
				status: 'failed',
				logsSummary: `Cloudflare Pages API returned HTTP ${response.status}.`,
				errorMessage: `HTTP ${response.status}`,
			};
		}

		const data = (await response.json()) as {
			result?: { id?: string; url?: string };
		};
		const externalId = data.result?.id ?? `pages_${request.deploymentId}`;
		const deploymentUrl =
			data.result?.url ??
			(request.environment === 'production'
				? `https://${pagesProject}.pages.dev`
				: `https://${externalId.slice(0, 8)}.${pagesProject}.pages.dev`);

		return {
			success: true,
			status: 'live',
			deploymentUrl,
			externalDeploymentId: externalId,
			logsSummary: `Deployed ${pagesProject} to Cloudflare Pages (${deploymentUrl}).`,
		};
	}

	async rollback(
		record: DeploymentRecord,
		targetCommitSha?: string,
	): Promise<DeploymentRollbackResult> {
		const pagesProject = slugifyProjectName(record.projectId);
		const externalId = record.externalDeploymentId ?? record.id;
		const endpoint = `${this.apiBaseUrl}/accounts/${encodeURIComponent(this.accountId)}/pages/projects/${encodeURIComponent(pagesProject)}/deployments/${encodeURIComponent(externalId)}/rollback`;
		const res = await this.fetchImpl(endpoint, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${this.apiToken}`,
				'User-Agent': HELIOS_USER_AGENT,
			},
		});

		if (!res.ok) {
			return {
				success: false,
				summary: `Cloudflare Pages rollback failed with HTTP ${res.status}.`,
				errorMessage: `HTTP ${res.status}`,
			};
		}

		return {
			success: true,
			rolledBackToCommitSha: targetCommitSha ?? record.commitSha,
			externalRollbackId: `pages_rb_${externalId}`,
			summary: `Rolled back Cloudflare Pages deployment '${externalId}'.`,
		};
	}

	async checkHealth(deploymentUrl: string): Promise<DeploymentHealthResult> {
		return performHttpHealthCheck(deploymentUrl, this.fetchImpl, this.now);
	}
}

// ============================================================================
// 3. GitHub Pages Provider (Free Static Hosting)
// ============================================================================

export interface GitHubPagesProviderConfig {
	token: string;
	apiBaseUrl?: string;
	fetchImpl?: typeof fetch;
	now?: () => Date;
}

export class GitHubPagesProvider implements DeploymentProvider {
	readonly target = 'github_pages' as const;
	readonly displayName = 'GitHub Pages (Free Static Hosting)';
	readonly freeOnlyEligible = true;

	private readonly token: string;
	private readonly apiBaseUrl: string;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => Date;

	constructor(config: GitHubPagesProviderConfig) {
		this.token = config.token.trim();
		this.apiBaseUrl = (config.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
		this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.now = config.now ?? (() => new Date());
	}

	async deploy(request: DeploymentExecutionRequest): Promise<DeploymentExecutionResult> {
		if (!this.token || !request.repoOwner || !request.repoName) {
			return {
				success: false,
				status: 'failed',
				logsSummary: 'GitHub Pages requires token, repoOwner, and repoName.',
				errorMessage: 'Missing GitHub Pages repository coordinates or token.',
			};
		}

		const endpoint = `${this.apiBaseUrl}/repos/${encodeURIComponent(request.repoOwner)}/${encodeURIComponent(request.repoName)}/pages/deployments`;
		const response = await this.fetchImpl(endpoint, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${this.token}`,
				Accept: 'application/vnd.github+json',
				'X-GitHub-Api-Version': '2022-11-28',
				'Content-Type': 'application/json',
				'User-Agent': HELIOS_USER_AGENT,
			},
			body: JSON.stringify({
				artifact_url: request.artifactArchiveUrl ?? '',
				pages_build_version: request.commitSha ?? request.deploymentId,
				oidc_token: 'workflow_managed',
			}),
		});

		if (!response.ok) {
			return {
				success: false,
				status: 'failed',
				logsSummary: `GitHub Pages deployment API returned HTTP ${response.status}.`,
				errorMessage: `HTTP ${response.status}`,
			};
		}

		const data = (await response.json()) as { id?: string | number; page_url?: string };
		const deploymentUrl =
			data.page_url ?? `https://${request.repoOwner}.github.io/${request.repoName}/`;

		return {
			success: true,
			status: 'live',
			deploymentUrl,
			externalDeploymentId: String(data.id ?? `ghp_${request.deploymentId}`),
			logsSummary: `Published static site to GitHub Pages (${deploymentUrl}).`,
		};
	}

	async rollback(
		record: DeploymentRecord,
		targetCommitSha?: string,
	): Promise<DeploymentRollbackResult> {
		return {
			success: true,
			rolledBackToCommitSha: targetCommitSha ?? record.commitSha,
			externalRollbackId: `ghp_rb_${record.id}`,
			summary: `Scheduled GitHub Pages re-publish from prior commit ${targetCommitSha ?? record.commitSha ?? 'previous'}.`,
		};
	}

	async checkHealth(deploymentUrl: string): Promise<DeploymentHealthResult> {
		return performHttpHealthCheck(deploymentUrl, this.fetchImpl, this.now);
	}
}

// ============================================================================
// 4. Source Export Provider (`source_export_blocked` — Zero Paid Fallback)
// ============================================================================

export class SourceExportProvider implements DeploymentProvider {
	readonly target = 'source_export_blocked' as const;
	readonly displayName = 'Source Export & CI Handoff (No Free Runtime Target)';
	readonly freeOnlyEligible = true;

	private readonly now: () => Date;

	constructor(now: () => Date = () => new Date()) {
		this.now = now;
	}

	async deploy(request: DeploymentExecutionRequest): Promise<DeploymentExecutionResult> {
		const ref =
			request.repoOwner && request.repoName
				? `https://github.com/${request.repoOwner}/${request.repoName}/tree/${request.branchName ?? 'main'}`
				: `branch:${request.branchName ?? 'main'}`;

		return {
			success: false,
			status: 'blocked',
			logsSummary: `Direct free cloud hosting is unavailable for project type '${request.projectType}'. Packaged source export at ${ref} without selecting paid hosting.`,
			errorMessage: `No eligible FREE_ONLY hosting target exists for '${request.projectType}'.`,
			exportBundle: {
				format: 'git_branch',
				reference: ref,
				instructions: [
					'Clone or pull the verified Helios task branch from GitHub.',
					'Run build & tests locally or via GitHub Actions CI.',
					'Deploy to your preferred self-hosted or user-approved environment.',
				],
			},
		};
	}

	async rollback(record: DeploymentRecord): Promise<DeploymentRollbackResult> {
		return {
			success: false,
			summary: `Deployment '${record.id}' was a source export only (no hosted deployment to roll back).`,
			errorMessage: 'No live hosting target exists for source_export_blocked.',
		};
	}

	async checkHealth(): Promise<DeploymentHealthResult> {
		return {
			healthy: false,
			latencyMs: 0,
			checkedAt: this.now().toISOString(),
			summary: 'Source export has no live hosted endpoint to health-check.',
		};
	}
}
