import {
	DEFAULT_DATA_GOVERNANCE_POLICY,
	DEFAULT_FREE_ONLY_COST_POLICY,
	type AgentDefinition,
	type AgentRoleId,
	type AgentSessionState,
	type AgentTeamDefinition,
	type ApprovalRequest,
	type CostPolicyConfig,
	type DataGovernancePolicy,
	type DeploymentCompatibilityReport,
	type DeploymentEnvironment,
	type DeploymentRecord,
	type DeploymentTarget,
	type ExecutionProviderId,
	type FallbackEvent,
	type GitHubBranchRef,
	type GitHubCommitSummary,
	type GitHubIssueSummary,
	type GitHubPullRequestSummary,
	type GitHubRepositoryRef,
	type GitHubWorkflowRunSummary,
	type HarnessType,
	type InferenceProviderId,
	type KillSwitchState,
	type McpPermissionScope,
	type McpServerRegistration,
	type McpToolCapability,
	type McpTransportType,
	type ModelCapabilityProfile,
	type PreviewSession,
	type PreviewTier,
	type ProjectType,
	type ProviderAllowanceSpec,
	type ProviderHealthSnapshot,
	type RoutingPolicy,
	type SandboxNetworkPolicy,
	type SandboxSession,
	type SdlcStage,
	type SecurityAuditRecord,
	type TaskDependency,
	type TaskNode,
	type UsageSnapshot,
	type VerificationEvidence,
	type WorkspacePermissionLevel,
	type WorkspaceSpec,
} from 'shared/helios';
import { getClerkBearerToken } from '@/lib/clerk-token';

export class HeliosApiError extends Error {
	public readonly status: number;
	public readonly code?: string;
	public readonly endpoint: string;

	constructor(
		status: number,
		message: string,
		endpoint: string,
		code?: string,
	) {
		super(message);
		this.name = 'HeliosApiError';
		this.status = status;
		this.endpoint = endpoint;
		this.code = code;
	}
}

interface EnvelopeResponse<T> {
	success?: boolean;
	data?: T;
	error?: { message?: string; code?: string; type?: string } | string;
	message?: string;
	code?: string;
}

interface CsrfTokenCache {
	token: string;
	expiresAt: number;
}

let cachedCsrfToken: CsrfTokenCache | null = null;
let inflightCsrfFetch: Promise<string | null> | null = null;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMutatingMethod(method: string): boolean {
	return (
		method === 'POST' ||
		method === 'PUT' ||
		method === 'PATCH' ||
		method === 'DELETE'
	);
}

async function fetchCsrfTokenUncached(): Promise<string | null> {
	try {
		const response = await fetch('/api/auth/csrf-token', {
			method: 'GET',
			credentials: 'include',
			headers: { Accept: 'application/json' },
		});
		if (!response.ok) return null;
		const parsed = (await response.json()) as EnvelopeResponse<{
			token?: string;
			expiresIn?: number;
		}>;
		const token =
			parsed?.data?.token ??
			(isObjectRecord(parsed) && typeof parsed.token === 'string'
				? parsed.token
				: undefined);
		if (!token) return null;
		const expiresInSeconds = parsed?.data?.expiresIn ?? 7200;
		cachedCsrfToken = {
			token,
			expiresAt: Date.now() + expiresInSeconds * 1000,
		};
		return token;
	} catch {
		return null;
	}
}

async function ensureCsrfToken(): Promise<string | null> {
	if (cachedCsrfToken && Date.now() < cachedCsrfToken.expiresAt - 5_000) {
		return cachedCsrfToken.token;
	}
	if (!inflightCsrfFetch) {
		inflightCsrfFetch = fetchCsrfTokenUncached().finally(() => {
			inflightCsrfFetch = null;
		});
	}
	return inflightCsrfFetch;
}

function isCsrfViolationPayload(parsed: unknown): boolean {
	if (!isObjectRecord(parsed)) return false;
	const err = parsed.error;
	if (isObjectRecord(err)) {
		if (err.type === 'CSRF_VIOLATION' || err.code === 'CSRF_VIOLATION') {
			return true;
		}
		if (
			typeof err.message === 'string' &&
			err.message.toLowerCase().includes('csrf')
		) {
			return true;
		}
	}
	if (typeof err === 'string' && err.toLowerCase().includes('csrf')) {
		return true;
	}
	if (
		typeof parsed.code === 'string' &&
		parsed.code === 'CSRF_VIOLATION'
	) {
		return true;
	}
	return false;
}

async function heliosRequest<T>(
	endpoint: string,
	options?: {
		method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
		body?: unknown;
	},
	isCsrfRetry = false,
): Promise<T> {
	const method = options?.method ?? 'GET';
	const headers: Record<string, string> = {
		Accept: 'application/json',
	};
	const clerkToken = await getClerkBearerToken();
	if (clerkToken) {
		headers['Authorization'] = `Bearer ${clerkToken}`;
	}
	if (options?.body !== undefined) {
		headers['Content-Type'] = 'application/json';
	}
	if (isMutatingMethod(method) && !clerkToken) {
		const token = await ensureCsrfToken();
		if (token) {
			headers['X-CSRF-Token'] = token;
		}
	}

	const response = await fetch(endpoint, {
		method,
		credentials: 'include',
		headers,
		body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
	});

	const rawText = await response.text();
	let parsed: unknown = null;
	if (rawText.length > 0) {
		try {
			parsed = JSON.parse(rawText) as unknown;
		} catch {
			if (!response.ok) {
				throw new HeliosApiError(
					response.status,
					rawText.slice(0, 240) || response.statusText,
					endpoint,
				);
			}
			throw new HeliosApiError(
				response.status,
				'Invalid JSON response from Helios API',
				endpoint,
			);
		}
	}

	if (
		response.status === 403 &&
		isMutatingMethod(method) &&
		!isCsrfRetry &&
		isCsrfViolationPayload(parsed)
	) {
		cachedCsrfToken = null;
		return heliosRequest<T>(endpoint, options, true);
	}

	if (!response.ok) {
		let message = response.statusText || `HTTP ${response.status}`;
		let code: string | undefined;
		if (isObjectRecord(parsed)) {
			const env = parsed as EnvelopeResponse<T>;
			if (typeof env.error === 'string') {
				message = env.error;
			} else if (isObjectRecord(env.error)) {
				if (typeof env.error.message === 'string') {
					message = env.error.message;
				}
				if (typeof env.error.code === 'string') {
					code = env.error.code;
				} else if (typeof env.error.type === 'string') {
					code = env.error.type;
				}
			} else if (typeof env.message === 'string') {
				message = env.message;
			}
			if (!code && typeof env.code === 'string') {
				code = env.code;
			}
		}
		throw new HeliosApiError(response.status, message, endpoint, code);
	}

	if (isObjectRecord(parsed) && 'data' in parsed && 'success' in parsed) {
		const env = parsed as EnvelopeResponse<T>;
		if (env.success === false) {
			const errMsg =
				typeof env.error === 'string'
					? env.error
					: isObjectRecord(env.error) && typeof env.error.message === 'string'
						? env.error.message
						: 'Helios API request failed';
			throw new HeliosApiError(response.status, errMsg, endpoint);
		}
		if (env.data !== undefined) {
			return env.data;
		}
	}

	return parsed as T;
}

// ============================================================================
// RESPONSE & REQUEST CONTRACTS
// ============================================================================

export interface HeliosProject {
	id: string;
	userId: string;
	name: string;
	description: string;
	projectType: ProjectType;
	status: 'active' | 'paused' | 'archived' | 'completed';
	repoFullName?: string;
	defaultBranch: string;
	vibeAppId?: string;
	currentStage: SdlcStage;
	activeTaskCount?: number;
	completedTaskCount?: number;
	createdAt: string;
	updatedAt: string;
}

export interface CreateHeliosProjectInput {
	name: string;
	description: string;
	projectType: ProjectType;
	repoFullName?: string;
	defaultBranch?: string;
	requirementPrompt?: string;
}

export interface CreateHeliosTaskInput {
	title: string;
	description: string;
	sdlcStage?: SdlcStage;
	priority?: number;
	assignedRoleId?: AgentRoleId;
	harness?: HarnessType;
	dependsOnTaskIds?: string[];
}

export type TaskActionType = 'approve' | 'reject' | 'cancel' | 'resume';

export interface HeliosOverviewResponse {
	costPolicy: CostPolicyConfig;
	killSwitch: KillSwitchState;
	counts: {
		projects: number;
		activeTasks: number;
		runningAgents: number;
		pendingApprovals: number;
		completedTasks: number;
		failedTasks: number;
	};
	activeProjects: HeliosProject[];
	recentTasks: TaskNode[];
	runningSessions: AgentSessionState[];
	pendingApprovals: ApprovalRequest[];
	usageSummary: {
		liveProviderSnapshots: number;
		localEstimateSnapshots: number;
		estimatedOutOfPocketUsd: number;
	};
	updatedAt: string;
}

export interface HeliosProjectDetailResponse {
	project: HeliosProject;
	tasks: TaskNode[];
	dependencies: TaskDependency[];
	approvals: ApprovalRequest[];
	sessions: AgentSessionState[];
}

export interface HeliosTasksResponse {
	tasks: TaskNode[];
	dependencies: TaskDependency[];
	approvals?: ApprovalRequest[];
}

export interface CreateHeliosAgentInput {
	roleId?: AgentRoleId;
	name: string;
	description: string;
	systemInstructions: string;
	harnessPreference: HarnessType;
	fallbackHarnesses?: HarnessType[];
	allowedTools: string[];
	mcpServerAllowlist?: string[];
	workspacePermissions: WorkspacePermissionLevel;
	maxExecutionSteps: number;
	tokenBudget: number;
	retryBudget: number;
	modelRequirements: AgentDefinition['modelRequirements'];
	approvalRequirements: AgentDefinition['approvalRequirements'];
}

export type UpdateHeliosAgentInput = Partial<CreateHeliosAgentInput> & {
	enabled?: boolean;
};

export interface HeliosAgentsResponse {
	agents: AgentDefinition[];
	builtInCount: number;
	customCount: number;
}

export interface CreateHeliosTeamInput {
	name: string;
	description: string;
	coordinationMode: AgentTeamDefinition['coordinationMode'];
	maxConcurrentAgents: number;
	defaultHarness: HarnessType;
	members: AgentTeamDefinition['members'];
}

export interface HeliosTeamsResponse {
	teams: AgentTeamDefinition[];
	templates: AgentTeamDefinition[];
}

export interface IntelligenceProviderStatusItem {
	providerId: InferenceProviderId;
	displayName: string;
	configured: boolean;
	enabled: boolean;
	eligibleForFreeOnly: boolean;
	classification: ProviderAllowanceSpec['classification'];
	health: ProviderHealthSnapshot;
	quotaUsagePercent: number;
	successRatePercent: number;
	avgLatencyMs: number;
	p95LatencyMs?: number;
	activeModelCount: number;
	notes?: string;
}

export interface HeliosIntelligenceStatusResponse {
	routingPolicy: RoutingPolicy;
	providers: IntelligenceProviderStatusItem[];
	models: ModelCapabilityProfile[];
	fallbackHistory: FallbackEvent[];
	updatedAt: string;
}

export interface HeliosFreeTierStatusResponse {
	policy: CostPolicyConfig;
	killSwitch: KillSwitchState;
	allowances: ProviderAllowanceSpec[];
	liveProviderSnapshots: UsageSnapshot[];
	localEstimateSnapshots: UsageSnapshot[];
	updatedAt: string;
}

export interface ToggleKillSwitchInput {
	scope: 'global' | 'provider';
	providerId?: string;
	active: boolean;
	reason?: string;
}

export interface ComputeProviderStatusItem {
	providerId: ExecutionProviderId;
	displayName: string;
	classification: ProviderAllowanceSpec['classification'];
	eligibleForFreeOnly: boolean;
	configured: boolean;
	enabled: boolean;
	zeroSpendVerified?: boolean;
	spendLimitUsd?: number;
	monthlyAllowanceLabel: string;
	remainingAllowanceLabel: string;
	activeWorkspaces: number;
	maxConcurrentWorkspaces: number;
	status: 'available' | 'disabled_free_only' | 'not_configured' | 'degraded';
	notes: string;
}

export interface HeliosComputeStatusResponse {
	providers: ComputeProviderStatusItem[];
	workspaces: WorkspaceSpec[];
	sessions: SandboxSession[];
	reservations: Array<{
		id: string;
		workspaceId: string;
		providerId: ExecutionProviderId;
		cpuReserved: number;
		memoryReservedMiB: number;
		status: 'active' | 'queued' | 'released';
		createdAt: string;
	}>;
	updatedAt: string;
}

export interface CreateComputeWorkspaceInput {
	projectId: string;
	projectType: ProjectType;
	providerId: ExecutionProviderId;
	branchName?: string;
	cpuLimit?: number;
	memoryLimitMiB?: number;
	timeoutSeconds?: number;
	networkPolicy?: SandboxNetworkPolicy;
}

export interface QualityBuildRun {
	id: string;
	projectId: string;
	taskId?: string;
	command: string;
	status: 'passed' | 'failed' | 'running' | 'not_run';
	exitCode?: number;
	durationMs?: number;
	summary: string;
	ranAt: string;
}

export interface QualityTestRun {
	id: string;
	projectId: string;
	taskId?: string;
	suiteName: string;
	status: 'passed' | 'failed' | 'skipped' | 'not_run';
	totalCount: number;
	passedCount: number;
	failedCount: number;
	durationMs?: number;
	ranAt: string;
}

export interface QualitySecurityFinding {
	id: string;
	projectId: string;
	taskId?: string;
	severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
	category: string;
	title: string;
	filePath?: string;
	status: 'open' | 'resolved' | 'accepted_risk';
	summary: string;
	detectedAt: string;
}

export interface QualityCodeReview {
	id: string;
	projectId: string;
	taskId: string;
	authorRoleId: AgentRoleId;
	reviewerRoleId: AgentRoleId;
	independentReviewerVerified: boolean;
	verdict: 'approved' | 'changes_requested' | 'blocked';
	summary: string;
	findingsCount: number;
	reviewedAt: string;
}

export interface AcceptanceCriterionItem {
	id: string;
	projectId: string;
	label: string;
	evidenceCheckType: keyof Pick<
		VerificationEvidence,
		'build' | 'typecheck' | 'lint' | 'test' | 'review' | 'security'
	>;
	status: 'passed' | 'failed' | 'pending';
	evidenceSummary: string;
}

export interface HeliosQualitySummaryResponse {
	builds: QualityBuildRun[];
	tests: QualityTestRun[];
	securityFindings: QualitySecurityFinding[];
	codeReviews: QualityCodeReview[];
	acceptanceCriteria: AcceptanceCriterionItem[];
	passRatePercent: number | null;
	updatedAt: string;
}

export interface HeliosGitHubStatusResponse {
	connected: boolean;
	authMode: 'github_app' | 'pat' | 'unconfigured';
	protectedBranchGuardEnabled: boolean;
	taskBranchPrefix: string;
	repositories: GitHubRepositoryRef[];
	branches: GitHubBranchRef[];
	commits: GitHubCommitSummary[];
	pullRequests: GitHubPullRequestSummary[];
	issues: GitHubIssueSummary[];
	workflowRuns: GitHubWorkflowRunSummary[];
	updatedAt: string;
}

export interface CreateGitHubPrInput {
	repoFullName: string;
	title: string;
	body: string;
	headBranch: string;
	baseBranch: string;
	draft?: boolean;
}

export interface HeliosDeploymentsResponse {
	deployments: DeploymentRecord[];
	updatedAt: string;
}

export interface AnalyzeCompatibilityInput {
	projectType: ProjectType;
	requestedTarget?: DeploymentTarget;
	hasDynamicServerRuntime?: boolean;
	hasNativeDependencies?: boolean;
	framework?: string;
}

export interface CreateDeploymentInput {
	projectId: string;
	projectType: ProjectType;
	target: DeploymentTarget;
	environment: DeploymentEnvironment;
	branchName?: string;
}

export interface HeliosPreviewsResponse {
	previews: PreviewSession[];
	updatedAt: string;
}

export interface CreatePreviewInput {
	projectId: string;
	tier: PreviewTier;
	workspaceId?: string;
	port?: number;
}

export interface HeliosMcpServersResponse {
	servers: McpServerRegistration[];
	updatedAt: string;
}

export interface RegisterMcpServerInput {
	name: string;
	description: string;
	transport: McpTransportType;
	endpointUrl?: string;
	command?: string;
	permissions: McpPermissionScope[];
	agentRoleAllowlist: AgentRoleId[];
	requiresApproval: boolean;
}

export interface UpdateMcpAllowlistInput {
	agentRoleAllowlist: AgentRoleId[];
	allowedTools?: string[];
	deniedTools?: string[];
	requiresApproval?: boolean;
}

export interface CredentialPresenceItem {
	key: string;
	label: string;
	provider: string;
	configured: boolean;
	scope: 'inference' | 'execution' | 'github' | 'platform';
	requiredForFreeTier: boolean;
}

export interface HeliosSettingsResponse {
	authenticated: boolean;
	userId?: string;
	userEmail?: string;
	costPolicy: CostPolicyConfig;
	dataGovernance: DataGovernancePolicy;
	credentials: CredentialPresenceItem[];
	resourceLimits: {
		maxConcurrentTasks: number;
		maxConcurrentSandboxes: number;
		defaultTaskTokenBudget: number;
		defaultSandboxTimeoutSeconds: number;
	};
	updatedAt: string;
}

export interface UpdateHeliosSettingsInput {
	dataGovernance?: Partial<DataGovernancePolicy>;
	allowEeaGeminiFree?: boolean;
	allowPrototypingProviders?: boolean;
	modalWorkspaceBudgetUsd?: number;
	resourceLimits?: Partial<HeliosSettingsResponse['resourceLimits']>;
}

export interface HeliosAuditResponse {
	records: SecurityAuditRecord[];
	total: number;
	updatedAt: string;
}

// ============================================================================
// BACKEND PAYLOAD NORMALIZERS (worker/helios/api/routes.ts <-> UI Contracts)
// ============================================================================

const PROVIDER_DISPLAY_NAMES: Record<InferenceProviderId, string> = {
	groq: 'Groq',
	workers_ai: 'Cloudflare Workers AI',
	openrouter: 'OpenRouter (:free)',
	gemini: 'Google Gemini Free',
	nvidia_nim: 'NVIDIA NIM (Prototyping)',
	ollama: 'Local Ollama',
	openai_compatible: 'Custom OpenAI-Compatible',
};

const COMPUTE_PROVIDER_META: Record<
	ExecutionProviderId,
	{
		displayName: string;
		classification: ProviderAllowanceSpec['classification'];
		monthlyAllowanceLabel: string;
		maxConcurrent: number;
		defaultNotes: string;
	}
> = {
	modal: {
		displayName: 'Modal Starter (HTTPS Sandbox)',
		classification: 'permanent_recurring',
		monthlyAllowanceLabel: '$30/mo recurring credit ($28 internal cap)',
		maxConcurrent: 4,
		defaultNotes: 'Requires $0 workspace spend limit verification.',
	},
	e2b: {
		displayName: 'E2B Cloud Sandbox',
		classification: 'promotional_credit',
		monthlyAllowanceLabel: '$100 one-time trial credit',
		maxConcurrent: 0,
		defaultNotes: 'Promotional one-time trial disabled by default in FREE_ONLY.',
	},
	local_wsl: {
		displayName: 'Local WSL2 Runner (Optional)',
		classification: 'permanent_recurring',
		monthlyAllowanceLabel: 'Unlimited local CPU/RAM',
		maxConcurrent: 2,
		defaultNotes: 'Optional local WSL2 companion runner for polyglot builds.',
	},
	github_actions: {
		displayName: 'GitHub Actions CI',
		classification: 'permanent_recurring',
		monthlyAllowanceLabel: '2,000 min/mo private · Unlimited public',
		maxConcurrent: 5,
		defaultNotes: 'Ubuntu 1x billing multiplier enforced for CI verification.',
	},
	browser_preview: {
		displayName: 'Browser Sandbox Preview',
		classification: 'permanent_recurring',
		monthlyAllowanceLabel: 'Client-side sandbox="allow-scripts"',
		maxConcurrent: 4,
		defaultNotes: 'Zero server compute cost.',
	},
};

const CREDENTIAL_LABELS: Record<
	string,
	{
		label: string;
		provider: string;
		scope: CredentialPresenceItem['scope'];
		requiredForFreeTier: boolean;
	}
> = {
	groq: {
		label: 'Groq Free Tier API Key',
		provider: 'Groq',
		scope: 'inference',
		requiredForFreeTier: false,
	},
	GROQ_API_KEY: {
		label: 'Groq Free Tier API Key',
		provider: 'Groq',
		scope: 'inference',
		requiredForFreeTier: false,
	},
	openrouter: {
		label: 'OpenRouter Free Key',
		provider: 'OpenRouter',
		scope: 'inference',
		requiredForFreeTier: false,
	},
	OPENROUTER_API_KEY: {
		label: 'OpenRouter Free Key',
		provider: 'OpenRouter',
		scope: 'inference',
		requiredForFreeTier: false,
	},
	gemini: {
		label: 'Google Gemini API Key',
		provider: 'Google Gemini',
		scope: 'inference',
		requiredForFreeTier: false,
	},
	GEMINI_API_KEY: {
		label: 'Google Gemini API Key',
		provider: 'Google Gemini',
		scope: 'inference',
		requiredForFreeTier: false,
	},
	nvidiaNim: {
		label: 'NVIDIA NIM API Key',
		provider: 'NVIDIA NIM',
		scope: 'inference',
		requiredForFreeTier: false,
	},
	NVIDIA_NIM_API_KEY: {
		label: 'NVIDIA NIM API Key',
		provider: 'NVIDIA NIM',
		scope: 'inference',
		requiredForFreeTier: false,
	},
	workersAi: {
		label: 'Cloudflare Workers AI Binding',
		provider: 'Cloudflare',
		scope: 'platform',
		requiredForFreeTier: true,
	},
	modal: {
		label: 'Modal Starter Sandbox Endpoint',
		provider: 'Modal',
		scope: 'execution',
		requiredForFreeTier: false,
	},
	MODAL_SANDBOX_URL: {
		label: 'Modal Starter Sandbox Endpoint',
		provider: 'Modal',
		scope: 'execution',
		requiredForFreeTier: false,
	},
	github: {
		label: 'GitHub App / PAT Credential',
		provider: 'GitHub',
		scope: 'github',
		requiredForFreeTier: false,
	},
	GITHUB_TOKEN: {
		label: 'GitHub App / PAT Credential',
		provider: 'GitHub',
		scope: 'github',
		requiredForFreeTier: false,
	},
	cloudflare: {
		label: 'Cloudflare API Token',
		provider: 'Cloudflare',
		scope: 'platform',
		requiredForFreeTier: true,
	},
};

const DEFAULT_RESOURCE_LIMITS: HeliosSettingsResponse['resourceLimits'] = {
	maxConcurrentTasks: 4,
	maxConcurrentSandboxes: 2,
	defaultTaskTokenBudget: 120000,
	defaultSandboxTimeoutSeconds: 900,
};

interface RawOverviewPayload {
	profile?: string;
	freeOnly?: boolean;
	costPolicy?: CostPolicyConfig;
	killSwitch?: KillSwitchState;
	counts?: {
		projects?: number;
		activeTasks?: number;
		runningAgents?: number;
		pendingApprovals?: number;
		completedTasks?: number;
		failedTasks?: number;
		agents?: number;
		teams?: number;
		deployments?: number;
	};
	activeProjects?: HeliosProject[];
	recentTasks?: TaskNode[];
	runningSessions?: AgentSessionState[];
	pendingApprovals?: ApprovalRequest[];
	usageSummary?: {
		liveProviderSnapshots?: number;
		localEstimateSnapshots?: number;
		estimatedOutOfPocketUsd?: number;
	};
	updatedAt?: string;
}

function normalizeOverview(raw: RawOverviewPayload): HeliosOverviewResponse {
	const now = new Date().toISOString();
	const recentTasks = raw.recentTasks ?? [];
	const pendingApprovals = raw.pendingApprovals ?? [];
	const runningSessions = raw.runningSessions ?? [];
	const completedCount =
		raw.counts?.completedTasks ??
		recentTasks.filter((t) => t.state === 'COMPLETED').length;
	const failedCount =
		raw.counts?.failedTasks ??
		recentTasks.filter((t) => t.state === 'FAILED').length;
	const runningAgentsCount =
		raw.counts?.runningAgents ??
		(runningSessions.length > 0
			? runningSessions.length
			: recentTasks.filter((t) => t.state === 'RUNNING').length);

	return {
		costPolicy: raw.costPolicy ?? {
			...DEFAULT_FREE_ONLY_COST_POLICY,
			FREE_ONLY: raw.freeOnly ?? true,
		},
		killSwitch: raw.killSwitch ?? {
			globalHalted: false,
			providers: {},
			updatedAt: now,
		},
		counts: {
			projects: raw.counts?.projects ?? raw.activeProjects?.length ?? 0,
			activeTasks: raw.counts?.activeTasks ?? 0,
			runningAgents: runningAgentsCount,
			pendingApprovals:
				raw.counts?.pendingApprovals ?? pendingApprovals.length,
			completedTasks: completedCount,
			failedTasks: failedCount,
		},
		activeProjects: raw.activeProjects ?? [],
		recentTasks,
		runningSessions,
		pendingApprovals,
		usageSummary: {
			liveProviderSnapshots: raw.usageSummary?.liveProviderSnapshots ?? 0,
			localEstimateSnapshots: raw.usageSummary?.localEstimateSnapshots ?? 0,
			estimatedOutOfPocketUsd: raw.usageSummary?.estimatedOutOfPocketUsd ?? 0,
		},
		updatedAt: raw.updatedAt ?? now,
	};
}

interface RawIntelligenceProvider {
	providerId: InferenceProviderId;
	displayName?: string;
	configured?: boolean;
	enabled?: boolean;
	killSwitchDisabled?: boolean;
	eligibleForFreeOnly?: boolean;
	classification?: ProviderAllowanceSpec['classification'];
	quota?: {
		remainingRatio?: number;
		usedRatio?: number;
		requestsUsed?: number;
		requestsLimit?: number;
	};
	health?: ProviderHealthSnapshot;
	quotaUsagePercent?: number;
	successRatePercent?: number;
	avgLatencyMs?: number;
	p95LatencyMs?: number;
	activeModelCount?: number;
	notes?: string;
}

interface RawIntelligenceStatusPayload {
	routingPolicy: RoutingPolicy;
	providers?: RawIntelligenceProvider[];
	models?: ModelCapabilityProfile[];
	health?: Record<string, ProviderHealthSnapshot>;
	fallbackHistory?: FallbackEvent[];
	updatedAt?: string;
}

function normalizeIntelligenceStatus(
	raw: RawIntelligenceStatusPayload,
): HeliosIntelligenceStatusResponse {
	const now = new Date().toISOString();
	const models = raw.models ?? [];
	const providers: IntelligenceProviderStatusItem[] = (raw.providers ?? []).map(
		(p) => {
			const providerModels = models.filter((m) => m.providerId === p.providerId);
			const health: ProviderHealthSnapshot = p.health ??
				raw.health?.[p.providerId] ?? {
					providerId: p.providerId,
					circuitState: p.killSwitchDisabled ? 'open' : 'closed',
					healthy: !p.killSwitchDisabled,
					consecutiveFailures: 0,
					quotaExhausted: false,
					checkedAt: now,
				};
			const derivedQuotaPct =
				p.quotaUsagePercent ??
				(typeof p.quota?.usedRatio === 'number'
					? Math.round(p.quota.usedRatio * 100)
					: typeof p.quota?.remainingRatio === 'number'
						? Math.round((1 - p.quota.remainingRatio) * 100)
						: p.quota?.requestsLimit && p.quota.requestsLimit > 0
							? Math.round(
									((p.quota.requestsUsed ?? 0) / p.quota.requestsLimit) * 100,
								)
							: 0);
			const derivedSuccessRate =
				p.successRatePercent ??
				(health.consecutiveFailures === 0 ? 100 : Math.max(0, 100 - health.consecutiveFailures * 15));

			return {
				providerId: p.providerId,
				displayName:
					p.displayName ?? PROVIDER_DISPLAY_NAMES[p.providerId] ?? p.providerId,
				configured: Boolean(p.configured),
				enabled: p.enabled ?? !p.killSwitchDisabled,
				eligibleForFreeOnly:
					p.eligibleForFreeOnly ??
					providerModels.some((m) => m.freeEligible),
				classification:
					p.classification ??
					providerModels[0]?.classification ??
					'permanent_recurring',
				health,
				quotaUsagePercent: Math.max(0, Math.min(100, derivedQuotaPct)),
				successRatePercent: derivedSuccessRate,
				avgLatencyMs: p.avgLatencyMs ?? health.avgLatencyMs ?? 0,
				p95LatencyMs: p.p95LatencyMs,
				activeModelCount:
					p.activeModelCount ?? providerModels.filter((m) => m.enabled).length,
				notes: p.notes,
			};
		},
	);

	return {
		routingPolicy: raw.routingPolicy,
		providers,
		models,
		fallbackHistory: raw.fallbackHistory ?? [],
		updatedAt: raw.updatedAt ?? now,
	};
}

interface RawFreeTierStatusPayload {
	policy: CostPolicyConfig;
	killSwitch: KillSwitchState;
	allowances?: ProviderAllowanceSpec[];
	providers?: ProviderAllowanceSpec[];
	liveProviderSnapshots?: UsageSnapshot[];
	localEstimateSnapshots?: UsageSnapshot[];
	usage?: {
		liveProviderReported?: UsageSnapshot[];
		localEstimates?: UsageSnapshot[];
	};
	updatedAt?: string;
}

function normalizeFreeTierStatus(
	raw: RawFreeTierStatusPayload,
): HeliosFreeTierStatusResponse {
	return {
		policy: raw.policy ?? DEFAULT_FREE_ONLY_COST_POLICY,
		killSwitch: raw.killSwitch ?? {
			globalHalted: false,
			providers: {},
			updatedAt: new Date().toISOString(),
		},
		allowances: raw.allowances ?? raw.providers ?? [],
		liveProviderSnapshots:
			raw.liveProviderSnapshots ?? raw.usage?.liveProviderReported ?? [],
		localEstimateSnapshots:
			raw.localEstimateSnapshots ?? raw.usage?.localEstimates ?? [],
		updatedAt: raw.updatedAt ?? new Date().toISOString(),
	};
}

interface RawComputeProvider {
	providerId: ExecutionProviderId;
	displayName?: string;
	classification?: ProviderAllowanceSpec['classification'];
	eligibleForFreeOnly?: boolean;
	eligible?: boolean;
	configured?: boolean;
	enabled?: boolean;
	zeroSpendVerified?: boolean;
	spendLimitUsd?: number;
	monthlyAllowanceLabel?: string;
	remainingAllowanceLabel?: string;
	activeWorkspaces?: number;
	maxConcurrentWorkspaces?: number;
	status?: ComputeProviderStatusItem['status'];
	notes?: string;
	reason?: string;
}

interface RawComputeReservation {
	id?: string;
	workspaceId: string;
	projectId?: string;
	providerId: ExecutionProviderId;
	cpuReserved?: number;
	cpuLimit?: number;
	memoryReservedMiB?: number;
	memoryLimitMiB?: number;
	status?: 'active' | 'queued' | 'released';
	createdAt?: string;
}

interface RawComputeStatusPayload {
	providers?: RawComputeProvider[];
	workspaces?: WorkspaceSpec[];
	sessions?: SandboxSession[];
	reservations?: RawComputeReservation[];
	updatedAt?: string;
}

function normalizeComputeStatus(
	raw: RawComputeStatusPayload,
): HeliosComputeStatusResponse {
	const now = new Date().toISOString();
	const workspaces = raw.workspaces ?? [];
	const providers: ComputeProviderStatusItem[] = (raw.providers ?? []).map(
		(p) => {
			const meta = COMPUTE_PROVIDER_META[p.providerId];
			const eligible = p.eligibleForFreeOnly ?? p.eligible ?? p.providerId !== 'e2b';
			const activeCount =
				p.activeWorkspaces ??
				workspaces.filter((w) => w.providerId === p.providerId).length;
			const status: ComputeProviderStatusItem['status'] =
				p.status ??
				(!eligible
					? 'disabled_free_only'
					: p.configured === false
						? 'not_configured'
						: 'available');

			return {
				providerId: p.providerId,
				displayName: p.displayName ?? meta?.displayName ?? p.providerId,
				classification:
					p.classification ?? meta?.classification ?? 'permanent_recurring',
				eligibleForFreeOnly: eligible,
				configured: p.configured ?? status === 'available',
				enabled: p.enabled ?? status === 'available',
				zeroSpendVerified:
					p.zeroSpendVerified ?? (p.providerId === 'modal' && eligible),
				spendLimitUsd: p.spendLimitUsd ?? (p.providerId === 'modal' ? 0 : undefined),
				monthlyAllowanceLabel:
					p.monthlyAllowanceLabel ?? meta?.monthlyAllowanceLabel ?? 'Free tier',
				remainingAllowanceLabel:
					p.remainingAllowanceLabel ??
					(!eligible ? 'Disabled in FREE_ONLY' : 'Within free allowance'),
				activeWorkspaces: activeCount,
				maxConcurrentWorkspaces:
					p.maxConcurrentWorkspaces ?? meta?.maxConcurrent ?? 2,
				status,
				notes: p.notes ?? p.reason ?? meta?.defaultNotes ?? '',
			};
		},
	);

	const reservations: HeliosComputeStatusResponse['reservations'] = (
		raw.reservations ?? []
	).map((r, idx) => ({
		id: r.id ?? `res-${r.workspaceId}-${idx}`,
		workspaceId: r.workspaceId,
		providerId: r.providerId,
		cpuReserved: r.cpuReserved ?? r.cpuLimit ?? 1,
		memoryReservedMiB: r.memoryReservedMiB ?? r.memoryLimitMiB ?? 1024,
		status: r.status ?? 'active',
		createdAt: r.createdAt ?? now,
	}));

	return {
		providers,
		workspaces,
		sessions: raw.sessions ?? [],
		reservations,
		updatedAt: raw.updatedAt ?? now,
	};
}

interface RawQualitySummaryPayload {
	builds?: QualityBuildRun[];
	tests?: QualityTestRun[];
	securityFindings?: QualitySecurityFinding[];
	findings?: QualitySecurityFinding[];
	codeReviews?: QualityCodeReview[];
	reviews?: QualityCodeReview[];
	acceptanceCriteria?: AcceptanceCriterionItem[];
	passRatePercent?: number | null;
	updatedAt?: string;
}

function normalizeQualitySummary(
	raw: RawQualitySummaryPayload,
): HeliosQualitySummaryResponse {
	const tests = raw.tests ?? [];
	const totalCases = tests.reduce((acc, t) => acc + t.totalCount, 0);
	const passedCases = tests.reduce((acc, t) => acc + t.passedCount, 0);
	const computedPassRate =
		raw.passRatePercent !== undefined
			? raw.passRatePercent
			: totalCases > 0
				? Math.round((passedCases / totalCases) * 100)
				: null;

	return {
		builds: raw.builds ?? [],
		tests,
		securityFindings: raw.securityFindings ?? raw.findings ?? [],
		codeReviews: raw.codeReviews ?? raw.reviews ?? [],
		acceptanceCriteria: raw.acceptanceCriteria ?? [],
		passRatePercent: computedPassRate,
		updatedAt: raw.updatedAt ?? new Date().toISOString(),
	};
}

interface RawGitHubStatusPayload {
	connected?: boolean;
	configured?: boolean;
	authMode?: 'github_app' | 'pat' | 'unconfigured';
	protectedBranchGuardEnabled?: boolean;
	protectedBranches?: string[];
	taskBranchPrefix?: string;
	repositories?: GitHubRepositoryRef[];
	branches?: GitHubBranchRef[];
	commits?: GitHubCommitSummary[];
	pullRequests?: GitHubPullRequestSummary[];
	issues?: GitHubIssueSummary[];
	workflowRuns?: GitHubWorkflowRunSummary[];
	updatedAt?: string;
}

function normalizeGitHubStatus(
	raw: RawGitHubStatusPayload,
): HeliosGitHubStatusResponse {
	return {
		connected: Boolean(raw.connected ?? raw.configured),
		authMode: raw.authMode ?? 'unconfigured',
		protectedBranchGuardEnabled:
			raw.protectedBranchGuardEnabled ??
			(Array.isArray(raw.protectedBranches)
				? raw.protectedBranches.length > 0
				: true),
		taskBranchPrefix: raw.taskBranchPrefix ?? 'helios/',
		repositories: raw.repositories ?? [],
		branches: raw.branches ?? [],
		commits: raw.commits ?? [],
		pullRequests: raw.pullRequests ?? [],
		issues: raw.issues ?? [],
		workflowRuns: raw.workflowRuns ?? [],
		updatedAt: raw.updatedAt ?? new Date().toISOString(),
	};
}

interface RawSettingsPayload {
	authenticated?: boolean;
	userId?: string;
	userEmail?: string;
	costPolicy?: CostPolicyConfig;
	dataGovernance?: DataGovernancePolicy;
	credentials?: CredentialPresenceItem[] | Record<string, boolean>;
	resourceLimits?: Partial<HeliosSettingsResponse['resourceLimits']>;
	updatedAt?: string;
}

function normalizeSettings(raw: RawSettingsPayload): HeliosSettingsResponse {
	let credentials: CredentialPresenceItem[] = [];
	if (Array.isArray(raw.credentials)) {
		credentials = raw.credentials;
	} else if (isObjectRecord(raw.credentials)) {
		credentials = Object.entries(raw.credentials).map(([key, present]) => {
			const meta = CREDENTIAL_LABELS[key];
			return {
				key,
				label: meta?.label ?? key,
				provider: meta?.provider ?? key,
				configured: Boolean(present),
				scope: meta?.scope ?? 'inference',
				requiredForFreeTier: meta?.requiredForFreeTier ?? false,
			};
		});
	}

	return {
		authenticated: raw.authenticated ?? true,
		userId: raw.userId,
		userEmail: raw.userEmail,
		costPolicy: raw.costPolicy ?? DEFAULT_FREE_ONLY_COST_POLICY,
		dataGovernance: raw.dataGovernance ?? DEFAULT_DATA_GOVERNANCE_POLICY,
		credentials,
		resourceLimits: {
			...DEFAULT_RESOURCE_LIMITS,
			...(raw.resourceLimits ?? {}),
		},
		updatedAt: raw.updatedAt ?? new Date().toISOString(),
	};
}

// ============================================================================
// TYPED HELIOS API CLIENT
// ============================================================================

export const heliosApi = {
	// Overview
	async getOverview(): Promise<HeliosOverviewResponse> {
		const raw = await heliosRequest<RawOverviewPayload>('/api/helios/overview');
		return normalizeOverview(raw);
	},

	// Projects
	async listProjects(): Promise<{ projects: HeliosProject[] }> {
		const raw = await heliosRequest<{ projects?: HeliosProject[] }>(
			'/api/helios/projects',
		);
		return { projects: raw.projects ?? [] };
	},
	async createProject(input: CreateHeliosProjectInput): Promise<HeliosProject> {
		const raw = await heliosRequest<HeliosProject | { project: HeliosProject }>(
			'/api/helios/projects',
			{
				method: 'POST',
				body: input,
			},
		);
		return 'project' in raw ? raw.project : raw;
	},
	getProject(id: string): Promise<HeliosProjectDetailResponse> {
		return heliosRequest<HeliosProjectDetailResponse>(
			`/api/helios/projects/${encodeURIComponent(id)}`,
		);
	},
	async deleteProject(id: string): Promise<{ deleted: boolean; id: string }> {
		const raw = await heliosRequest<{
			deleted?: boolean;
			id?: string;
			projectId?: string;
		}>(`/api/helios/projects/${encodeURIComponent(id)}`, {
			method: 'DELETE',
		});
		return {
			deleted: Boolean(raw.deleted ?? true),
			id: raw.id ?? raw.projectId ?? id,
		};
	},

	// Tasks
	async listProjectTasks(projectId: string): Promise<HeliosTasksResponse> {
		const raw = await heliosRequest<{
			tasks?: TaskNode[];
			dependencies?: TaskDependency[];
			approvals?: ApprovalRequest[];
			pendingApprovals?: ApprovalRequest[];
		}>(`/api/helios/projects/${encodeURIComponent(projectId)}/tasks`);
		return {
			tasks: raw.tasks ?? [],
			dependencies: raw.dependencies ?? [],
			approvals: raw.approvals ?? raw.pendingApprovals ?? [],
		};
	},
	async createProjectTask(
		projectId: string,
		input: CreateHeliosTaskInput,
	): Promise<TaskNode> {
		const raw = await heliosRequest<TaskNode | { task: TaskNode }>(
			`/api/helios/projects/${encodeURIComponent(projectId)}/tasks`,
			{ method: 'POST', body: input },
		);
		return 'task' in raw ? raw.task : raw;
	},
	async listTasks(): Promise<HeliosTasksResponse> {
		const raw = await heliosRequest<{
			tasks?: TaskNode[];
			dependencies?: TaskDependency[];
			approvals?: ApprovalRequest[];
			pendingApprovals?: ApprovalRequest[];
		}>('/api/helios/tasks');
		return {
			tasks: raw.tasks ?? [],
			dependencies: raw.dependencies ?? [],
			approvals: raw.approvals ?? raw.pendingApprovals ?? [],
		};
	},
	async taskAction(
		taskId: string,
		action: TaskActionType,
		payload?: { comment?: string; reason?: string },
	): Promise<TaskNode> {
		const raw = await heliosRequest<TaskNode | { task: TaskNode }>(
			`/api/helios/tasks/${encodeURIComponent(taskId)}/${action}`,
			{ method: 'POST', body: payload ?? {} },
		);
		return 'task' in raw ? raw.task : raw;
	},

	// Agents & Teams
	async listAgents(): Promise<HeliosAgentsResponse> {
		const raw = await heliosRequest<{
			agents?: AgentDefinition[];
			builtInCount?: number;
			customCount?: number;
		}>('/api/helios/agents');
		const agents = raw.agents ?? [];
		return {
			agents,
			builtInCount:
				raw.builtInCount ?? agents.filter((a) => !a.isCustom).length,
			customCount: raw.customCount ?? agents.filter((a) => a.isCustom).length,
		};
	},
	async createAgent(input: CreateHeliosAgentInput): Promise<AgentDefinition> {
		const raw = await heliosRequest<
			AgentDefinition | { agent: AgentDefinition }
		>('/api/helios/agents', {
			method: 'POST',
			body: input,
		});
		return 'agent' in raw ? raw.agent : raw;
	},
	async updateAgent(
		id: string,
		input: UpdateHeliosAgentInput,
	): Promise<AgentDefinition> {
		const raw = await heliosRequest<
			AgentDefinition | { agent: AgentDefinition }
		>(`/api/helios/agents/${encodeURIComponent(id)}`, {
			method: 'PATCH',
			body: input,
		});
		return 'agent' in raw ? raw.agent : raw;
	},
	async listTeams(): Promise<HeliosTeamsResponse> {
		const raw = await heliosRequest<{
			teams?: AgentTeamDefinition[];
			templates?: AgentTeamDefinition[];
		}>('/api/helios/teams');
		const teams = raw.teams ?? [];
		return {
			teams,
			templates: raw.templates ?? teams,
		};
	},
	async createTeam(input: CreateHeliosTeamInput): Promise<AgentTeamDefinition> {
		const raw = await heliosRequest<
			AgentTeamDefinition | { team: AgentTeamDefinition }
		>('/api/helios/teams', {
			method: 'POST',
			body: input,
		});
		return 'team' in raw ? raw.team : raw;
	},

	// Intelligence Router
	async getIntelligenceStatus(): Promise<HeliosIntelligenceStatusResponse> {
		const raw = await heliosRequest<RawIntelligenceStatusPayload>(
			'/api/helios/intelligence/status',
		);
		return normalizeIntelligenceStatus(raw);
	},
	async updateRoutingPolicy(
		policy: Partial<RoutingPolicy>,
	): Promise<RoutingPolicy> {
		const raw = await heliosRequest<
			RoutingPolicy | { routingPolicy: RoutingPolicy }
		>('/api/helios/intelligence/routing-policy', {
			method: 'PUT',
			body: policy,
		});
		return 'routingPolicy' in raw ? raw.routingPolicy : raw;
	},

	// Free Tier & Kill Switches
	async getFreeTierStatus(): Promise<HeliosFreeTierStatusResponse> {
		const raw = await heliosRequest<RawFreeTierStatusPayload>(
			'/api/helios/free-tier/status',
		);
		return normalizeFreeTierStatus(raw);
	},
	async toggleKillSwitch(
		input: ToggleKillSwitchInput,
	): Promise<KillSwitchState> {
		const raw = await heliosRequest<
			KillSwitchState | { killSwitch: KillSwitchState }
		>('/api/helios/free-tier/kill-switch', {
			method: 'POST',
			body: input,
		});
		return 'killSwitch' in raw ? raw.killSwitch : raw;
	},

	// Compute Manager
	async getComputeStatus(): Promise<HeliosComputeStatusResponse> {
		const raw = await heliosRequest<RawComputeStatusPayload>(
			'/api/helios/compute/status',
		);
		return normalizeComputeStatus(raw);
	},
	async createComputeWorkspace(
		input: CreateComputeWorkspaceInput,
	): Promise<WorkspaceSpec> {
		const raw = await heliosRequest<
			WorkspaceSpec | { workspace: WorkspaceSpec }
		>('/api/helios/compute/workspaces', {
			method: 'POST',
			body: {
				projectId: input.projectId,
				projectType: input.projectType,
				preferredProviderId: input.providerId,
				branchName: input.branchName,
				cpuLimit: input.cpuLimit,
				memoryLimitMiB: input.memoryLimitMiB,
				timeoutSeconds: input.timeoutSeconds,
				networkPolicy: input.networkPolicy,
			},
		});
		return 'workspace' in raw ? raw.workspace : raw;
	},
	async deleteComputeWorkspace(
		id: string,
	): Promise<{ deleted: boolean; id: string }> {
		const raw = await heliosRequest<{
			deleted?: boolean;
			terminated?: boolean;
			id?: string;
			workspaceId?: string;
		}>(`/api/helios/compute/workspaces/${encodeURIComponent(id)}`, {
			method: 'DELETE',
		});
		return {
			deleted: Boolean(raw.terminated ?? raw.deleted ?? true),
			id: raw.workspaceId ?? raw.id ?? id,
		};
	},

	// Quality Center
	async getQualitySummary(): Promise<HeliosQualitySummaryResponse> {
		const raw = await heliosRequest<RawQualitySummaryPayload>(
			'/api/helios/quality/summary',
		);
		return normalizeQualitySummary(raw);
	},

	// GitHub
	async getGitHubStatus(): Promise<HeliosGitHubStatusResponse> {
		const raw = await heliosRequest<RawGitHubStatusPayload>(
			'/api/helios/github/status',
		);
		return normalizeGitHubStatus(raw);
	},
	async createGitHubPr(
		input: CreateGitHubPrInput,
	): Promise<GitHubPullRequestSummary> {
		const [ownerPart, ...repoParts] = input.repoFullName.split('/');
		const owner = ownerPart?.trim() ?? '';
		const repo = repoParts.join('/').trim();
		const raw = await heliosRequest<
			GitHubPullRequestSummary | { pullRequest: GitHubPullRequestSummary }
		>('/api/helios/github/pr', {
			method: 'POST',
			body: {
				owner,
				repo,
				title: input.title,
				body: input.body,
				headBranch: input.headBranch,
				baseBranch: input.baseBranch,
				draft: input.draft ?? false,
			},
		});
		return 'pullRequest' in raw ? raw.pullRequest : raw;
	},

	// Deployments & Previews
	async listDeployments(): Promise<HeliosDeploymentsResponse> {
		const raw = await heliosRequest<{
			deployments?: DeploymentRecord[];
			updatedAt?: string;
		}>('/api/helios/deployments');
		return {
			deployments: raw.deployments ?? [],
			updatedAt: raw.updatedAt ?? new Date().toISOString(),
		};
	},
	analyzeCompatibility(
		input: AnalyzeCompatibilityInput,
	): Promise<DeploymentCompatibilityReport> {
		return heliosRequest<DeploymentCompatibilityReport>(
			'/api/helios/deployments/analyze',
			{
				method: 'POST',
				body: {
					explicitProjectType: input.projectType,
					requestedTarget: input.requestedTarget,
					hasPersistentBackgroundProcess: Boolean(
						input.hasDynamicServerRuntime,
					),
					hasNativeDependencies: Boolean(input.hasNativeDependencies),
					files: [],
				},
			},
		);
	},
	async createDeployment(
		input: CreateDeploymentInput,
	): Promise<DeploymentRecord> {
		const raw = await heliosRequest<
			DeploymentRecord | { deployment: DeploymentRecord }
		>('/api/helios/deployments', {
			method: 'POST',
			body: {
				projectId: input.projectId,
				explicitProjectType: input.projectType,
				requestedTarget: input.target,
				environment: input.environment,
				branchName: input.branchName,
				files: [],
			},
		});
		return 'deployment' in raw ? raw.deployment : raw;
	},
	async approveDeployment(
		id: string,
		comment?: string,
	): Promise<DeploymentRecord> {
		const raw = await heliosRequest<
			DeploymentRecord | { deployment: DeploymentRecord }
		>(`/api/helios/deployments/${encodeURIComponent(id)}/approve`, {
			method: 'POST',
			body: { comment },
		});
		return 'deployment' in raw ? raw.deployment : raw;
	},
	async rollbackDeployment(
		id: string,
		reason?: string,
	): Promise<DeploymentRecord> {
		const raw = await heliosRequest<
			DeploymentRecord | { deployment: DeploymentRecord }
		>(`/api/helios/deployments/${encodeURIComponent(id)}/rollback`, {
			method: 'POST',
			body: { reason },
		});
		return 'deployment' in raw ? raw.deployment : raw;
	},
	async listPreviews(): Promise<HeliosPreviewsResponse> {
		const raw = await heliosRequest<{
			previews?: PreviewSession[];
			updatedAt?: string;
		}>('/api/helios/previews');
		return {
			previews: raw.previews ?? [],
			updatedAt: raw.updatedAt ?? new Date().toISOString(),
		};
	},
	async createPreview(input: CreatePreviewInput): Promise<PreviewSession> {
		const raw = await heliosRequest<
			PreviewSession | { preview: PreviewSession }
		>('/api/helios/previews', {
			method: 'POST',
			body: input,
		});
		return 'preview' in raw ? raw.preview : raw;
	},
	async deletePreview(id: string): Promise<{ deleted: boolean; id: string }> {
		const raw = await heliosRequest<{
			deleted?: boolean;
			stopped?: boolean;
			id?: string;
			previewId?: string;
		}>(`/api/helios/previews/${encodeURIComponent(id)}`, {
			method: 'DELETE',
		});
		return {
			deleted: Boolean(raw.stopped ?? raw.deleted ?? true),
			id: raw.previewId ?? raw.id ?? id,
		};
	},

	// MCP Integrations
	async listMcpServers(): Promise<HeliosMcpServersResponse> {
		const raw = await heliosRequest<{
			servers?: McpServerRegistration[];
			updatedAt?: string;
		}>('/api/helios/mcp/servers');
		return {
			servers: raw.servers ?? [],
			updatedAt: raw.updatedAt ?? new Date().toISOString(),
		};
	},
	async registerMcpServer(
		input: RegisterMcpServerInput,
	): Promise<McpServerRegistration> {
		const raw = await heliosRequest<
			McpServerRegistration | { server: McpServerRegistration }
		>('/api/helios/mcp/servers', {
			method: 'POST',
			body: input,
		});
		return 'server' in raw ? raw.server : raw;
	},
	async updateMcpAllowlist(
		id: string,
		input: UpdateMcpAllowlistInput,
	): Promise<McpServerRegistration> {
		const raw = await heliosRequest<
			McpServerRegistration | { server: McpServerRegistration }
		>(`/api/helios/mcp/servers/${encodeURIComponent(id)}/allowlist`, {
			method: 'PATCH',
			body: input,
		});
		return 'server' in raw ? raw.server : raw;
	},
	async discoverMcpCapabilities(id: string): Promise<McpServerRegistration> {
		const raw = await heliosRequest<
			| McpServerRegistration
			| { server: McpServerRegistration }
			| {
					serverId: string;
					capabilities?: McpToolCapability[];
					discoveredAt?: string;
			  }
		>(`/api/helios/mcp/servers/${encodeURIComponent(id)}/discover`, {
			method: 'POST',
			body: {},
		});
		if ('server' in raw) return raw.server;
		if ('name' in raw) return raw;
		const list = await heliosApi.listMcpServers();
		const existing = list.servers.find((s) => s.id === (raw.serverId || id));
		if (existing) {
			return {
				...existing,
				capabilities: raw.capabilities ?? existing.capabilities,
				lastHealthCheckAt: raw.discoveredAt ?? existing.lastHealthCheckAt,
			};
		}
		const now = raw.discoveredAt ?? new Date().toISOString();
		return {
			id: raw.serverId || id,
			userId: '',
			name: raw.serverId || id,
			description: '',
			transport: 'streamable_http',
			authType: 'none',
			permissions: ['read_only'],
			agentRoleAllowlist: [],
			allowedTools: [],
			deniedTools: [],
			capabilities: raw.capabilities ?? [],
			requiresApproval: true,
			freeOnlyApproved: true,
			timeoutMs: 30000,
			status: 'active',
			lastHealthCheckAt: now,
			createdAt: now,
			updatedAt: now,
		};
	},

	// Settings & Audit
	async getSettings(): Promise<HeliosSettingsResponse> {
		const raw = await heliosRequest<RawSettingsPayload>('/api/helios/settings');
		return normalizeSettings(raw);
	},
	async updateSettings(
		input: UpdateHeliosSettingsInput,
	): Promise<HeliosSettingsResponse> {
		const costPolicyPatch: Partial<CostPolicyConfig> = {};
		if (input.allowEeaGeminiFree !== undefined) {
			costPolicyPatch.allowEeaGeminiFree = input.allowEeaGeminiFree;
		}
		if (input.allowPrototypingProviders !== undefined) {
			costPolicyPatch.allowPrototypingProviders =
				input.allowPrototypingProviders;
		}
		if (input.modalWorkspaceBudgetUsd !== undefined) {
			costPolicyPatch.modalWorkspaceBudgetUsd = input.modalWorkspaceBudgetUsd;
		}

		const raw = await heliosRequest<RawSettingsPayload>(
			'/api/helios/settings',
			{
				method: 'PUT',
				body: {
					...(Object.keys(costPolicyPatch).length > 0
						? { costPolicy: costPolicyPatch }
						: {}),
					...(input.dataGovernance
						? { dataGovernance: input.dataGovernance }
						: {}),
					...(input.resourceLimits
						? { resourceLimits: input.resourceLimits }
						: {}),
				},
			},
		);
		return normalizeSettings(raw);
	},
	async listAudit(limit = 50): Promise<HeliosAuditResponse> {
		const raw = await heliosRequest<{
			records?: SecurityAuditRecord[];
			total?: number;
			updatedAt?: string;
		}>(`/api/helios/audit?limit=${encodeURIComponent(String(limit))}`);
		const records = raw.records ?? [];
		return {
			records,
			total: raw.total ?? records.length,
			updatedAt: raw.updatedAt ?? new Date().toISOString(),
		};
	},
};
