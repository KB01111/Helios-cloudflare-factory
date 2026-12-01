import type {
	AgentDefinition,
	AgentRoleId,
	AgentSessionState,
	AgentTeamDefinition,
	ApprovalRequest,
	CostPolicyConfig,
	DataGovernancePolicy,
	DeploymentCompatibilityReport,
	DeploymentEnvironment,
	DeploymentRecord,
	DeploymentTarget,
	ExecutionProviderId,
	FallbackEvent,
	GitHubBranchRef,
	GitHubCommitSummary,
	GitHubIssueSummary,
	GitHubPullRequestSummary,
	GitHubRepositoryRef,
	GitHubWorkflowRunSummary,
	HarnessType,
	InferenceProviderId,
	KillSwitchState,
	McpPermissionScope,
	McpServerRegistration,
	McpTransportType,
	ModelCapabilityProfile,
	PreviewSession,
	PreviewTier,
	ProjectType,
	ProviderAllowanceSpec,
	ProviderHealthSnapshot,
	RoutingPolicy,
	SandboxNetworkPolicy,
	SandboxSession,
	SdlcStage,
	SecurityAuditRecord,
	TaskDependency,
	TaskNode,
	UsageSnapshot,
	VerificationEvidence,
	WorkspacePermissionLevel,
	WorkspaceSpec,
} from 'shared/helios';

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
	error?: { message?: string; code?: string } | string;
	message?: string;
	code?: string;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function heliosRequest<T>(
	endpoint: string,
	options?: {
		method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
		body?: unknown;
	},
): Promise<T> {
	const method = options?.method ?? 'GET';
	const headers: Record<string, string> = {
		Accept: 'application/json',
	};
	if (options?.body !== undefined) {
		headers['Content-Type'] = 'application/json';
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
// TYPED HELIOS API CLIENT
// ============================================================================

export const heliosApi = {
	// Overview
	getOverview(): Promise<HeliosOverviewResponse> {
		return heliosRequest<HeliosOverviewResponse>('/api/helios/overview');
	},

	// Projects
	listProjects(): Promise<{ projects: HeliosProject[] }> {
		return heliosRequest<{ projects: HeliosProject[] }>('/api/helios/projects');
	},
	createProject(input: CreateHeliosProjectInput): Promise<HeliosProject> {
		return heliosRequest<HeliosProject>('/api/helios/projects', {
			method: 'POST',
			body: input,
		});
	},
	getProject(id: string): Promise<HeliosProjectDetailResponse> {
		return heliosRequest<HeliosProjectDetailResponse>(
			`/api/helios/projects/${encodeURIComponent(id)}`,
		);
	},
	deleteProject(id: string): Promise<{ deleted: boolean; id: string }> {
		return heliosRequest<{ deleted: boolean; id: string }>(
			`/api/helios/projects/${encodeURIComponent(id)}`,
			{ method: 'DELETE' },
		);
	},

	// Tasks
	listProjectTasks(projectId: string): Promise<HeliosTasksResponse> {
		return heliosRequest<HeliosTasksResponse>(
			`/api/helios/projects/${encodeURIComponent(projectId)}/tasks`,
		);
	},
	createProjectTask(
		projectId: string,
		input: CreateHeliosTaskInput,
	): Promise<TaskNode> {
		return heliosRequest<TaskNode>(
			`/api/helios/projects/${encodeURIComponent(projectId)}/tasks`,
			{ method: 'POST', body: input },
		);
	},
	listTasks(): Promise<HeliosTasksResponse> {
		return heliosRequest<HeliosTasksResponse>('/api/helios/tasks');
	},
	taskAction(
		taskId: string,
		action: TaskActionType,
		payload?: { comment?: string; reason?: string },
	): Promise<TaskNode> {
		return heliosRequest<TaskNode>(
			`/api/helios/tasks/${encodeURIComponent(taskId)}/${action}`,
			{ method: 'POST', body: payload ?? {} },
		);
	},

	// Agents & Teams
	listAgents(): Promise<HeliosAgentsResponse> {
		return heliosRequest<HeliosAgentsResponse>('/api/helios/agents');
	},
	createAgent(input: CreateHeliosAgentInput): Promise<AgentDefinition> {
		return heliosRequest<AgentDefinition>('/api/helios/agents', {
			method: 'POST',
			body: input,
		});
	},
	updateAgent(
		id: string,
		input: UpdateHeliosAgentInput,
	): Promise<AgentDefinition> {
		return heliosRequest<AgentDefinition>(
			`/api/helios/agents/${encodeURIComponent(id)}`,
			{ method: 'PATCH', body: input },
		);
	},
	listTeams(): Promise<HeliosTeamsResponse> {
		return heliosRequest<HeliosTeamsResponse>('/api/helios/teams');
	},
	createTeam(input: CreateHeliosTeamInput): Promise<AgentTeamDefinition> {
		return heliosRequest<AgentTeamDefinition>('/api/helios/teams', {
			method: 'POST',
			body: input,
		});
	},

	// Intelligence Router
	getIntelligenceStatus(): Promise<HeliosIntelligenceStatusResponse> {
		return heliosRequest<HeliosIntelligenceStatusResponse>(
			'/api/helios/intelligence/status',
		);
	},
	updateRoutingPolicy(policy: Partial<RoutingPolicy>): Promise<RoutingPolicy> {
		return heliosRequest<RoutingPolicy>(
			'/api/helios/intelligence/routing-policy',
			{ method: 'PUT', body: policy },
		);
	},

	// Free Tier & Kill Switches
	getFreeTierStatus(): Promise<HeliosFreeTierStatusResponse> {
		return heliosRequest<HeliosFreeTierStatusResponse>(
			'/api/helios/free-tier/status',
		);
	},
	toggleKillSwitch(input: ToggleKillSwitchInput): Promise<KillSwitchState> {
		return heliosRequest<KillSwitchState>('/api/helios/free-tier/kill-switch', {
			method: 'POST',
			body: input,
		});
	},

	// Compute Manager
	getComputeStatus(): Promise<HeliosComputeStatusResponse> {
		return heliosRequest<HeliosComputeStatusResponse>(
			'/api/helios/compute/status',
		);
	},
	createComputeWorkspace(
		input: CreateComputeWorkspaceInput,
	): Promise<WorkspaceSpec> {
		return heliosRequest<WorkspaceSpec>('/api/helios/compute/workspaces', {
			method: 'POST',
			body: input,
		});
	},
	deleteComputeWorkspace(id: string): Promise<{ deleted: boolean; id: string }> {
		return heliosRequest<{ deleted: boolean; id: string }>(
			`/api/helios/compute/workspaces/${encodeURIComponent(id)}`,
			{ method: 'DELETE' },
		);
	},

	// Quality Center
	getQualitySummary(): Promise<HeliosQualitySummaryResponse> {
		return heliosRequest<HeliosQualitySummaryResponse>(
			'/api/helios/quality/summary',
		);
	},

	// GitHub
	getGitHubStatus(): Promise<HeliosGitHubStatusResponse> {
		return heliosRequest<HeliosGitHubStatusResponse>(
			'/api/helios/github/status',
		);
	},
	createGitHubPr(
		input: CreateGitHubPrInput,
	): Promise<GitHubPullRequestSummary> {
		return heliosRequest<GitHubPullRequestSummary>('/api/helios/github/pr', {
			method: 'POST',
			body: input,
		});
	},

	// Deployments & Previews
	listDeployments(): Promise<HeliosDeploymentsResponse> {
		return heliosRequest<HeliosDeploymentsResponse>('/api/helios/deployments');
	},
	analyzeCompatibility(
		input: AnalyzeCompatibilityInput,
	): Promise<DeploymentCompatibilityReport> {
		return heliosRequest<DeploymentCompatibilityReport>(
			'/api/helios/deployments/analyze',
			{ method: 'POST', body: input },
		);
	},
	createDeployment(input: CreateDeploymentInput): Promise<DeploymentRecord> {
		return heliosRequest<DeploymentRecord>('/api/helios/deployments', {
			method: 'POST',
			body: input,
		});
	},
	approveDeployment(
		id: string,
		comment?: string,
	): Promise<DeploymentRecord> {
		return heliosRequest<DeploymentRecord>(
			`/api/helios/deployments/${encodeURIComponent(id)}/approve`,
			{ method: 'POST', body: { comment } },
		);
	},
	rollbackDeployment(
		id: string,
		reason?: string,
	): Promise<DeploymentRecord> {
		return heliosRequest<DeploymentRecord>(
			`/api/helios/deployments/${encodeURIComponent(id)}/rollback`,
			{ method: 'POST', body: { reason } },
		);
	},
	listPreviews(): Promise<HeliosPreviewsResponse> {
		return heliosRequest<HeliosPreviewsResponse>('/api/helios/previews');
	},
	createPreview(input: CreatePreviewInput): Promise<PreviewSession> {
		return heliosRequest<PreviewSession>('/api/helios/previews', {
			method: 'POST',
			body: input,
		});
	},
	deletePreview(id: string): Promise<{ deleted: boolean; id: string }> {
		return heliosRequest<{ deleted: boolean; id: string }>(
			`/api/helios/previews/${encodeURIComponent(id)}`,
			{ method: 'DELETE' },
		);
	},

	// MCP Integrations
	listMcpServers(): Promise<HeliosMcpServersResponse> {
		return heliosRequest<HeliosMcpServersResponse>('/api/helios/mcp/servers');
	},
	registerMcpServer(
		input: RegisterMcpServerInput,
	): Promise<McpServerRegistration> {
		return heliosRequest<McpServerRegistration>('/api/helios/mcp/servers', {
			method: 'POST',
			body: input,
		});
	},
	updateMcpAllowlist(
		id: string,
		input: UpdateMcpAllowlistInput,
	): Promise<McpServerRegistration> {
		return heliosRequest<McpServerRegistration>(
			`/api/helios/mcp/servers/${encodeURIComponent(id)}/allowlist`,
			{ method: 'PATCH', body: input },
		);
	},
	discoverMcpCapabilities(id: string): Promise<McpServerRegistration> {
		return heliosRequest<McpServerRegistration>(
			`/api/helios/mcp/servers/${encodeURIComponent(id)}/discover`,
			{ method: 'POST', body: {} },
		);
	},

	// Settings & Audit
	getSettings(): Promise<HeliosSettingsResponse> {
		return heliosRequest<HeliosSettingsResponse>('/api/helios/settings');
	},
	updateSettings(
		input: UpdateHeliosSettingsInput,
	): Promise<HeliosSettingsResponse> {
		return heliosRequest<HeliosSettingsResponse>('/api/helios/settings', {
			method: 'PUT',
			body: input,
		});
	},
	listAudit(limit = 50): Promise<HeliosAuditResponse> {
		return heliosRequest<HeliosAuditResponse>(
			`/api/helios/audit?limit=${encodeURIComponent(String(limit))}`,
		);
	},
};
