import {
	AgentDefinitionSchema,
	AgentTeamDefinitionSchema,
	type AgentDefinition,
	type AgentRoleId,
	type AgentTeamDefinition,
	type BuiltInAgentRoleId,
} from '../../../shared/helios/agents';
import type { ProjectType } from '../../../shared/helios/execution';
import type { SdlcStage } from '../../../shared/helios/orchestration';
import {
	BUILT_IN_AGENT_DEFINITIONS,
	BUILT_IN_AGENT_MAP,
	getBuiltInAgentDefinition,
} from './roles';

/**
 * Helios Agent Team Templates & Dynamic Organization Registry
 *
 * Provides reusable team templates, custom agent/team registration,
 * on-demand minimal role instantiation (`selectRelevantAgents`), and strict
 * independent code reviewer enforcement (a code reviewer must never be the
 * same agent instance that authored the implementation).
 */

const TEMPLATE_TIMESTAMP = '2026-12-01T00:00:00.000Z';

function defineTeamTemplate(template: AgentTeamDefinition): AgentTeamDefinition {
	return AgentTeamDefinitionSchema.parse(template);
}

export const BUILT_IN_TEAM_TEMPLATES: readonly AgentTeamDefinition[] = [
	defineTeamTemplate({
		id: 'template:full-stack-web-factory',
		userId: 'system',
		name: 'Full-Stack Web Factory',
		description:
			'End-to-end zero-cost full-stack team covering product spec, architecture, UI/UX, frontend, backend, database, QA, independent review, security, DevOps, and docs.',
		members: [
			{ agentId: 'builtin:product_manager', roleId: 'product_manager', isLead: false, order: 0 },
			{ agentId: 'builtin:software_architect', roleId: 'software_architect', isLead: true, order: 1 },
			{ agentId: 'builtin:project_manager', roleId: 'project_manager', isLead: false, order: 2 },
			{
				agentId: 'builtin:ui_ux_engineer',
				roleId: 'ui_ux_engineer',
				isLead: false,
				order: 3,
				parallelGroup: 'design_and_schema',
			},
			{
				agentId: 'builtin:database_engineer',
				roleId: 'database_engineer',
				isLead: false,
				order: 3,
				parallelGroup: 'design_and_schema',
			},
			{
				agentId: 'builtin:frontend_engineer',
				roleId: 'frontend_engineer',
				isLead: false,
				order: 4,
				parallelGroup: 'implementation',
			},
			{
				agentId: 'builtin:backend_engineer',
				roleId: 'backend_engineer',
				isLead: false,
				order: 4,
				parallelGroup: 'implementation',
			},
			{ agentId: 'builtin:qa_engineer', roleId: 'qa_engineer', isLead: false, order: 5 },
			{
				agentId: 'builtin:code_reviewer',
				roleId: 'code_reviewer',
				isLead: false,
				order: 6,
				parallelGroup: 'independent_verification',
			},
			{
				agentId: 'builtin:security_engineer',
				roleId: 'security_engineer',
				isLead: false,
				order: 6,
				parallelGroup: 'independent_verification',
			},
			{ agentId: 'builtin:devops_engineer', roleId: 'devops_engineer', isLead: false, order: 7 },
			{
				agentId: 'builtin:documentation_engineer',
				roleId: 'documentation_engineer',
				isLead: false,
				order: 8,
			},
		],
		coordinationMode: 'dag_parallel',
		maxConcurrentAgents: 4,
		defaultHarness: 'pi_durable',
		isDefault: true,
		createdAt: TEMPLATE_TIMESTAMP,
		updatedAt: TEMPLATE_TIMESTAMP,
	}),

	defineTeamTemplate({
		id: 'template:cloudflare-worker-api-squad',
		userId: 'system',
		name: 'Cloudflare Worker API Squad',
		description:
			'Lean serverless backend squad for Cloudflare Workers, Hono APIs, D1 SQLite schemas, and SQLite Durable Objects under strict FREE_ONLY limits.',
		members: [
			{ agentId: 'builtin:software_architect', roleId: 'software_architect', isLead: true, order: 0 },
			{
				agentId: 'builtin:database_engineer',
				roleId: 'database_engineer',
				isLead: false,
				order: 1,
				parallelGroup: 'backend_build',
			},
			{
				agentId: 'builtin:backend_engineer',
				roleId: 'backend_engineer',
				isLead: false,
				order: 1,
				parallelGroup: 'backend_build',
			},
			{ agentId: 'builtin:qa_engineer', roleId: 'qa_engineer', isLead: false, order: 2 },
			{
				agentId: 'builtin:code_reviewer',
				roleId: 'code_reviewer',
				isLead: false,
				order: 3,
				parallelGroup: 'verification',
			},
			{
				agentId: 'builtin:security_engineer',
				roleId: 'security_engineer',
				isLead: false,
				order: 3,
				parallelGroup: 'verification',
			},
			{ agentId: 'builtin:devops_engineer', roleId: 'devops_engineer', isLead: false, order: 4 },
		],
		coordinationMode: 'dag_parallel',
		maxConcurrentAgents: 3,
		defaultHarness: 'pi_durable',
		isDefault: false,
		createdAt: TEMPLATE_TIMESTAMP,
		updatedAt: TEMPLATE_TIMESTAMP,
	}),

	defineTeamTemplate({
		id: 'template:security-code-review-audit',
		userId: 'system',
		name: 'Security & Code Review Audit',
		description:
			'Read-only verification squad focused on independent code review, security vulnerability auditing, QA regression validation, and audit reporting.',
		members: [
			{
				agentId: 'builtin:code_reviewer',
				roleId: 'code_reviewer',
				isLead: true,
				order: 0,
				parallelGroup: 'audit',
			},
			{
				agentId: 'builtin:security_engineer',
				roleId: 'security_engineer',
				isLead: false,
				order: 0,
				parallelGroup: 'audit',
			},
			{ agentId: 'builtin:qa_engineer', roleId: 'qa_engineer', isLead: false, order: 1 },
			{
				agentId: 'builtin:documentation_engineer',
				roleId: 'documentation_engineer',
				isLead: false,
				order: 2,
			},
		],
		coordinationMode: 'review_loop',
		maxConcurrentAgents: 2,
		defaultHarness: 'pi_durable',
		isDefault: false,
		createdAt: TEMPLATE_TIMESTAMP,
		updatedAt: TEMPLATE_TIMESTAMP,
	}),

	defineTeamTemplate({
		id: 'template:ios-spec-ci-pipeline',
		userId: 'system',
		name: 'iOS Spec & CI Pipeline',
		description:
			'Specialized Swift/iOS squad producing XcodeGen/Tuist/SPM specifications, implementation, independent review, and GitHub Actions macOS CI workflows.',
		members: [
			{ agentId: 'builtin:product_manager', roleId: 'product_manager', isLead: false, order: 0 },
			{ agentId: 'builtin:software_architect', roleId: 'software_architect', isLead: true, order: 1 },
			{ agentId: 'builtin:ui_ux_engineer', roleId: 'ui_ux_engineer', isLead: false, order: 2 },
			{ agentId: 'builtin:frontend_engineer', roleId: 'frontend_engineer', isLead: false, order: 3 },
			{ agentId: 'builtin:qa_engineer', roleId: 'qa_engineer', isLead: false, order: 4 },
			{ agentId: 'builtin:code_reviewer', roleId: 'code_reviewer', isLead: false, order: 5 },
			{ agentId: 'builtin:devops_engineer', roleId: 'devops_engineer', isLead: false, order: 6 },
			{
				agentId: 'builtin:documentation_engineer',
				roleId: 'documentation_engineer',
				isLead: false,
				order: 7,
			},
		],
		coordinationMode: 'sequential',
		maxConcurrentAgents: 2,
		defaultHarness: 'opencode_sandbox',
		isDefault: false,
		createdAt: TEMPLATE_TIMESTAMP,
		updatedAt: TEMPLATE_TIMESTAMP,
	}),
] as const;

export interface TaskSelectionContext {
	description: string;
	projectType?: ProjectType;
	sdlcStages?: readonly SdlcStage[];
	changedFiles?: readonly string[];
	teamId?: string;
	implementingAgentId?: string;
	implementingRoleId?: AgentRoleId;
	requiresUi?: boolean;
	requiresBackend?: boolean;
	requiresDatabase?: boolean;
	requiresSecurityAudit?: boolean;
	requiresDeployment?: boolean;
	requiresDocumentation?: boolean;
	requireIndependentReview?: boolean;
	includePlanning?: boolean;
	maxAgents?: number;
}

export interface IndependentReviewerAssignment {
	reviewer: AgentDefinition;
	implementerAgentId?: string;
	independenceVerified: true;
	reason: string;
}

export interface AgentSelectionResult {
	selectedAgents: AgentDefinition[];
	skippedRoles: AgentRoleId[];
	reviewerAssignment?: IndependentReviewerAssignment;
	selectionRationale: Record<string, string>;
}

export class IndependentReviewerViolationError extends Error {
	readonly implementerAgentId: string;
	readonly reviewerAgentId: string;

	constructor(implementerAgentId: string, reviewerAgentId: string, detail: string) {
		super(detail);
		this.name = 'IndependentReviewerViolationError';
		this.implementerAgentId = implementerAgentId;
		this.reviewerAgentId = reviewerAgentId;
	}
}

export function assertIndependentReviewer(
	implementerAgentId: string,
	reviewerAgentId: string,
	reviewerRoleId?: AgentRoleId,
): void {
	if (!implementerAgentId || !reviewerAgentId) {
		throw new IndependentReviewerViolationError(
			implementerAgentId,
			reviewerAgentId,
			'Both implementerAgentId and reviewerAgentId must be specified for independent code review.',
		);
	}
	if (implementerAgentId === reviewerAgentId) {
		throw new IndependentReviewerViolationError(
			implementerAgentId,
			reviewerAgentId,
			`Independent code review violation: agent "${reviewerAgentId}" cannot review its own implementation.`,
		);
	}
	if (reviewerRoleId && reviewerRoleId !== 'code_reviewer' && reviewerRoleId !== 'security_engineer') {
		throw new IndependentReviewerViolationError(
			implementerAgentId,
			reviewerAgentId,
			`Independent code review violation: reviewer "${reviewerAgentId}" has role "${reviewerRoleId}", expected "code_reviewer" or "security_engineer".`,
		);
	}
}

const UI_KEYWORDS = /\b(ui|ux|react|tailwind|kumo|css|component|page|modal|dashboard|layout|theme|design|frontend)\b/i;
const BACKEND_KEYWORDS = /\b(api|worker|hono|endpoint|route|service|durable object|workflow|auth|webhook|backend|server|rpc)\b/i;
const DATABASE_KEYWORDS = /\b(d1|sql|sqlite|drizzle|schema|migration|table|index|database|db|query)\b/i;
const SECURITY_KEYWORDS = /\b(security|auth|oauth|secret|token|redact|rbac|cors|xss|csrf|injection|audit|webhook|permission)\b/i;
const DEPLOY_KEYWORDS = /\b(deploy|wrangler|ci|cd|github actions|modal|sandbox|preview|docker|pipeline|release|infra)\b/i;
const DOCS_KEYWORDS = /\b(doc|readme|runbook|changelog|guide|specification|spec|report)\b/i;
const PLANNING_KEYWORDS = /\b(plan|roadmap|requirements|architecture|spec|decompose|epic|feature)\b/i;

function matchesAnyPath(files: readonly string[] | undefined, pattern: RegExp): boolean {
	if (!files || files.length === 0) return false;
	return files.some((file) => pattern.test(file));
}

export class AgentOrgRegistry {
	private readonly agents = new Map<string, AgentDefinition>();
	private readonly teams = new Map<string, AgentTeamDefinition>();

	constructor() {
		for (const agent of BUILT_IN_AGENT_DEFINITIONS) {
			this.agents.set(agent.id, agent);
		}
		for (const team of BUILT_IN_TEAM_TEMPLATES) {
			this.teams.set(team.id, team);
		}
	}

	registerAgent(definition: AgentDefinition): AgentDefinition {
		const validated = AgentDefinitionSchema.parse(definition);
		this.agents.set(validated.id, validated);
		return validated;
	}

	getAgent(agentId: string): AgentDefinition | undefined {
		return this.agents.get(agentId);
	}

	getAgentByRole(roleId: BuiltInAgentRoleId): AgentDefinition {
		return this.agents.get(`builtin:${roleId}`) ?? getBuiltInAgentDefinition(roleId);
	}

	listAgents(options: { includeDisabled?: boolean; roleId?: AgentRoleId } = {}): AgentDefinition[] {
		const results: AgentDefinition[] = [];
		for (const agent of this.agents.values()) {
			if (!options.includeDisabled && !agent.enabled) continue;
			if (options.roleId && agent.roleId !== options.roleId) continue;
			results.push(agent);
		}
		return results;
	}

	removeCustomAgent(agentId: string): boolean {
		const existing = this.agents.get(agentId);
		if (!existing || !existing.isCustom) return false;
		return this.agents.delete(agentId);
	}

	registerTeam(team: AgentTeamDefinition): AgentTeamDefinition {
		const validated = AgentTeamDefinitionSchema.parse(team);
		this.teams.set(validated.id, validated);
		return validated;
	}

	getTeam(teamId: string): AgentTeamDefinition | undefined {
		return this.teams.get(teamId);
	}

	listTeams(): AgentTeamDefinition[] {
		return [...this.teams.values()];
	}

	removeCustomTeam(teamId: string): boolean {
		const existing = this.teams.get(teamId);
		if (!existing || existing.userId === 'system') return false;
		return this.teams.delete(teamId);
	}

	/**
	 * Guarantees an independent `code_reviewer` agent distinct from the
	 * implementing agent ID. If the built-in `code_reviewer` somehow matches
	 * the implementer ID (e.g. caller passed `builtin:code_reviewer`), a clean
	 * distinct reviewer definition is synthesized or chosen from registered
	 * custom `code_reviewer` agents.
	 */
	selectIndependentReviewer(
		implementerAgentId?: string,
		preferredReviewerIds?: readonly string[],
	): IndependentReviewerAssignment {
		const candidates: AgentDefinition[] = [];
		if (preferredReviewerIds) {
			for (const id of preferredReviewerIds) {
				const found = this.agents.get(id);
				if (found && found.enabled && found.roleId === 'code_reviewer') {
					candidates.push(found);
				}
			}
		}

		for (const agent of this.agents.values()) {
			if (agent.enabled && agent.roleId === 'code_reviewer' && !candidates.some((c) => c.id === agent.id)) {
				candidates.push(agent);
			}
		}

		const distinct = candidates.find((candidate) => candidate.id !== implementerAgentId);
		if (distinct) {
			if (implementerAgentId) {
				assertIndependentReviewer(implementerAgentId, distinct.id, distinct.roleId);
			}
			return {
				reviewer: distinct,
				implementerAgentId,
				independenceVerified: true,
				reason: implementerAgentId
					? `Assigned independent code_reviewer "${distinct.id}" distinct from implementer "${implementerAgentId}".`
					: `Assigned independent code_reviewer "${distinct.id}".`,
			};
		}

		// Fallback: derive a distinct isolated reviewer instance from built-in code_reviewer
		const baseReviewer = BUILT_IN_AGENT_MAP.code_reviewer;
		const isolatedReviewer = AgentDefinitionSchema.parse({
			...baseReviewer,
			id: `builtin:code_reviewer:independent`,
			name: `${baseReviewer.name} (Independent)`,
		});
		if (implementerAgentId) {
			assertIndependentReviewer(implementerAgentId, isolatedReviewer.id, isolatedReviewer.roleId);
		}
		return {
			reviewer: isolatedReviewer,
			implementerAgentId,
			independenceVerified: true,
			reason: `Provisioned isolated independent code_reviewer "${isolatedReviewer.id}" distinct from "${implementerAgentId ?? 'unknown'}".`,
		};
	}

	/**
	 * Dynamically instantiates ONLY the relevant roles required for the task,
	 * avoiding redundant agents and duplicate inference while guaranteeing an
	 * independent `code_reviewer` whenever code changes/review are involved.
	 */
	selectRelevantAgents(context: TaskSelectionContext): AgentSelectionResult {
		const rationale: Record<string, string> = {};
		const neededRoles = new Set<BuiltInAgentRoleId>();
		const teamMemberIdsByRole = new Map<AgentRoleId, string>();

		if (context.teamId) {
			const team = this.teams.get(context.teamId);
			if (team) {
				for (const member of team.members) {
					if (!teamMemberIdsByRole.has(member.roleId)) {
						teamMemberIdsByRole.set(member.roleId, member.agentId);
					}
				}
			}
		}

		const text = context.description;
		const stages = new Set<SdlcStage>(context.sdlcStages ?? []);
		const files = context.changedFiles;

		const addRole = (role: BuiltInAgentRoleId, reason: string): void => {
			if (!neededRoles.has(role)) {
				neededRoles.add(role);
				rationale[role] = reason;
			}
		};

		// Planning / Architecture
		if (
			context.includePlanning ||
			stages.has('intake') ||
			stages.has('requirements') ||
			stages.has('product_spec')
		) {
			addRole('product_manager', 'Requirements and acceptance criteria stage requested.');
		}
		if (
			context.includePlanning ||
			stages.has('architecture') ||
			PLANNING_KEYWORDS.test(text)
		) {
			addRole('software_architect', 'Technical specification or architecture planning needed.');
		}
		if (stages.has('task_decomposition')) {
			addRole('project_manager', 'DAG task decomposition stage requested.');
		}

		// UI / Frontend
		const needsUi =
			context.requiresUi === true ||
			stages.has('ui_ux_design') ||
			UI_KEYWORDS.test(text) ||
			matchesAnyPath(files, /(^|\/)(src\/|components\/|pages\/|styles\/|.*\.(tsx|jsx|css|scss)$)/i) ||
			context.projectType === 'react_vite' ||
			context.projectType === 'static' ||
			context.projectType === 'nextjs';

		if (needsUi) {
			addRole('frontend_engineer', 'Frontend/UI components or web client files involved.');
			if (
				stages.has('ui_ux_design') ||
				/\b(design system|ux|accessibility|layout|wireframe|theme)\b/i.test(text)
			) {
				addRole('ui_ux_engineer', 'Explicit UX/design-system work detected.');
			}
		}

		// Backend / Workers
		const needsBackend =
			context.requiresBackend === true ||
			BACKEND_KEYWORDS.test(text) ||
			matchesAnyPath(files, /(^|\/)(worker\/|api\/|server\/|shared\/)/i) ||
			context.projectType === 'cloudflare_worker' ||
			context.projectType === 'cloudflare_fullstack' ||
			context.projectType === 'node' ||
			context.projectType === 'python' ||
			context.projectType === 'rust' ||
			context.projectType === 'dotnet';

		if (needsBackend) {
			addRole('backend_engineer', 'Backend, Worker, API, or server logic involved.');
		}

		// Database / Migrations
		const needsDb =
			context.requiresDatabase === true ||
			stages.has('data_modeling') ||
			DATABASE_KEYWORDS.test(text) ||
			matchesAnyPath(files, /(schema|migration|\.sql$)/i);

		if (needsDb) {
			addRole('database_engineer', 'Database schema, SQL, or migration work detected.');
		}

		// QA / Verification
		const isCodeChange =
			needsUi ||
			needsBackend ||
			needsDb ||
			stages.has('implementation') ||
			stages.has('automated_testing') ||
			stages.has('build_verification');

		if (isCodeChange || stages.has('automated_testing')) {
			addRole('qa_engineer', 'Automated build, typecheck, and test verification required.');
		}

		// Security audit
		if (
			context.requiresSecurityAudit === true ||
			stages.has('security_audit') ||
			SECURITY_KEYWORDS.test(text)
		) {
			addRole('security_engineer', 'Security-sensitive surface or security audit stage required.');
		}

		// DevOps / Deployment
		if (
			context.requiresDeployment === true ||
			stages.has('deployment') ||
			stages.has('workspace_provisioning') ||
			DEPLOY_KEYWORDS.test(text) ||
			matchesAnyPath(files, /(wrangler|\.github\/workflows|infrastructure\/|Dockerfile)/i)
		) {
			addRole('devops_engineer', 'Sandbox, CI/CD, preflight, or deployment operations involved.');
		}

		// Documentation
		if (
			context.requiresDocumentation === true ||
			stages.has('documentation_handoff') ||
			DOCS_KEYWORDS.test(text) ||
			matchesAnyPath(files, /\.md$/i)
		) {
			addRole('documentation_engineer', 'Documentation or final verification report requested.');
		}

		// Fallback if prompt was completely generic: minimal backend + QA
		if (neededRoles.size === 0) {
			addRole('backend_engineer', 'Default minimal implementation role for generic engineering task.');
			addRole('qa_engineer', 'Default minimal verification role.');
		}

		// Independent code reviewer guarantee
		const requireReview =
			context.requireIndependentReview ?? (isCodeChange || stages.has('code_review'));

		const selectedMap = new Map<string, AgentDefinition>();
		const resolveAgentForRole = (role: BuiltInAgentRoleId): AgentDefinition => {
			const teamPreferredId = teamMemberIdsByRole.get(role);
			if (teamPreferredId) {
				const found = this.agents.get(teamPreferredId);
				if (found && found.enabled) return found;
			}
			return this.getAgentByRole(role);
		};

		for (const role of neededRoles) {
			if (role === 'code_reviewer') continue;
			const agent = resolveAgentForRole(role);
			selectedMap.set(agent.id, agent);
		}

		let reviewerAssignment: IndependentReviewerAssignment | undefined;
		if (requireReview) {
			const implementerId =
				context.implementingAgentId ??
				[...selectedMap.values()].find(
					(a) =>
						a.roleId === 'backend_engineer' ||
						a.roleId === 'frontend_engineer' ||
						a.roleId === 'database_engineer' ||
						a.roleId === 'devops_engineer',
				)?.id;

			const preferredReviewerId = teamMemberIdsByRole.get('code_reviewer');
			reviewerAssignment = this.selectIndependentReviewer(
				implementerId,
				preferredReviewerId ? [preferredReviewerId] : undefined,
			);
			selectedMap.set(reviewerAssignment.reviewer.id, reviewerAssignment.reviewer);
			rationale.code_reviewer = reviewerAssignment.reason;
		}

		let selectedAgents = [...selectedMap.values()];
		if (context.maxAgents !== undefined && context.maxAgents > 0 && selectedAgents.length > context.maxAgents) {
			// Preserve independent reviewer when trimming to maxAgents
			const reviewer = reviewerAssignment?.reviewer;
			const others = selectedAgents.filter((a) => !reviewer || a.id !== reviewer.id);
			selectedAgents = reviewer
				? [...others.slice(0, Math.max(0, context.maxAgents - 1)), reviewer]
				: others.slice(0, context.maxAgents);
		}

		const selectedRoleIds = new Set<AgentRoleId>(selectedAgents.map((a) => a.roleId));
		const skippedRoles: AgentRoleId[] = BUILT_IN_AGENT_DEFINITIONS.map((d) => d.roleId).filter(
			(roleId) => !selectedRoleIds.has(roleId),
		);

		return {
			selectedAgents,
			skippedRoles,
			reviewerAssignment,
			selectionRationale: rationale,
		};
	}
}
