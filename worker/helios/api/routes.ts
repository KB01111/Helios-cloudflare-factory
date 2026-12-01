/**
 * Helios Control Plane REST API, OpenAI-Compatible Router, & GitHub Webhooks
 *
 * Registers:
 *  - `/api/helios/*` — Owner/authenticated, strictly tenant-scoped Control Plane API
 *  - `/api/v1/openai/*` — OpenAI-compatible inference gateway accepting owner session OR verified `HELIOS_SANDBOX_TOKEN`
 *  - `/webhooks/github` — Raw-body HMAC-SHA256 verified + replay-safe GitHub webhook receiver
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
	AgentApprovalRequirementsSchema,
	AgentDefinitionSchema,
	AgentModelRequirementsSchema,
	AgentRoleIdSchema,
	AgentTeamDefinitionSchema,
	AgentTeamMemberSchema,
	HarnessTypeSchema,
	TeamCoordinationModeSchema,
	WorkspacePermissionLevelSchema,
	type AgentDefinition,
	type AgentTeamDefinition,
} from '../../../shared/helios/agents';
import {
	DeploymentEnvironmentSchema,
	DeploymentTargetSchema,
	ExecutionProviderIdSchema,
	PreviewTierSchema,
	ProjectTypeSchema,
} from '../../../shared/helios/execution';
import {
	AuditSeveritySchema,
	DataGovernancePolicySchema,
	McpPermissionScopeSchema,
	McpServerRegistrationSchema,
	McpServerStatusSchema,
	McpTransportTypeSchema,
	SecurityAuditCategorySchema,
	type McpServerRegistration,
} from '../../../shared/helios/github-mcp-security';
import {
	InferenceProviderIdSchema,
	RoutingPolicySchema,
	type InferenceProviderId,
} from '../../../shared/helios/intelligence';
import {
	ApprovalRequestSchema,
	SdlcStageSchema,
	TaskStateSchema,
	type ApprovalRequest,
	type TaskDependency,
	type TaskNode,
	type TaskState,
} from '../../../shared/helios/orchestration';
import { authMiddleware } from '../../middleware/auth/auth';
import type { AuthRequirement } from '../../middleware/auth/routeAuth';
import type { AppEnv } from '../../types/appenv';
import type { AuthUser } from '../../types/auth-types';
import { PROVIDER_ALLOWANCE_CATALOG } from '../cost-policy/catalog';
import { getProviderCredentialPresence } from '../env';
import { PreviewPolicyError } from '../execution/previews';
import {
	DEFAULT_PROTECTED_BRANCHES,
	MergeApprovalRequiredError,
	ProtectedBranchError,
} from '../github/client';
import { createOpenAICompatRouter } from '../intelligence/openai-compat';
import {
	CostPolicyBlockedError,
	IntelligenceRouterError,
	NonReplayableSideEffectError,
	WaitingForQuotaError,
} from '../intelligence/router';
import { McpClientError } from '../mcp/client';
import { TaskDagScheduler } from '../orchestration/dag';
import {
	TaskTransitionError,
	transitionTaskState,
} from '../orchestration/state-machine';
import { BUILT_IN_AGENT_DEFINITIONS } from '../org/roles';
import { BUILT_IN_TEAM_TEMPLATES } from '../org/teams';
import { TenantIsolationError } from '../security/tenant-guard';
import {
	getHeliosRuntime,
	type HeliosControlPlaneRuntime,
	type HeliosProjectRecord,
	type HeliosWorkspaceRecord,
} from './runtime';

// ========================================
// REQUEST SCHEMAS (STRICT ZOD VALIDATION)
// ========================================

const CreateProjectBodySchema = z.object({
	name: z.string().trim().min(1).max(120),
	description: z.string().max(2000).default(''),
	projectType: ProjectTypeSchema.default('react_vite'),
	defaultHarness: HarnessTypeSchema.default('cloudflare_think'),
	teamId: z.string().min(1).optional(),
	repoFullName: z.string().trim().min(3).optional(),
	confidentialRepo: z.boolean().default(false),
});

const CreateTaskBodySchema = z.object({
	title: z.string().trim().min(1).max(200),
	description: z.string().max(4000).default(''),
	sdlcStage: SdlcStageSchema.default('intake'),
	priority: z.number().int().min(0).max(100).default(50),
	assignedRoleId: AgentRoleIdSchema.optional(),
	assignedAgentId: z.string().min(1).optional(),
	harness: HarnessTypeSchema.optional(),
	dependsOnTaskIds: z.array(z.string().min(1)).default([]),
	inputPayload: z.record(z.string(), z.unknown()).default({}),
	executeNow: z.boolean().default(false),
	requireApproval: z.boolean().default(false),
	model: z.string().min(1).optional(),
	preferredProviders: z.array(InferenceProviderIdSchema).optional(),
	nonReplayableSideEffects: z.boolean().default(false),
});

const TaskActionBodySchema = z.object({
	approvalId: z.string().min(1).optional(),
	comment: z.string().max(1000).optional(),
	reason: z.string().max(1000).optional(),
});

const CreateAgentBodySchema = z.object({
	id: z.string().min(1).optional(),
	roleId: AgentRoleIdSchema.default('custom'),
	name: z.string().trim().min(1).max(120),
	description: z.string().max(1000).default(''),
	systemInstructions: z.string().min(1),
	modelRequirements: AgentModelRequirementsSchema.default({
		taskCategory: 'coding',
		minContextWindow: 16384,
		requiresToolCalls: true,
		requiresStructuredOutput: false,
		requiresVision: false,
	}),
	harnessPreference: HarnessTypeSchema.default('pi_durable'),
	fallbackHarnesses: z.array(HarnessTypeSchema).default([]),
	allowedTools: z.array(z.string()).default(['read_file', 'write_file', 'list_files']),
	mcpServerAllowlist: z.array(z.string()).default([]),
	workspacePermissions: WorkspacePermissionLevelSchema.default('read_write_branch'),
	maxExecutionSteps: z.number().int().positive().max(500).default(40),
	tokenBudget: z.number().int().positive().default(120000),
	retryBudget: z.number().int().nonnegative().max(10).default(3),
	approvalRequirements: AgentApprovalRequirementsSchema.default({
		requireApprovalForDeploy: true,
		requireApprovalForDestructiveGit: true,
		requireApprovalForExternalMcp: true,
		requireApprovalForSecretsAccess: true,
		requireApprovalBeforeCompletion: false,
		customApprovalTriggers: [],
	}),
	enabled: z.boolean().default(true),
});

const PatchAgentBodySchema = CreateAgentBodySchema.partial();

const CreateTeamBodySchema = z.object({
	id: z.string().min(1).optional(),
	name: z.string().trim().min(1).max(120),
	description: z.string().max(1000).default(''),
	members: z.array(AgentTeamMemberSchema).min(1),
	coordinationMode: TeamCoordinationModeSchema.default('dag_parallel'),
	maxConcurrentAgents: z.number().int().positive().max(20).default(4),
	defaultHarness: HarnessTypeSchema.default('pi_durable'),
	isDefault: z.boolean().default(false),
});

const KillSwitchBodySchema = z.object({
	scope: z.enum(['global', 'provider']),
	providerId: z.string().min(1).optional(),
	active: z.boolean(),
	reason: z.string().max(500).optional(),
	autoResumeAt: z.string().optional(),
});

const CreateWorkspaceBodySchema = z.object({
	projectId: z.string().min(1),
	projectType: ProjectTypeSchema.optional(),
	workloadKind: z
		.enum(['interactive_dev', 'build_test', 'native_build', 'ci_workflow', 'browser_preview'])
		.default('build_test'),
	branchName: z.string().min(1).default('main'),
	preferredProviderId: ExecutionProviderIdSchema.optional(),
	cpuLimit: z.number().positive().max(16).default(2),
	memoryLimitMiB: z.number().int().positive().max(32768).default(2048),
	timeoutSeconds: z.number().int().positive().max(3600).default(600),
});

const CreateGitHubPrBodySchema = z.object({
	projectId: z.string().min(1).optional(),
	owner: z.string().trim().min(1),
	repo: z.string().trim().min(1),
	title: z.string().trim().min(1).max(250),
	body: z.string().max(10000).default(''),
	headBranch: z.string().trim().min(1),
	baseBranch: z.string().trim().min(1).default('main'),
	draft: z.boolean().default(false),
});

const AnalyzeCompatibilityBodySchema = z.object({
	files: z.array(z.string()).default([]),
	fileContents: z.record(z.string(), z.string()).optional(),
	explicitProjectType: ProjectTypeSchema.optional(),
	requestedTarget: DeploymentTargetSchema.optional(),
	hasPersistentBackgroundProcess: z.boolean().default(false),
});

const CreateDeploymentBodySchema = z.object({
	projectId: z.string().min(1),
	projectName: z.string().trim().min(1).optional(),
	environment: DeploymentEnvironmentSchema.default('preview'),
	files: z.array(z.string()).default([]),
	fileContents: z.record(z.string(), z.string()).optional(),
	explicitProjectType: ProjectTypeSchema.optional(),
	requestedTarget: DeploymentTargetSchema.optional(),
	hasPersistentBackgroundProcess: z.boolean().default(false),
	commitSha: z.string().optional(),
	branchName: z.string().optional(),
	repoOwner: z.string().optional(),
	repoName: z.string().optional(),
	approvalId: z.string().optional(),
});

const DeploymentActionBodySchema = z.object({
	approvalId: z.string().min(1).optional(),
	comment: z.string().max(1000).optional(),
	reason: z.string().max(1000).optional(),
	targetCommitSha: z.string().optional(),
});

const CreatePreviewBodySchema = z.object({
	projectId: z.string().min(1),
	projectType: ProjectTypeSchema.optional(),
	tier: PreviewTierSchema.default('tier1_browser'),
	workspaceId: z.string().optional(),
	sandboxSessionId: z.string().optional(),
	requiresBackend: z.boolean().default(false),
	previewUrl: z.string().url().optional(),
	port: z.number().int().positive().max(65535).optional(),
	htmlBundle: z.string().optional(),
	ttlSeconds: z.number().int().positive().max(3600).optional(),
	approvalId: z.string().optional(),
});

const CreateMcpServerBodySchema = z.object({
	id: z.string().min(1).optional(),
	projectId: z.string().min(1).optional(),
	name: z.string().trim().min(1).max(120),
	description: z.string().max(1000).default(''),
	transport: McpTransportTypeSchema.default('streamable_http'),
	endpointUrl: z.string().url().optional(),
	command: z.string().optional(),
	authType: z.enum(['none', 'bearer_secret', 'oauth', 'custom_header']).default('none'),
	secretRefId: z.string().optional(),
	permissions: z.array(McpPermissionScopeSchema).default(['read_only']),
	agentRoleAllowlist: z.array(AgentRoleIdSchema).default([]),
	allowedTools: z.array(z.string()).default([]),
	deniedTools: z.array(z.string()).default([]),
	requiresApproval: z.boolean().default(true),
	freeOnlyApproved: z.boolean().default(true),
	timeoutMs: z.number().int().positive().max(120000).default(30000),
});

const PatchMcpAllowlistBodySchema = z.object({
	agentRoleAllowlist: z.array(AgentRoleIdSchema).optional(),
	allowedTools: z.array(z.string()).optional(),
	deniedTools: z.array(z.string()).optional(),
	permissions: z.array(McpPermissionScopeSchema).optional(),
	requiresApproval: z.boolean().optional(),
	status: McpServerStatusSchema.optional(),
});

const UpdateSettingsBodySchema = z.object({
	dataGovernance: DataGovernancePolicySchema.partial().optional(),
	costPolicy: z
		.object({
			FREE_ONLY: z.boolean().optional(),
			ALLOW_PAID_MODELS: z.boolean().optional(),
			ALLOW_PAID_FALLBACK: z.boolean().optional(),
			ALLOW_AUTOMATIC_UPGRADES: z.boolean().optional(),
			MAX_OUT_OF_POCKET_SPEND_USD: z.number().min(0).optional(),
			allowEeaGeminiFree: z.boolean().optional(),
			allowPrototypingProviders: z.boolean().optional(),
			modalWorkspaceBudgetUsd: z.number().min(0).max(28).optional(),
		})
		.optional(),
});

// ========================================
// ROUTE SETUP OPTIONS & HELPERS
// ========================================

export interface SetupHeliosRoutesOptions {
	readonly getRuntime?: (c: Context<AppEnv>) => HeliosControlPlaneRuntime;
	readonly resolveUser?: (c: Context<AppEnv>) => Promise<AuthUser | null> | AuthUser | null;
}

function slugifyName(name: string): string {
	const base = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48);
	return `${base || 'project'}-${crypto.randomUUID().slice(0, 6)}`;
}

async function parseJsonBody<T>(
	c: Context<AppEnv>,
	schema: z.ZodType<T>,
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
	let raw: unknown;
	try {
		raw = await c.req.json();
	} catch {
		return {
			ok: false,
			response: c.json(
				{
					success: false,
					error: { code: 'INVALID_JSON', message: 'Request body must be valid JSON.' },
				},
				400,
			),
		};
	}

	const parsed = schema.safeParse(raw);
	if (!parsed.success) {
		return {
			ok: false,
			response: c.json(
				{
					success: false,
					error: {
						code: 'VALIDATION_ERROR',
						message: parsed.error.issues
							.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
							.join('; '),
					},
				},
				400,
			),
		};
	}
	return { ok: true, data: parsed.data };
}

function mapHeliosError(
	c: Context<AppEnv>,
	error: unknown,
	runtime: HeliosControlPlaneRuntime,
): Response {
	if (error instanceof TenantIsolationError) {
		return c.json(
			{
				success: false,
				error: {
					code: error.code,
					message: error.message,
				},
			},
			error.statusCode,
		);
	}

	if (error instanceof CostPolicyBlockedError) {
		return c.json(
			{
				success: false,
				error: {
					code: error.reasonCode,
					message: error.message,
					alternativeHint: error.decision.alternativeHint,
				},
			},
			403,
		);
	}

	if (error instanceof WaitingForQuotaError) {
		return c.json(
			{
				success: false,
				error: {
					code: 'WAITING_FOR_QUOTA',
					message: error.message,
					retryAfterMs: error.retryAfterMs,
					resumeAt: error.resumeAt,
					exhaustedProviders: error.exhaustedProviders,
				},
			},
			429,
		);
	}

	if (error instanceof NonReplayableSideEffectError) {
		return c.json(
			{
				success: false,
				error: {
					code: 'NON_REPLAYABLE_SIDE_EFFECT',
					message: error.message,
				},
			},
			409,
		);
	}

	if (
		error instanceof ProtectedBranchError ||
		error instanceof MergeApprovalRequiredError ||
		error instanceof PreviewPolicyError
	) {
		return c.json(
			{
				success: false,
				error: {
					code: error.name,
					message: error.message,
				},
			},
			403,
		);
	}

	if (error instanceof McpClientError) {
		const status = error.code === 'SSRF_BLOCKED' ? 403 : 400;
		return c.json(
			{
				success: false,
				error: {
					code: error.code,
					message: error.message,
				},
			},
			status,
		);
	}

	if (error instanceof TaskTransitionError) {
		return c.json(
			{
				success: false,
				error: {
					code: 'INVALID_TASK_TRANSITION',
					message: error.message,
				},
			},
			409,
		);
	}

	if (error instanceof IntelligenceRouterError) {
		const status =
			error.httpStatus === 400 ||
			error.httpStatus === 403 ||
			error.httpStatus === 409 ||
			error.httpStatus === 429 ||
			error.httpStatus === 502 ||
			error.httpStatus === 503
				? error.httpStatus
				: 500;
		return c.json(
			{
				success: false,
				error: {
					code: error.code,
					message: error.message,
				},
			},
			status,
		);
	}

	const rawMessage = error instanceof Error ? error.message : 'Internal Helios control-plane error';
	const redacted = runtime.secretRedactor.redact(rawMessage, {
		targetContext: 'log',
		fieldPath: 'error.message',
	}).redactedText;

	return c.json(
		{
			success: false,
			error: {
				code: 'INTERNAL_ERROR',
				message: redacted,
			},
		},
		500,
	);
}

// ========================================
// ROUTE REGISTRATION
// ========================================

const HELIOS_AUTH_AUTHENTICATED: AuthRequirement = {
	required: true,
	level: 'authenticated',
};

const HELIOS_AUTH_PUBLIC: AuthRequirement = {
	required: false,
	level: 'public',
};

export function setupHeliosRoutes(
	app: Hono<AppEnv>,
	options: SetupHeliosRoutesOptions = {},
): void {
	const resolveRuntime = (c: Context<AppEnv>): HeliosControlPlaneRuntime =>
		options.getRuntime ? options.getRuntime(c) : getHeliosRuntime(c.env);

	const requireAuthUser = async (
		c: Context<AppEnv>,
	): Promise<{ ok: true; user: AuthUser } | { ok: false; response: Response }> => {
		if (options.resolveUser) {
			const user = await options.resolveUser(c);
			if (!user) {
				return {
					ok: false,
					response: c.json(
						{
							success: false,
							error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication required' },
						},
						401,
					),
				};
			}
			c.set('user', user);
			return { ok: true, user };
		}

		const existingUser = c.get('user');
		if (existingUser) {
			return { ok: true, user: existingUser };
		}

		const session = await authMiddleware(c.req.raw, c.env);
		if (!session?.user) {
			return {
				ok: false,
				response: c.json(
					{
						success: false,
						error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication required' },
					},
					401,
				),
			};
		}
		c.set('user', session.user);
		c.set('sessionId', session.sessionId);
		return { ok: true, user: session.user };
	};

	const helios = new Hono<AppEnv>();

	// Every `/api/helios/*` route requires an authenticated user.
	helios.use('*', async (c, next) => {
		c.set('authLevel', HELIOS_AUTH_AUTHENTICATED);
		await next();
	});

	// ========================================
	// 1. OVERVIEW
	// ========================================
	helios.get('/overview', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);

		try {
			const [projects, tasks, pendingApprovals, customAgents, customTeams, deployments, health] =
				await Promise.all([
					runtime.store.listProjects(auth.user.id),
					runtime.store.listTasks(auth.user.id),
					runtime.store.listApprovals(auth.user.id, { status: 'pending' }),
					runtime.store.listCustomAgents(auth.user.id),
					runtime.store.listCustomTeams(auth.user.id),
					runtime.store.listDeployments(auth.user.id),
					runtime.intelligenceRouter.getProviderHealthSnapshots(),
				]);

			const policy = runtime.costPolicyEngine.getPolicy();
			const killSwitch = runtime.costPolicyEngine.getKillSwitchState();
			const credPresence = getProviderCredentialPresence(runtime.heliosEnv);
			const activeStates = new Set<TaskNode['state']>([
				'READY',
				'QUEUED',
				'RUNNING',
				'VERIFYING',
				'WAITING_FOR_QUOTA',
				'WAITING_FOR_COMPUTE',
				'WAITING_FOR_APPROVAL',
			]);
			const activeTasks = tasks.filter((t) => activeStates.has(t.state));

			const providerStatus = (
				['groq', 'openrouter', 'workers_ai', 'gemini', 'nvidia_nim', 'ollama'] as const
			).map((providerId) => {
				const snap = health.find((h) => h.providerId === providerId);
				const configured =
					providerId === 'groq'
						? credPresence.groq
						: providerId === 'openrouter'
							? credPresence.openrouter
							: providerId === 'workers_ai'
								? credPresence.workersAi
								: providerId === 'gemini'
									? credPresence.gemini
									: providerId === 'nvidia_nim'
										? credPresence.nvidiaNim
										: credPresence.ollama;
				return {
					providerId,
					configured,
					healthy: snap?.healthy ?? configured,
					circuitState: snap?.circuitState ?? 'closed',
					quotaExhausted: snap?.quotaExhausted ?? false,
					killSwitchDisabled: runtime.costPolicyEngine.isProviderKilled(providerId).disabled,
				};
			});

			return c.json({
				profile: policy.profileName,
				freeOnly: policy.FREE_ONLY,
				killSwitch,
				counts: {
					projects: projects.length,
					activeTasks: activeTasks.length,
					pendingApprovals: pendingApprovals.length,
					agents: BUILT_IN_AGENT_DEFINITIONS.length + customAgents.length,
					teams: BUILT_IN_TEAM_TEMPLATES.length + customTeams.length,
					deployments: deployments.length,
				},
				recentTasks: tasks.slice(0, 10),
				pendingApprovals,
				providers: providerStatus,
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// ========================================
	// 2. PROJECTS
	// ========================================
	helios.get('/projects', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		try {
			const includeArchived = c.req.query('includeArchived') === 'true';
			const projects = await runtime.store.listProjects(auth.user.id, { includeArchived });
			return c.json({ projects });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/projects', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, CreateProjectBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			const nowIso = new Date().toISOString();
			const projectId = `proj_${crypto.randomUUID()}`;
			const project: HeliosProjectRecord = {
				id: projectId,
				userId: auth.user.id,
				name: parsed.data.name,
				slug: slugifyName(parsed.data.name),
				description: parsed.data.description,
				projectType: parsed.data.projectType,
				status: 'active',
				currentSdlcStage: 'intake',
				defaultHarness: parsed.data.defaultHarness,
				teamId: parsed.data.teamId,
				costPolicy: runtime.costPolicyEngine.getPolicy(),
				dataGovernance: {
					allowEeaGemini: false,
					allowPrototypingProviders: false,
					confidentialRepo: parsed.data.confidentialRepo,
					allowedRegions: ['US', 'EU', 'GLOBAL'],
					redactSecretsBeforeInference: true,
					blockTrainingProvidersForPrivateRepos: true,
					requireSignedGitHubWebhooks: true,
					requireUserApprovalForDeploys: true,
				},
				createdAt: nowIso,
				updatedAt: nowIso,
			};

			const created = await runtime.store.createProject(auth.user.id, project);

			if (parsed.data.repoFullName && parsed.data.repoFullName.includes('/')) {
				const [owner, name] = parsed.data.repoFullName.split('/', 2);
				await runtime.store.upsertRepository(auth.user.id, created.id, {
					owner,
					name,
					fullName: `${owner}/${name}`,
					defaultBranch: 'main',
					visibility: 'private',
					htmlUrl: `https://github.com/${owner}/${name}`,
					isArchived: false,
				});
			}

			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				userId: auth.user.id,
				projectId: created.id,
				category: 'auth_access',
				action: 'project.created',
				actorType: 'user',
				actorId: auth.user.id,
				resourceType: 'helios_project',
				resourceId: created.id,
				outcome: 'allowed',
				severity: 'info',
				summary: `Created Helios project "${created.name}" (${created.projectType})`,
				metadata: { projectType: created.projectType },
				createdAt: nowIso,
			});

			return c.json({ project: created }, 201);
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.get('/projects/:id', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const projectId = c.req.param('id');

		try {
			const project = await runtime.requireProjectForTenant(auth.user.id, projectId);
			if (!project) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
					404,
				);
			}

			const [tasks, dependencies, repositories, deployments, workspaces, verificationSummary, events] =
				await Promise.all([
					runtime.store.listTasks(auth.user.id, { projectId }),
					runtime.store.listTaskDependencies(auth.user.id, projectId),
					runtime.store.listRepositories(auth.user.id, projectId),
					runtime.store.listDeployments(auth.user.id, projectId),
					runtime.store.listWorkspaces(auth.user.id, projectId),
					runtime.buildVerificationEvidence(auth.user.id, projectId),
					runtime.store.listEvents(auth.user.id, projectId, 50),
				]);

			return c.json({
				project,
				tasks,
				dependencies,
				repositories,
				deployments,
				workspaces,
				verificationSummary,
				events,
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.delete('/projects/:id', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const projectId = c.req.param('id');

		try {
			const project = await runtime.requireProjectForTenant(auth.user.id, projectId);
			if (!project) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
					404,
				);
			}

			await runtime.store.archiveProject(auth.user.id, projectId);
			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				userId: auth.user.id,
				projectId,
				category: 'auth_access',
				action: 'project.archived',
				actorType: 'user',
				actorId: auth.user.id,
				resourceType: 'helios_project',
				resourceId: projectId,
				outcome: 'allowed',
				severity: 'info',
				summary: `Archived Helios project "${project.name}"`,
				metadata: {},
				createdAt: new Date().toISOString(),
			});

			return c.json({ deleted: true, projectId });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// ========================================
	// 3. PROJECT TASKS & GLOBAL TASK OPERATIONS
	// ========================================
	helios.get('/projects/:id/tasks', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const projectId = c.req.param('id');

		try {
			const project = await runtime.requireProjectForTenant(auth.user.id, projectId);
			if (!project) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
					404,
				);
			}
			const [tasks, dependencies] = await Promise.all([
				runtime.store.listTasks(auth.user.id, { projectId }),
				runtime.store.listTaskDependencies(auth.user.id, projectId),
			]);
			const scheduler = new TaskDagScheduler();
			const graph = {
				projectId: project.id,
				userId: auth.user.id,
				version: 1,
				nodes: tasks,
				dependencies,
				currentStage: project.currentSdlcStage,
				overallStatus: scheduler.computeOverallGraphStatus(tasks),
				updatedAt: project.updatedAt,
			};
			return c.json({ project, tasks, dependencies, graph });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/projects/:id/tasks', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const projectId = c.req.param('id');
		const parsed = await parseJsonBody(c, CreateTaskBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			const project = await runtime.requireProjectForTenant(auth.user.id, projectId);
			if (!project) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
					404,
				);
			}

			// Enforce global kill switch immediately before creating/executing tasks.
			const killState = runtime.costPolicyEngine.getKillSwitchState();
			if (killState.globalHalted) {
				return c.json(
					{
						success: false,
						error: {
							code: 'BLOCKED_GLOBAL_KILL_SWITCH',
							message:
								killState.globalReason ??
								'Global kill switch is active; task execution is halted.',
						},
					},
					403,
				);
			}

			const nowIso = new Date().toISOString();
			const taskId = `task_${crypto.randomUUID()}`;
			const existingTasks = await runtime.store.listTasks(auth.user.id, { projectId });
			const existingDeps = await runtime.store.listTaskDependencies(auth.user.id, projectId);

			const selectedOrg = runtime.agentOrg.selectRelevantAgents({
				description: `${parsed.data.title} ${parsed.data.description}`,
				projectType: project.projectType,
				sdlcStages: [parsed.data.sdlcStage],
				teamId: project.teamId,
			});
			const defaultRole = parsed.data.assignedRoleId ?? selectedOrg.selectedAgents[0]?.roleId ?? 'backend_engineer';
			const defaultAgentId =
				parsed.data.assignedAgentId ??
				selectedOrg.selectedAgents[0]?.id ??
				`builtin:${defaultRole}`;

			let taskNode: TaskNode = {
				id: taskId,
				projectId,
				userId: auth.user.id,
				title: parsed.data.title,
				description: parsed.data.description,
				sdlcStage: parsed.data.sdlcStage,
				state: 'READY',
				priority: parsed.data.priority,
				assignedAgentId: defaultAgentId,
				assignedRoleId: defaultRole,
				harness: parsed.data.harness ?? project.defaultHarness,
				inputPayload: parsed.data.inputPayload,
				retryCount: 0,
				maxRetries: 3,
				tokensUsed: 0,
				position: {
					x: (existingTasks.length % 4) * 280,
					y: Math.floor(existingTasks.length / 4) * 160,
				},
				createdAt: nowIso,
				updatedAt: nowIso,
			};

			const newDependencies: TaskDependency[] = parsed.data.dependsOnTaskIds.map((depTaskId) => ({
				id: `dep_${crypto.randomUUID()}`,
				projectId,
				taskId,
				dependsOnTaskId: depTaskId,
				dependencyType: 'finish_to_start',
				createdAt: nowIso,
			}));

			if (newDependencies.length > 0) {
				const scheduler = new TaskDagScheduler();
				const validation = scheduler.validateGraph(
					[...existingTasks, taskNode],
					[...existingDeps, ...newDependencies],
				);
				if (!validation.valid) {
					return c.json(
						{
							success: false,
							error: {
								code: 'CYCLIC_TASK_DEPENDENCY',
								message: `Task dependency graph is invalid: ${validation.cycles[0]?.join(' -> ') ?? validation.errors.join('; ')}.`,
							},
						},
						400,
					);
				}
			}

			taskNode = await runtime.store.createTask(auth.user.id, taskNode);
			for (const dep of newDependencies) {
				await runtime.store.addTaskDependency(auth.user.id, dep);
			}

			await runtime.store.recordEvent(auth.user.id, {
				id: `evt_${crypto.randomUUID()}`,
				projectId,
				userId: auth.user.id,
				taskId: taskNode.id,
				eventType: 'task.created',
				actorType: 'user',
				actorId: auth.user.id,
				toState: taskNode.state,
				payload: {
					title: taskNode.title,
					assignedRoleId: taskNode.assignedRoleId,
					assignedAgentId: taskNode.assignedAgentId,
				},
				createdAt: nowIso,
			});

			let approval: ApprovalRequest | undefined;
			let execution:
				| {
						status: 'completed_step' | 'WAITING_FOR_QUOTA' | 'queued_workflow';
						providerId?: string;
						modelId?: string;
						content?: string;
						workflowInstanceId?: string;
						retryAfterMs?: number;
						resumeAt?: string;
						fallbackCount?: number;
				  }
				| undefined;

			if (parsed.data.executeNow) {
				const runningTransition = transitionTaskState(taskNode, 'RUNNING', {
					actorType: 'system',
					actorId: 'helios-control-plane',
					nowIso: new Date().toISOString(),
				});
				taskNode =
					(await runtime.store.updateTask(auth.user.id, taskNode.id, {
						state: 'RUNNING',
						startedAt: runningTransition.task.startedAt,
					})) ?? runningTransition.task;

				try {
					const inferenceResult = await runtime.intelligenceRouter.complete(
						{
							requestId: `task-exec-${taskNode.id}`,
							userId: auth.user.id,
							projectId,
							taskId: taskNode.id,
							agentRole: taskNode.assignedRoleId,
							model: parsed.data.model ?? 'helios/auto-free',
							preferredProviders: parsed.data.preferredProviders,
							nonReplayableSideEffects: parsed.data.nonReplayableSideEffects,
							messages: [
								{
									role: 'system',
									content: `You are Helios ${taskNode.assignedRoleId ?? 'engineer'} executing SDLC stage ${taskNode.sdlcStage}.`,
								},
								{
									role: 'user',
									content: `${taskNode.title}\n\n${taskNode.description}`.trim(),
								},
							],
							stream: false,
							dataGovernance: {
								isEeaOrUkOrCh: false,
								confidentialRepo: project.dataGovernance?.confidentialRepo ?? false,
								containsPiiOrSecrets: false,
								allowTrainingOnInputs: false,
								allowPrototypingProviders:
									runtime.costPolicyEngine.getPolicy().allowPrototypingProviders,
							},
						},
						{ routingPolicy: runtime.getRoutingPolicy() },
					);

					const safeContent = runtime.secretRedactor.redact(inferenceResult.content, {
						targetContext: 'artifact',
						fieldPath: 'task.output',
					}).redactedText;

					const nextState: TaskState = parsed.data.requireApproval
						? 'WAITING_FOR_APPROVAL'
						: 'VERIFYING';

					taskNode =
						(await runtime.store.updateTask(auth.user.id, taskNode.id, {
							state: nextState,
							tokensUsed: inferenceResult.usage.totalTokens,
							outputPayload: {
								summary: safeContent,
								providerId: inferenceResult.providerId,
								modelId: inferenceResult.modelId,
								fallbackCount: inferenceResult.fallbackCount,
								usageSource: inferenceResult.usage.source,
							},
							waitingReason: parsed.data.requireApproval
								? 'Human approval requested before proceeding.'
								: undefined,
						})) ?? taskNode;

					const nowSnapIso = new Date().toISOString();
					await runtime.store.recordUsageSnapshot(auth.user.id, {
						id: `usg_${crypto.randomUUID()}`,
						providerId: inferenceResult.providerId,
						modelId: inferenceResult.modelId,
						userId: auth.user.id,
						projectId,
						source: inferenceResult.usage.source,
						window: 'day',
						windowStart: nowSnapIso,
						windowEnd: nowSnapIso,
						requestsUsed: 1,
						inputTokensUsed: inferenceResult.usage.promptTokens,
						outputTokensUsed: inferenceResult.usage.completionTokens,
						neuronsUsed: inferenceResult.usage.neuronsUsed,
						estimatedOutOfPocketUsd: 0,
						capturedAt: nowSnapIso,
					});

					if (parsed.data.requireApproval) {
						approval = await runtime.store.createApproval(
							auth.user.id,
							ApprovalRequestSchema.parse({
								id: `appr_${crypto.randomUUID()}`,
								projectId,
								userId: auth.user.id,
								taskId: taskNode.id,
								actionType: 'stage_gate',
								title: `Approve task "${taskNode.title}"`,
								description: `Review agent output from ${inferenceResult.providerId}:${inferenceResult.modelId} before proceeding.`,
								requestedBy: taskNode.assignedAgentId ?? 'helios-orchestrator',
								status: 'pending',
								riskLevel: 'medium',
								payload: {
									providerId: inferenceResult.providerId,
									modelId: inferenceResult.modelId,
								},
								createdAt: nowSnapIso,
							}),
						);
					}

					execution = {
						status: 'completed_step',
						providerId: inferenceResult.providerId,
						modelId: inferenceResult.modelId,
						content: safeContent,
						fallbackCount: inferenceResult.fallbackCount,
					};
				} catch (execError) {
					if (execError instanceof WaitingForQuotaError) {
						taskNode =
							(await runtime.store.updateTask(auth.user.id, taskNode.id, {
								state: 'WAITING_FOR_QUOTA',
								waitingReason: execError.message,
								resumeAfter: execError.resumeAt,
							})) ?? taskNode;
						execution = {
							status: 'WAITING_FOR_QUOTA',
							retryAfterMs: execError.retryAfterMs,
							resumeAt: execError.resumeAt,
						};
						return c.json({ task: taskNode, dependencies: newDependencies, execution }, 202);
					}
					if (execError instanceof CostPolicyBlockedError) {
						await runtime.store.updateTask(auth.user.id, taskNode.id, {
							state: 'FAILED',
							errorMessage: execError.message,
						});
						return mapHeliosError(c, execError, runtime);
					}
					await runtime.store.updateTask(auth.user.id, taskNode.id, {
						state: 'FAILED',
						errorMessage:
							execError instanceof Error ? execError.message : String(execError),
					});
					return mapHeliosError(c, execError, runtime);
				}
			} else if (parsed.data.requireApproval) {
				taskNode =
					(await runtime.store.updateTask(auth.user.id, taskNode.id, {
						state: 'WAITING_FOR_APPROVAL',
						waitingReason: 'Awaiting explicit human approval before execution.',
					})) ?? taskNode;
				approval = await runtime.store.createApproval(
					auth.user.id,
					ApprovalRequestSchema.parse({
						id: `appr_${crypto.randomUUID()}`,
						projectId,
						userId: auth.user.id,
						taskId: taskNode.id,
						actionType: 'stage_gate',
						title: `Approve task "${taskNode.title}"`,
						description: taskNode.description || `Approve execution of ${taskNode.title}`,
						requestedBy: auth.user.id,
						status: 'pending',
						riskLevel: 'medium',
						payload: {},
						createdAt: new Date().toISOString(),
					}),
				);
			} else if (runtime.heliosEnv.HELIOS_TASK_WORKFLOW) {
				try {
					const wfInstance = await runtime.heliosEnv.HELIOS_TASK_WORKFLOW.create({
						id: `wf-${taskNode.id}`,
						params: {
							projectId,
							userId: auth.user.id,
							taskId: taskNode.id,
							prompt: `${taskNode.title}\n${taskNode.description}`.trim(),
						},
					});
					taskNode =
						(await runtime.store.updateTask(auth.user.id, taskNode.id, {
							state: 'QUEUED',
						})) ?? taskNode;
					execution = {
						status: 'queued_workflow',
						workflowInstanceId: wfInstance.id,
					};
				} catch {
					// Keep task in READY state if workflow runtime is unavailable in local dev.
				}
			}

			return c.json(
				{
					task: taskNode,
					dependencies: newDependencies,
					...(approval ? { approval } : {}),
					...(execution ? { execution } : {}),
				},
				201,
			);
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.get('/tasks', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		try {
			const projectId = c.req.query('projectId') || undefined;
			const stateRaw = c.req.query('state');
			const stageRaw = c.req.query('sdlcStage');
			const stateParsed = stateRaw ? TaskStateSchema.safeParse(stateRaw) : undefined;
			const stageParsed = stageRaw ? SdlcStageSchema.safeParse(stageRaw) : undefined;

			const [tasks, dependencies, pendingApprovals] = await Promise.all([
				runtime.store.listTasks(auth.user.id, {
					projectId,
					state: stateParsed?.success ? stateParsed.data : undefined,
					sdlcStage: stageParsed?.success ? stageParsed.data : undefined,
				}),
				runtime.store.listTaskDependencies(auth.user.id, projectId),
				runtime.store.listApprovals(auth.user.id, { projectId, status: 'pending' }),
			]);
			return c.json({ tasks, dependencies, pendingApprovals });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.get('/tasks/:taskId', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const taskId = c.req.param('taskId');

		try {
			const task = await runtime.requireTaskForTenant(auth.user.id, taskId);
			if (!task) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Task not found' } },
					404,
				);
			}
			const [approvals, events] = await Promise.all([
				runtime.store.listApprovals(auth.user.id, { taskId }),
				runtime.store.listEvents(auth.user.id, task.projectId, 50),
			]);
			return c.json({
				task,
				approvals,
				events: events.filter((e) => e.taskId === taskId),
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/tasks/:taskId/approve', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const taskId = c.req.param('taskId');
		const rawBody = await c.req.json().catch(() => ({}));
		const body = TaskActionBodySchema.safeParse(rawBody);
		const input = body.success ? body.data : {};

		try {
			const task = await runtime.requireTaskForTenant(auth.user.id, taskId);
			if (!task) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Task not found' } },
					404,
				);
			}

			const pendingApprovals = await runtime.store.listApprovals(auth.user.id, {
				taskId,
				status: 'pending',
			});
			const targetApproval = input.approvalId
				? pendingApprovals.find((a) => a.id === input.approvalId)
				: pendingApprovals[0];

			let resolvedApproval: ApprovalRequest | null = null;
			if (targetApproval) {
				resolvedApproval = await runtime.store.decideApproval(
					auth.user.id,
					targetApproval.id,
					{
						status: 'approved',
						decidedBy: auth.user.id,
						comment: input.comment,
					},
				);
			}

			const nextState: TaskState =
				task.state === 'WAITING_FOR_APPROVAL' ? 'READY' : task.state;
			const updatedTask =
				nextState !== task.state
					? (await runtime.store.updateTask(auth.user.id, task.id, {
							state: nextState,
							waitingReason: undefined,
						})) ?? task
					: task;

			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				userId: auth.user.id,
				projectId: task.projectId,
				taskId: task.id,
				category: 'approval_gate',
				action: 'task.approved',
				actorType: 'user',
				actorId: auth.user.id,
				resourceType: 'helios_task',
				resourceId: task.id,
				outcome: 'allowed',
				severity: 'info',
				summary: `Approved task "${task.title}"`,
				metadata: { approvalId: resolvedApproval?.id ?? null, comment: input.comment ?? null },
				createdAt: new Date().toISOString(),
			});

			return c.json({ task: updatedTask, approval: resolvedApproval });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/tasks/:taskId/reject', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const taskId = c.req.param('taskId');
		const rawBody = await c.req.json().catch(() => ({}));
		const body = TaskActionBodySchema.safeParse(rawBody);
		const input = body.success ? body.data : {};

		try {
			const task = await runtime.requireTaskForTenant(auth.user.id, taskId);
			if (!task) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Task not found' } },
					404,
				);
			}

			const pendingApprovals = await runtime.store.listApprovals(auth.user.id, {
				taskId,
				status: 'pending',
			});
			const targetApproval = input.approvalId
				? pendingApprovals.find((a) => a.id === input.approvalId)
				: pendingApprovals[0];

			let resolvedApproval: ApprovalRequest | null = null;
			if (targetApproval) {
				resolvedApproval = await runtime.store.decideApproval(
					auth.user.id,
					targetApproval.id,
					{
						status: 'rejected',
						decidedBy: auth.user.id,
						comment: input.comment ?? input.reason,
					},
				);
			}

			const updatedTask =
				(await runtime.store.updateTask(auth.user.id, task.id, {
					state: 'CANCELLED',
					errorMessage: input.reason ?? input.comment ?? 'Rejected by human reviewer',
					completedAt: new Date().toISOString(),
				})) ?? task;

			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				userId: auth.user.id,
				projectId: task.projectId,
				taskId: task.id,
				category: 'approval_gate',
				action: 'task.rejected',
				actorType: 'user',
				actorId: auth.user.id,
				resourceType: 'helios_task',
				resourceId: task.id,
				outcome: 'blocked',
				severity: 'medium',
				summary: `Rejected task "${task.title}"`,
				metadata: { approvalId: resolvedApproval?.id ?? null },
				createdAt: new Date().toISOString(),
			});

			return c.json({ task: updatedTask, approval: resolvedApproval });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/tasks/:taskId/cancel', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const taskId = c.req.param('taskId');
		const rawBody = await c.req.json().catch(() => ({}));
		const body = TaskActionBodySchema.safeParse(rawBody);
		const input = body.success ? body.data : {};

		try {
			const task = await runtime.requireTaskForTenant(auth.user.id, taskId);
			if (!task) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Task not found' } },
					404,
				);
			}

			const transitioned = transitionTaskState(task, 'CANCELLED', {
				actorType: 'user',
				actorId: auth.user.id,
				reason: input.reason ?? 'Cancelled by user',
				nowIso: new Date().toISOString(),
			});
			const updatedTask =
				(await runtime.store.updateTask(auth.user.id, task.id, {
					state: 'CANCELLED',
					errorMessage: input.reason ?? 'Cancelled by user',
					completedAt: transitioned.task.completedAt,
				})) ?? transitioned.task;

			await runtime.store.recordEvent(auth.user.id, transitioned.event);
			return c.json({ task: updatedTask });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/tasks/:taskId/resume', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const taskId = c.req.param('taskId');
		const rawBody = await c.req.json().catch(() => ({}));
		const body = TaskActionBodySchema.safeParse(rawBody);
		const input = body.success ? body.data : {};

		try {
			const killState = runtime.costPolicyEngine.getKillSwitchState();
			if (killState.globalHalted) {
				return c.json(
					{
						success: false,
						error: {
							code: 'BLOCKED_GLOBAL_KILL_SWITCH',
							message: 'Cannot resume task while global kill switch is active.',
						},
					},
					403,
				);
			}

			const task = await runtime.requireTaskForTenant(auth.user.id, taskId);
			if (!task) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Task not found' } },
					404,
				);
			}

			const transitioned = transitionTaskState(task, 'READY', {
				actorType: 'user',
				actorId: auth.user.id,
				reason: input.reason ?? 'Resumed by user',
				nowIso: new Date().toISOString(),
			});
			const updatedTask =
				(await runtime.store.updateTask(auth.user.id, task.id, {
					state: 'READY',
					waitingReason: undefined,
					resumeAfter: undefined,
					errorMessage: undefined,
				})) ?? transitioned.task;

			await runtime.store.recordEvent(auth.user.id, transitioned.event);
			return c.json({ task: updatedTask });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// ========================================
	// 4. AGENTS & TEAMS
	// ========================================
	helios.get('/agents', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		try {
			const custom = await runtime.store.listCustomAgents(auth.user.id);
			const merged = new Map<string, AgentDefinition>();
			for (const builtIn of BUILT_IN_AGENT_DEFINITIONS) {
				merged.set(builtIn.id, builtIn);
			}
			for (const customAgent of custom) {
				merged.set(customAgent.id, customAgent);
			}
			return c.json({ agents: [...merged.values()] });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/agents', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, CreateAgentBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			const nowIso = new Date().toISOString();
			const agent = AgentDefinitionSchema.parse({
				...parsed.data,
				id: parsed.data.id ?? `custom:${crypto.randomUUID()}`,
				userId: auth.user.id,
				isCustom: true,
				inputSchemaJson: {},
				outputSchemaJson: {},
				version: 1,
				createdAt: nowIso,
				updatedAt: nowIso,
			});
			const saved = await runtime.store.saveCustomAgent(auth.user.id, agent);
			runtime.agentOrg.registerAgent(saved);
			return c.json({ agent: saved }, 201);
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.patch('/agents/:id', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const agentId = c.req.param('id');
		const parsed = await parseJsonBody(c, PatchAgentBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			const custom = await runtime.store.listCustomAgents(auth.user.id);
			const existing =
				custom.find((a) => a.id === agentId) ??
				BUILT_IN_AGENT_DEFINITIONS.find((a) => a.id === agentId);
			if (!existing) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Agent not found' } },
					404,
				);
			}

			const updated = AgentDefinitionSchema.parse({
				...existing,
				...parsed.data,
				id: existing.id,
				userId: auth.user.id,
				version: existing.version + 1,
				updatedAt: new Date().toISOString(),
			});
			const saved = await runtime.store.saveCustomAgent(auth.user.id, updated);
			runtime.agentOrg.registerAgent(saved);
			return c.json({ agent: saved });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.get('/teams', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		try {
			const custom = await runtime.store.listCustomTeams(auth.user.id);
			const merged = new Map<string, AgentTeamDefinition>();
			for (const tpl of BUILT_IN_TEAM_TEMPLATES) {
				merged.set(tpl.id, tpl);
			}
			for (const team of custom) {
				merged.set(team.id, team);
			}
			return c.json({ teams: [...merged.values()] });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/teams', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, CreateTeamBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			const nowIso = new Date().toISOString();
			const team = AgentTeamDefinitionSchema.parse({
				...parsed.data,
				id: parsed.data.id ?? `team_${crypto.randomUUID()}`,
				userId: auth.user.id,
				createdAt: nowIso,
				updatedAt: nowIso,
			});
			const saved = await runtime.store.saveCustomTeam(auth.user.id, team);
			runtime.agentOrg.registerTeam(saved);
			return c.json({ team: saved }, 201);
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// ========================================
	// 5. INTELLIGENCE ROUTER & FREE-TIER CONTROL CENTER
	// ========================================
	helios.get('/intelligence/status', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);

		try {
			const [quotas, health] = await Promise.all([
				runtime.quotaCoordinator.getQuotaStatus(),
				runtime.intelligenceRouter.getProviderHealthSnapshots(),
			]);
			const models = runtime.modelRegistry.listModels().map((profile) => ({
				...profile,
				metrics: runtime.modelRegistry.getModelMetrics(profile.providerId, profile.modelId),
			}));
			const credPresence = getProviderCredentialPresence(runtime.heliosEnv);
			const providers = (
				['groq', 'openrouter', 'workers_ai', 'gemini', 'nvidia_nim', 'ollama', 'openai_compatible'] as const
			).map((providerId: InferenceProviderId) => {
				const q = quotas.find((item) => item.providerId === providerId);
				const h = health.find((item) => item.providerId === providerId);
				const configured =
					providerId === 'groq'
						? credPresence.groq
						: providerId === 'openrouter'
							? credPresence.openrouter
							: providerId === 'workers_ai'
								? credPresence.workersAi
								: providerId === 'gemini'
									? credPresence.gemini
									: providerId === 'nvidia_nim'
										? credPresence.nvidiaNim
										: providerId === 'ollama'
											? credPresence.ollama
											: credPresence.openaiCompatible;
				return {
					providerId,
					configured,
					killSwitchDisabled: runtime.costPolicyEngine.isProviderKilled(providerId).disabled,
					quota: q ?? null,
					health: h ?? null,
				};
			});

			return c.json({
				routingPolicy: runtime.getRoutingPolicy(),
				providers,
				models,
				quotas,
				health,
				fallbackHistory: runtime.intelligenceRouter.getFallbackHistory(),
				costPolicy: runtime.costPolicyEngine.getPolicy(),
				killSwitch: runtime.costPolicyEngine.getKillSwitchState(),
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.put('/intelligence/routing-policy', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, RoutingPolicySchema.partial());
		if (!parsed.ok) return parsed.response;

		try {
			if (
				runtime.costPolicyEngine.getPolicy().FREE_ONLY &&
				parsed.data.enforceFreeOnly === false
			) {
				return c.json(
					{
						success: false,
						error: {
							code: 'FREE_ONLY_IMMUTABLE',
							message:
								'Cannot disable enforceFreeOnly while server-side FREE_ONLY=true is active.',
						},
					},
					403,
				);
			}
			const updated = runtime.updateRoutingPolicy(parsed.data);
			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				userId: auth.user.id,
				category: 'cost_policy',
				action: 'routing_policy.updated',
				actorType: 'user',
				actorId: auth.user.id,
				resourceType: 'routing_policy',
				resourceId: updated.id,
				outcome: 'allowed',
				severity: 'info',
				summary: `Updated intelligence routing policy (${updated.strategy})`,
				metadata: { strategy: updated.strategy, providerOrder: updated.providerOrder },
				createdAt: new Date().toISOString(),
			});
			return c.json({ routingPolicy: updated });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.get('/free-tier/status', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);

		try {
			const [quotas, usage, settings] = await Promise.all([
				runtime.quotaCoordinator.getQuotaStatus(),
				runtime.getUsageBreakdown(auth.user.id),
				runtime.getEffectiveSettings(auth.user.id),
			]);
			const credPresence = getProviderCredentialPresence(runtime.heliosEnv);

			const providers = PROVIDER_ALLOWANCE_CATALOG.map((spec) => {
				const quota = quotas.find((q) => q.providerId === spec.providerId) ?? null;
				const killStatus = runtime.costPolicyEngine.isProviderKilled(spec.providerId);
				const configured =
					spec.providerId === 'groq'
						? credPresence.groq
						: spec.providerId === 'openrouter'
							? credPresence.openrouter
							: spec.providerId === 'workers_ai'
								? credPresence.workersAi
								: spec.providerId === 'gemini'
									? credPresence.gemini
									: spec.providerId === 'nvidia_nim'
										? credPresence.nvidiaNim
										: spec.providerId === 'modal_starter'
											? credPresence.modalGateway
											: spec.providerId === 'e2b'
												? credPresence.e2b
												: spec.providerId === 'ollama'
													? credPresence.ollama
													: spec.providerId === 'github_actions'
														? credPresence.githubToken || credPresence.githubApp
														: true;

				return {
					...spec,
					configured,
					killSwitchDisabled: killStatus.disabled,
					killSwitchReason: killStatus.reason ?? null,
					quota,
				};
			});

			return c.json({
				profile: settings.policy.profileName,
				freeOnly: settings.policy.FREE_ONLY,
				policy: settings.policy,
				killSwitch: settings.killSwitch,
				providers,
				usage,
				quotas,
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/free-tier/kill-switch', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, KillSwitchBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			if (parsed.data.scope === 'provider' && !parsed.data.providerId) {
				return c.json(
					{
						success: false,
						error: {
							code: 'VALIDATION_ERROR',
							message: 'providerId is required when scope is "provider".',
						},
					},
					400,
				);
			}
			const killSwitch = await runtime.applyKillSwitch(auth.user.id, parsed.data);
			return c.json({ killSwitch });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// ========================================
	// 6. COMPUTE & WORKSPACES
	// ========================================
	helios.get('/compute/status', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);

		try {
			const policy = runtime.costPolicyEngine.getPolicy();
			const providers = runtime.executionRouter.listProviders().map((provider) => {
				const eligibility = provider.isEligible(policy);
				return {
					providerId: provider.id,
					capabilities: provider.capabilities,
					eligible: eligibility.eligible,
					reasonCode: eligibility.reasonCode ?? null,
					reason: eligibility.reason ?? null,
				};
			});
			const workspaces = await runtime.store.listWorkspaces(auth.user.id);
			const activeWorkspaces = workspaces.filter(
				(w) => w.status !== 'terminated' && w.status !== 'failed',
			);
			return c.json({
				providers,
				workspaces,
				reservations: activeWorkspaces.map((w) => ({
					workspaceId: w.id,
					projectId: w.projectId,
					providerId: w.providerId,
					cpuLimit: w.cpuLimit,
					memoryLimitMiB: w.memoryLimitMiB,
					estimatedCreditUsd: w.estimatedCreditUsd,
					status: w.status,
				})),
				policy: {
					freeOnly: policy.FREE_ONLY,
					modalVerifiedZeroSpend: getProviderCredentialPresence(runtime.heliosEnv)
						.modalVerifiedZeroSpend,
					modalWorkspaceSpendLimitUsd: policy.modalWorkspaceSpendLimitUsd,
					modalWorkspaceBudgetUsd: policy.modalWorkspaceBudgetUsd,
				},
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/compute/workspaces', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, CreateWorkspaceBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			if (runtime.costPolicyEngine.getKillSwitchState().globalHalted) {
				return c.json(
					{
						success: false,
						error: {
							code: 'BLOCKED_GLOBAL_KILL_SWITCH',
							message: 'Workspace creation halted by global kill switch.',
						},
					},
					403,
				);
			}

			const project = await runtime.requireProjectForTenant(
				auth.user.id,
				parsed.data.projectId,
			);
			if (!project) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
					404,
				);
			}

			const projectType = parsed.data.projectType ?? project.projectType;
			const routingDecision = runtime.executionRouter.route({
				projectId: project.id,
				userId: auth.user.id,
				projectType,
				workloadKind: parsed.data.workloadKind,
				cpuLimit: parsed.data.cpuLimit,
				memoryLimitMiB: parsed.data.memoryLimitMiB,
				estimatedComputeSeconds: parsed.data.timeoutSeconds,
				preferredProviderId: parsed.data.preferredProviderId,
			});

			if (routingDecision.outcome === 'waiting_for_compute') {
				return c.json(
					{
						success: false,
						error: {
							code: routingDecision.reasonCode,
							taskState: routingDecision.taskState,
							message: routingDecision.explanation,
							resumeHint: routingDecision.resumeHint,
							rejectedProviders: routingDecision.rejectedProviders,
						},
					},
					429,
				);
			}

			if (routingDecision.outcome === 'blocked' || !routingDecision.providerId) {
				return c.json(
					{
						success: false,
						error: {
							code: routingDecision.reasonCode,
							message: routingDecision.explanation,
							rejectedProviders: routingDecision.rejectedProviders,
						},
					},
					403,
				);
			}

			const nowIso = new Date().toISOString();
			const workspace: HeliosWorkspaceRecord = {
				id: `ws_${crypto.randomUUID()}`,
				projectId: project.id,
				userId: auth.user.id,
				providerId: routingDecision.providerId,
				projectType,
				branchName: parsed.data.branchName,
				workingDirectory: '/workspace',
				status: 'ready',
				cpuLimit: parsed.data.cpuLimit,
				memoryLimitMiB: parsed.data.memoryLimitMiB,
				timeoutSeconds: parsed.data.timeoutSeconds,
				computeSecondsUsed: 0,
				estimatedCreditUsd: 0,
				createdAt: nowIso,
				updatedAt: nowIso,
			};

			const saved = await runtime.store.createWorkspace(auth.user.id, workspace);
			return c.json({ workspace: saved, routingDecision }, 201);
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.delete('/compute/workspaces/:id', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const workspaceId = c.req.param('id');

		try {
			const existing = await runtime.store.getWorkspace(auth.user.id, workspaceId);
			if (!existing) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Workspace not found' } },
					404,
				);
			}
			await runtime.store.terminateWorkspace(auth.user.id, workspaceId);
			return c.json({ terminated: true, workspaceId });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// ========================================
	// 7. QUALITY CENTER
	// ========================================
	helios.get('/quality/summary', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);

		try {
			const projectId = c.req.query('projectId') || undefined;
			if (projectId) {
				const project = await runtime.requireProjectForTenant(auth.user.id, projectId);
				if (!project) {
					return c.json(
						{ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
						404,
					);
				}
			}

			const [builds, tests, findings, projects] = await Promise.all([
				runtime.store.listBuilds(auth.user.id, projectId),
				runtime.store.listTests(auth.user.id, projectId),
				runtime.store.listFindings(auth.user.id, projectId),
				projectId
					? runtime.store.getProject(auth.user.id, projectId).then((p) => (p ? [p] : []))
					: runtime.store.listProjects(auth.user.id),
			]);

			const reviews = findings.filter((f) => f.reviewerRole === 'code_reviewer');
			const securityFindings = findings.filter((f) => f.reviewerRole === 'security_engineer');
			const acceptanceCriteria = await Promise.all(
				projects.slice(0, 10).map(async (project) => ({
					projectId: project.id,
					projectName: project.name,
					evidence: await runtime.buildVerificationEvidence(auth.user.id, project.id),
				})),
			);

			return c.json({
				builds,
				tests,
				securityFindings,
				reviews,
				findings,
				acceptanceCriteria,
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// ========================================
	// 8. GITHUB
	// ========================================
	helios.get('/github/status', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);

		try {
			const projectId = c.req.query('projectId') || undefined;
			const repositories = await runtime.store.listRepositories(auth.user.id, projectId);
			const creds = getProviderCredentialPresence(runtime.heliosEnv);
			const pullRequests = runtime.listRecordedPullRequests(auth.user.id);

			return c.json({
				configured: Boolean(runtime.githubClient),
				authMode: creds.githubApp ? 'github_app' : creds.githubToken ? 'pat' : 'unconfigured',
				webhookConfigured: Boolean(runtime.webhookProcessor),
				protectedBranches: [...DEFAULT_PROTECTED_BRANCHES],
				repositories,
				branches: [],
				commits: [],
				pullRequests,
				issues: [],
				workflowRuns: [],
				recentWebhookEvents: runtime.getRecentWebhookEvents(),
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/github/pr', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, CreateGitHubPrBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			if (runtime.costPolicyEngine.getKillSwitchState().globalHalted) {
				return c.json(
					{
						success: false,
						error: {
							code: 'BLOCKED_GLOBAL_KILL_SWITCH',
							message: 'Pull request creation halted by global kill switch.',
						},
					},
					403,
				);
			}

			if (parsed.data.projectId) {
				const project = await runtime.requireProjectForTenant(
					auth.user.id,
					parsed.data.projectId,
				);
				if (!project) {
					return c.json(
						{ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
						404,
					);
				}
			}

			if (!runtime.githubClient) {
				return c.json(
					{
						success: false,
						error: {
							code: 'GITHUB_NOT_CONFIGURED',
							message:
								'GitHub App credentials or GITHUB_TOKEN must be configured server-side to open Pull Requests.',
						},
					},
					503,
				);
			}

			// Guard protected production branches before opening a PR from them
			runtime.githubClient.assertBranchWritableByAgent(
				parsed.data.headBranch,
				'create_pull_request',
				{ defaultBranch: parsed.data.baseBranch },
			);

			const pullRequest = await runtime.githubClient.createPullRequest({
				owner: parsed.data.owner,
				repo: parsed.data.repo,
				title: parsed.data.title,
				body: parsed.data.body,
				headBranch: parsed.data.headBranch,
				baseBranch: parsed.data.baseBranch,
				draft: parsed.data.draft,
			});

			runtime.recordPullRequest(auth.user.id, pullRequest);
			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				userId: auth.user.id,
				projectId: parsed.data.projectId,
				category: 'approval_gate',
				action: 'github.pr_created',
				actorType: 'user',
				actorId: auth.user.id,
				resourceType: 'github_pr',
				resourceId: `${parsed.data.owner}/${parsed.data.repo}#${pullRequest.number}`,
				outcome: 'allowed',
				severity: 'info',
				summary: `Created PR #${pullRequest.number} (${parsed.data.headBranch} -> ${parsed.data.baseBranch})`,
				metadata: {
					headBranch: parsed.data.headBranch,
					baseBranch: parsed.data.baseBranch,
					htmlUrl: pullRequest.htmlUrl,
				},
				createdAt: new Date().toISOString(),
			});

			return c.json({ pullRequest }, 201);
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// ========================================
	// 9. DEPLOYMENTS & COMPATIBILITY ANALYZER
	// ========================================
	helios.get('/deployments', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);

		try {
			const projectId = c.req.query('projectId') || undefined;
			const [deployments, pendingApprovals] = await Promise.all([
				runtime.store.listDeployments(auth.user.id, projectId),
				runtime.store.listApprovals(auth.user.id, { projectId, status: 'pending' }),
			]);
			return c.json({
				deployments,
				pendingApprovals: pendingApprovals.filter(
					(a) => a.actionType === 'deploy_production',
				),
				supportedFreeTargets: [
					'cloudflare_workers_assets',
					'cloudflare_pages',
					'github_pages',
					'source_export_blocked',
				],
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/deployments/analyze', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, AnalyzeCompatibilityBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			const result = runtime.analyzer.analyze({
				files: parsed.data.files,
				fileContents: parsed.data.fileContents,
				explicitProjectType: parsed.data.explicitProjectType,
				requestedTarget: parsed.data.requestedTarget,
				hasPersistentBackgroundProcess: parsed.data.hasPersistentBackgroundProcess,
				costPolicy: runtime.costPolicyEngine.getPolicy(),
			});
			return c.json(result);
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/deployments', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, CreateDeploymentBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			if (runtime.costPolicyEngine.getKillSwitchState().globalHalted) {
				return c.json(
					{
						success: false,
						error: {
							code: 'BLOCKED_GLOBAL_KILL_SWITCH',
							message: 'Deployments are halted while global kill switch is active.',
						},
					},
					403,
				);
			}

			const project = await runtime.requireProjectForTenant(
				auth.user.id,
				parsed.data.projectId,
			);
			if (!project) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
					404,
				);
			}

			const approval = parsed.data.approvalId
				? (await runtime.store.getApproval(auth.user.id, parsed.data.approvalId)) ?? undefined
				: undefined;

			const outcome = await runtime.deploymentManager.deploy({
				projectId: project.id,
				userId: auth.user.id,
				projectName: parsed.data.projectName ?? project.name,
				environment: parsed.data.environment,
				files: parsed.data.files,
				fileContents: parsed.data.fileContents,
				explicitProjectType: parsed.data.explicitProjectType ?? project.projectType,
				requestedTarget: parsed.data.requestedTarget,
				hasPersistentBackgroundProcess: parsed.data.hasPersistentBackgroundProcess,
				commitSha: parsed.data.commitSha,
				branchName: parsed.data.branchName,
				repoOwner: parsed.data.repoOwner,
				repoName: parsed.data.repoName,
				approval,
				requestedBy: auth.user.id,
			});

			let pendingApproval = outcome.pendingApprovalRequest;
			if (pendingApproval) {
				pendingApproval = await runtime.store.createApproval(auth.user.id, pendingApproval);
			}

			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				userId: auth.user.id,
				projectId: project.id,
				category: 'deployment',
				action: `deployment.${outcome.reasonCode.toLowerCase()}`,
				actorType: 'user',
				actorId: auth.user.id,
				resourceType: 'helios_deployment',
				resourceId: outcome.record.id,
				outcome: outcome.allowed ? 'succeeded' : 'blocked',
				severity: outcome.allowed ? 'info' : 'medium',
				summary: outcome.message,
				metadata: {
					target: outcome.record.target,
					environment: outcome.record.environment,
					reasonCode: outcome.reasonCode,
				},
				createdAt: new Date().toISOString(),
			});

			const statusCode = outcome.allowed
				? 201
				: outcome.requiresApproval
					? 202
					: outcome.reasonCode === 'BLOCKED_INCOMPATIBLE_SOURCE_EXPORT'
						? 422
						: 400;

			return c.json(
				{
					outcome,
					deployment: outcome.record,
					...(pendingApproval ? { pendingApproval } : {}),
				},
				statusCode,
			);
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/deployments/:id/approve', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const deploymentId = c.req.param('id');
		const rawBody = await c.req.json().catch(() => ({}));
		const body = DeploymentActionBodySchema.safeParse(rawBody);
		const input = body.success ? body.data : {};

		try {
			const deployment = await runtime.store.getDeployment(auth.user.id, deploymentId);
			if (!deployment) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Deployment not found' } },
					404,
				);
			}

			const approvalId = input.approvalId ?? deployment.approvalId;
			let resolvedApproval: ApprovalRequest | null = null;
			if (approvalId) {
				resolvedApproval = await runtime.store.decideApproval(auth.user.id, approvalId, {
					status: 'approved',
					decidedBy: auth.user.id,
					comment: input.comment,
				});
			}

			const nowIso = new Date().toISOString();
			const updated = await runtime.store.saveDeployment(auth.user.id, {
				...deployment,
				status: 'live',
				approvalId: resolvedApproval?.id ?? approvalId,
				deployedAt: nowIso,
				updatedAt: nowIso,
				logsSummary: `Approved by ${auth.user.id}${input.comment ? `: ${input.comment}` : ''}`,
			});

			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				userId: auth.user.id,
				projectId: deployment.projectId,
				category: 'deployment',
				action: 'deployment.approved',
				actorType: 'user',
				actorId: auth.user.id,
				resourceType: 'helios_deployment',
				resourceId: deployment.id,
				outcome: 'allowed',
				severity: 'info',
				summary: `Approved deployment ${deployment.id} (${deployment.environment})`,
				metadata: { approvalId: resolvedApproval?.id ?? approvalId ?? null },
				createdAt: nowIso,
			});

			return c.json({ deployment: updated, approval: resolvedApproval });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/deployments/:id/rollback', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const deploymentId = c.req.param('id');
		const rawBody = await c.req.json().catch(() => ({}));
		const body = DeploymentActionBodySchema.safeParse(rawBody);
		const input = body.success ? body.data : {};

		try {
			const deployment = await runtime.store.getDeployment(auth.user.id, deploymentId);
			if (!deployment) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Deployment not found' } },
					404,
				);
			}

			const nowIso = new Date().toISOString();
			const updated = await runtime.store.saveDeployment(auth.user.id, {
				...deployment,
				status: 'rolled_back',
				updatedAt: nowIso,
				logsSummary: `Rolled back by ${auth.user.id}: ${input.reason ?? 'Operator rollback requested'}`,
			});

			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				userId: auth.user.id,
				projectId: deployment.projectId,
				category: 'deployment',
				action: 'deployment.rolled_back',
				actorType: 'user',
				actorId: auth.user.id,
				resourceType: 'helios_deployment',
				resourceId: deployment.id,
				outcome: 'succeeded',
				severity: 'medium',
				summary: `Rolled back deployment ${deployment.id}`,
				metadata: { reason: input.reason ?? null },
				createdAt: nowIso,
			});

			return c.json({
				deployment: updated,
				rollback: {
					deploymentId: deployment.id,
					rolledBackAt: nowIso,
					reason: input.reason ?? 'Operator rollback requested',
				},
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// ========================================
	// 10. TIERED PREVIEWS
	// ========================================
	helios.get('/previews', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		try {
			const projectId = c.req.query('projectId') || undefined;
			const records = runtime.previewManager
				.listPreviews(projectId)
				.filter((r) => r.session.userId === auth.user.id);
			return c.json({
				previews: records.map((r) => ({
					...r.session,
					isolation: r.isolation,
				})),
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/previews', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, CreatePreviewBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			if (runtime.costPolicyEngine.getKillSwitchState().globalHalted) {
				return c.json(
					{
						success: false,
						error: {
							code: 'BLOCKED_GLOBAL_KILL_SWITCH',
							message: 'Preview provisioning halted by global kill switch.',
						},
					},
					403,
				);
			}

			const project = await runtime.requireProjectForTenant(
				auth.user.id,
				parsed.data.projectId,
			);
			if (!project) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
					404,
				);
			}

			const record = await runtime.previewManager.startPreview({
				projectId: project.id,
				userId: auth.user.id,
				projectType: parsed.data.projectType ?? project.projectType,
				tier: parsed.data.tier,
				workspaceId: parsed.data.workspaceId,
				sandboxSessionId: parsed.data.sandboxSessionId,
				requiresBackend: parsed.data.requiresBackend,
				previewUrl: parsed.data.previewUrl,
				port: parsed.data.port,
				htmlBundle: parsed.data.htmlBundle,
				ttlSeconds: parsed.data.ttlSeconds,
				approvalId: parsed.data.approvalId,
				approvedBy: parsed.data.approvalId ? auth.user.id : undefined,
			});

			return c.json(
				{
					preview: record.session,
					authToken: record.authToken,
					responseHeaders: record.responseHeaders,
					isolation: record.isolation,
				},
				201,
			);
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.delete('/previews/:id', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const previewId = c.req.param('id');

		try {
			const existing = runtime.previewManager.getPreview(previewId);
			if (!existing) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'Preview session not found' } },
					404,
				);
			}
			runtime.tenantGuard.assertTenantMatch(
				{ userId: auth.user.id },
				{
					resourceType: 'preview',
					resourceId: existing.session.id,
					ownerUserId: existing.session.userId,
					projectId: existing.session.projectId,
				},
			);
			await runtime.previewManager.cancelPreview(previewId);
			return c.json({ stopped: true, previewId });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// ========================================
	// 11. MCP SERVERS
	// ========================================
	helios.get('/mcp/servers', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);

		try {
			const projectId = c.req.query('projectId') || undefined;
			const allServers = await runtime.ensureBuiltInMcpServers(auth.user.id);
			const servers = projectId
				? allServers.filter((s) => !s.projectId || s.projectId === projectId)
				: allServers;
			return c.json({ servers });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/mcp/servers', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, CreateMcpServerBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			const nowIso = new Date().toISOString();
			const registration: McpServerRegistration = McpServerRegistrationSchema.parse({
				...parsed.data,
				id: parsed.data.id ?? `mcp_${crypto.randomUUID()}`,
				userId: auth.user.id,
				capabilities: [],
				status: 'active',
				createdAt: nowIso,
				updatedAt: nowIso,
			});

			// Validates endpoint via SsrfGuard inside registerServer!
			const registered = runtime.mcpRegistry.registerServer(registration);
			const saved = await runtime.store.saveMcpServer(auth.user.id, registered);

			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				userId: auth.user.id,
				projectId: saved.projectId,
				category: 'mcp_access',
				action: 'mcp.server_registered',
				actorType: 'user',
				actorId: auth.user.id,
				resourceType: 'mcp_server',
				resourceId: saved.id,
				outcome: 'allowed',
				severity: 'info',
				summary: `Registered MCP server "${saved.name}" (${saved.transport})`,
				metadata: { transport: saved.transport, freeOnlyApproved: saved.freeOnlyApproved },
				createdAt: nowIso,
			});

			return c.json({ server: saved }, 201);
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.patch('/mcp/servers/:id/allowlist', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const serverId = c.req.param('id');
		const parsed = await parseJsonBody(c, PatchMcpAllowlistBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			const servers = await runtime.ensureBuiltInMcpServers(auth.user.id);
			const existing = servers.find((s) => s.id === serverId);
			if (!existing) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'MCP server not found' } },
					404,
				);
			}
			runtime.tenantGuard.assertTenantMatch(
				{ userId: auth.user.id },
				{ resourceType: 'mcp_server', resourceId: existing.id, ownerUserId: existing.userId },
			);

			const updated: McpServerRegistration = McpServerRegistrationSchema.parse({
				...existing,
				...parsed.data,
				updatedAt: new Date().toISOString(),
			});
			runtime.mcpRegistry.registerServer(updated, { validateEndpoint: false });
			const saved = await runtime.store.saveMcpServer(auth.user.id, updated);
			return c.json({ server: saved });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.post('/mcp/servers/:id/discover', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const serverId = c.req.param('id');

		try {
			const servers = await runtime.ensureBuiltInMcpServers(auth.user.id);
			const existing = servers.find((s) => s.id === serverId);
			if (!existing) {
				return c.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'MCP server not found' } },
					404,
				);
			}
			runtime.tenantGuard.assertTenantMatch(
				{ userId: auth.user.id },
				{ resourceType: 'mcp_server', resourceId: existing.id, ownerUserId: existing.userId },
			);

			const capabilities = await runtime.mcpRegistry.discoverCapabilities(serverId, {
				forceRefresh: true,
			});
			const nowIso = new Date().toISOString();
			await runtime.store.saveMcpServer(auth.user.id, {
				...existing,
				capabilities,
				lastHealthCheckAt: nowIso,
				updatedAt: nowIso,
			});

			return c.json({
				serverId,
				capabilities,
				discoveredAt: nowIso,
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// ========================================
	// 12. SETTINGS & AUDIT LOGS
	// ========================================
	helios.get('/settings', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);

		try {
			const settings = await runtime.getEffectiveSettings(auth.user.id);
			// STRICT SECURITY INVARIANT: ONLY boolean credential presence, NEVER raw secret strings!
			const credentials = getProviderCredentialPresence(runtime.heliosEnv);
			return c.json({
				profile: settings.policy.profileName,
				freeOnly: settings.policy.FREE_ONLY,
				costPolicy: settings.policy,
				killSwitch: settings.killSwitch,
				dataGovernance: settings.dataGovernance,
				credentials,
				runtimeBindings: {
					hasD1: Boolean(runtime.heliosEnv.DB),
					hasWorkersAi: Boolean(runtime.heliosEnv.AI),
					hasQuotaCoordinatorDo: Boolean(runtime.heliosEnv.HELIOS_QUOTA_COORDINATOR),
					hasOrchestratorDo: Boolean(runtime.heliosEnv.HELIOS_ORCHESTRATOR),
					hasPiAgentDo: Boolean(runtime.heliosEnv.HELIOS_PI_AGENT),
					hasTaskWorkflow: Boolean(runtime.heliosEnv.HELIOS_TASK_WORKFLOW),
				},
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.put('/settings', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);
		const parsed = await parseJsonBody(c, UpdateSettingsBodySchema);
		if (!parsed.ok) return parsed.response;

		try {
			const current = await runtime.getEffectiveSettings(auth.user.id);
			const envPolicy = runtime.costPolicyEngine.getPolicy();

			if (envPolicy.FREE_ONLY && parsed.data.costPolicy) {
				if (
					parsed.data.costPolicy.FREE_ONLY === false ||
					parsed.data.costPolicy.ALLOW_PAID_MODELS === true ||
					parsed.data.costPolicy.ALLOW_PAID_FALLBACK === true ||
					parsed.data.costPolicy.ALLOW_AUTOMATIC_UPGRADES === true ||
					(parsed.data.costPolicy.MAX_OUT_OF_POCKET_SPEND_USD !== undefined &&
						parsed.data.costPolicy.MAX_OUT_OF_POCKET_SPEND_USD > 0)
				) {
					return c.json(
						{
							success: false,
							error: {
								code: 'FREE_ONLY_IMMUTABLE',
								message:
									'Cannot enable paid models, paid fallback, automatic upgrades, or non-zero spend while server-side FREE_ONLY=true is enforced.',
							},
						},
						403,
					);
				}
			}

			const updatedPolicy = parsed.data.costPolicy
				? runtime.costPolicyEngine.updatePolicy(parsed.data.costPolicy)
				: current.policy;

			const updatedGovernance = DataGovernancePolicySchema.parse({
				...current.dataGovernance,
				...(parsed.data.dataGovernance ?? {}),
				updatedAt: new Date().toISOString(),
			});

			await runtime.store.saveUserSettings(auth.user.id, {
				policy: updatedPolicy,
				killSwitch: runtime.costPolicyEngine.getKillSwitchState(),
				dataGovernance: updatedGovernance,
			});

			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				userId: auth.user.id,
				category: 'data_governance',
				action: 'settings.updated',
				actorType: 'user',
				actorId: auth.user.id,
				resourceType: 'helios_settings',
				resourceId: auth.user.id,
				outcome: 'allowed',
				severity: 'info',
				summary: 'Updated Helios governance and policy settings',
				metadata: {
					allowEeaGemini: updatedGovernance.allowEeaGemini,
					confidentialRepo: updatedGovernance.confidentialRepo,
				},
				createdAt: new Date().toISOString(),
			});

			return c.json({
				costPolicy: updatedPolicy,
				dataGovernance: updatedGovernance,
			});
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	helios.get('/audit', async (c) => {
		const auth = await requireAuthUser(c);
		if (!auth.ok) return auth.response;
		const runtime = resolveRuntime(c);

		try {
			const projectId = c.req.query('projectId') || undefined;
			const categoryRaw = c.req.query('category');
			const severityRaw = c.req.query('severity');
			const limitRaw = c.req.query('limit');
			const category = categoryRaw ? SecurityAuditCategorySchema.safeParse(categoryRaw) : undefined;
			const severity = severityRaw ? AuditSeveritySchema.safeParse(severityRaw) : undefined;
			const limit = limitRaw ? Math.min(200, Math.max(1, Number(limitRaw) || 50)) : 50;

			const records = await runtime.store.listAudits(auth.user.id, {
				projectId,
				category: category?.success ? category.data : undefined,
				severity: severity?.success ? severity.data : undefined,
				limit,
			});

			// Defense-in-depth secret redaction before returning audit trail to clients
			const sanitized = records.map((rec) => ({
				...rec,
				summary: runtime.secretRedactor.redact(rec.summary, {
					targetContext: 'audit',
				}).redactedText,
				metadata: runtime.secretRedactor.redactObject(rec.metadata, {
					targetContext: 'audit',
				}).redactedValue,
			}));

			return c.json({ records: sanitized });
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});

	// Mount Control Plane API under `/api/helios`
	app.route('/api/helios', helios);

	// ========================================
	// 13. OPENAI-COMPATIBLE GATEWAY (`/api/v1/openai/*`)
	// ========================================
	app.use('/api/v1/openai/*', async (c, next) => {
		c.set('authLevel', HELIOS_AUTH_PUBLIC);
		await next();
	});

	const openAiRouter = createOpenAICompatRouter({
		getRouter: (c) => resolveRuntime(c as unknown as Context<AppEnv>).intelligenceRouter,
		authenticate: async (c) => {
			const appCtx = c as unknown as Context<AppEnv>;
			const runtime = resolveRuntime(appCtx);

			// Strategy 1: Short-lived HMAC-signed `HELIOS_SANDBOX_TOKEN` (`Bearer hlst_...`)
			const authHeader = c.req.header('authorization')?.trim();
			if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
				const token = authHeader.slice(7).trim();
				if (token.startsWith('hlst_')) {
					const verified = await runtime.sandboxTokenService.verify(token);
					if (!verified.valid) {
						return {
							ok: false,
							status: 401,
							error: `Invalid HELIOS_SANDBOX_TOKEN: ${verified.reason}`,
						};
					}
					return {
						ok: true,
						userId: verified.payload.userId,
						projectId: verified.payload.projectId,
						taskId: verified.payload.taskId,
					};
				}
			}

			// Strategy 2: Authenticated VibeSDK owner session
			if (options.resolveUser) {
				const user = await options.resolveUser(appCtx);
				if (user) {
					return { ok: true, userId: user.id };
				}
			} else {
				const session = await authMiddleware(c.req.raw, appCtx.env);
				if (session?.user) {
					return { ok: true, userId: session.user.id };
				}
			}

			return {
				ok: false,
				status: 401,
				error: 'Authentication required: provide an owner session or valid HELIOS_SANDBOX_TOKEN.',
			};
		},
	});

	app.route('/api/v1/openai', openAiRouter);

	// ========================================
	// 14. GITHUB WEBHOOK RECEIVER (`/webhooks/github`)
	// ========================================
	app.post('/webhooks/github', async (c, next) => {
		c.set('authLevel', HELIOS_AUTH_PUBLIC);
		await next();
	}, async (c) => {
		const runtime = resolveRuntime(c);
		if (!runtime.webhookProcessor) {
			return c.json(
				{
					accepted: false,
					reasonCode: 'WEBHOOK_NOT_CONFIGURED',
					message: 'GITHUB_WEBHOOK_SECRET is not configured on this Helios deployment.',
				},
				503,
			);
		}

		try {
			const rawBody = await c.req.text();
			const result = await runtime.webhookProcessor.processWebhook({
				rawBody,
				headers: c.req.raw.headers,
			});

			await runtime.writeRedactedAudit({
				id: `audit_${crypto.randomUUID()}`,
				category: 'github_webhook',
				action: `webhook.${result.reasonCode.toLowerCase()}`,
				actorType: 'webhook',
				actorId: result.event?.senderLogin ?? 'github',
				resourceType: 'github_webhook',
				resourceId: result.event?.deliveryId ?? c.req.header('x-github-delivery') ?? 'unknown',
				outcome: result.accepted ? 'allowed' : 'blocked',
				severity: result.reasonCode === 'INVALID_SIGNATURE' ? 'high' : 'info',
				summary: result.message,
				metadata: {
					eventType: result.event?.eventType ?? c.req.header('x-github-event') ?? null,
					repository: result.event?.repositoryFullName ?? null,
					duplicate: result.duplicate,
				},
				createdAt: new Date().toISOString(),
			});

			const httpStatus =
				result.statusCode === 200 ||
				result.statusCode === 400 ||
				result.statusCode === 401
					? result.statusCode
					: 500;

			return c.json(
				{
					accepted: result.accepted,
					duplicate: result.duplicate,
					reasonCode: result.reasonCode,
					message: result.message,
					deliveryId: result.event?.deliveryId,
					eventType: result.event?.eventType,
				},
				httpStatus,
			);
		} catch (error) {
			return mapHeliosError(c, error, runtime);
		}
	});
}
