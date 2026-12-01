import { sql } from 'drizzle-orm';
import {
	sqliteTable,
	text,
	integer,
	real,
	index,
	uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import type {
	CostPolicyConfig,
	FreeAllowanceClassification,
	KillSwitchState,
	UsageSource,
	UsageWindow,
} from '../../shared/helios/cost-policy';
import type {
	InferenceProviderId,
	ModelLatencyTier,
	ModelQualityTier,
	ModelTaskCategory,
	ProviderCircuitState,
	ProviderDataRetentionPolicy,
	ProviderQuotaPolicy,
	QuotaReservationStatus,
} from '../../shared/helios/intelligence';
import type {
	AgentApprovalRequirements,
	AgentModelRequirements,
	AgentRoleId,
	AgentSessionStatus,
	AgentTeamMember,
	HarnessType,
	TeamCoordinationMode,
	WorkspacePermissionLevel,
} from '../../shared/helios/agents';
import type {
	ApprovalActionType,
	ApprovalRiskLevel,
	ApprovalStatus,
	SdlcStage,
	TaskDependencyType,
	TaskState,
	VerificationEvidence,
	WorkflowEventActorType,
} from '../../shared/helios/orchestration';
import type {
	DeploymentCompatibilityReport,
	DeploymentEnvironment,
	DeploymentStatus,
	DeploymentTarget,
	ExecutionProviderId,
	PreviewTier,
	ProjectType,
	SandboxNetworkPolicy,
	SandboxSessionStatus,
} from '../../shared/helios/execution';
import type {
	AuditSeverity,
	DataGovernancePolicy,
	GitHubVisibility,
	McpPermissionScope,
	McpServerStatus,
	McpToolCapability,
	McpTransportType,
	SecurityAuditCategory,
} from '../../shared/helios/github-mcp-security';

// ========================================
// 1. PROJECTS & REPOSITORIES
// ========================================

export const heliosProjects = sqliteTable(
	'helios_projects',
	{
		id: text('id').primaryKey(),
		userId: text('user_id').notNull(),
		linkedAppId: text('linked_app_id'),
		name: text('name').notNull(),
		slug: text('slug').notNull(),
		description: text('description').notNull().default(''),
		projectType: text('project_type').$type<ProjectType>().notNull().default('react_vite'),
		status: text('status', {
			enum: ['active', 'paused', 'completed', 'archived', 'failed'],
		})
			.notNull()
			.default('active'),
		currentSdlcStage: text('current_sdlc_stage').$type<SdlcStage>().notNull().default('intake'),
		defaultHarness: text('default_harness').$type<HarnessType>().notNull().default('cloudflare_think'),
		teamId: text('team_id'),
		costPolicyJson: text('cost_policy_json', { mode: 'json' }).$type<CostPolicyConfig>(),
		dataGovernanceJson: text('data_governance_json', { mode: 'json' }).$type<DataGovernancePolicy>(),
		metadataJson: text('metadata_json', { mode: 'json' }).$type<Record<string, unknown>>(),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		archivedAt: integer('archived_at', { mode: 'timestamp' }),
	},
	(table) => [
		index('helios_projects_user_idx').on(table.userId),
		uniqueIndex('helios_projects_user_slug_idx').on(table.userId, table.slug),
		index('helios_projects_status_idx').on(table.status),
		index('helios_projects_updated_at_idx').on(table.updatedAt),
	],
);

export const heliosRepositories = sqliteTable(
	'helios_repositories',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => heliosProjects.id, { onDelete: 'cascade' }),
		userId: text('user_id').notNull(),
		provider: text('provider', { enum: ['github', 'local_git'] }).notNull().default('github'),
		owner: text('owner').notNull(),
		name: text('name').notNull(),
		fullName: text('full_name').notNull(),
		defaultBranch: text('default_branch').notNull().default('main'),
		activeBranch: text('active_branch').notNull().default('main'),
		visibility: text('visibility').$type<GitHubVisibility>().notNull().default('private'),
		htmlUrl: text('html_url').notNull(),
		cloneUrl: text('clone_url'),
		installationId: integer('installation_id'),
		externalRepoId: integer('external_repo_id'),
		lastCommitSha: text('last_commit_sha'),
		lastSyncedAt: integer('last_synced_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_repositories_project_idx').on(table.projectId),
		index('helios_repositories_user_idx').on(table.userId),
		uniqueIndex('helios_repositories_user_fullname_idx').on(table.userId, table.fullName),
	],
);

// ========================================
// 2. AGENTS & AGENT TEAMS
// ========================================

export const heliosAgents = sqliteTable(
	'helios_agents',
	{
		id: text('id').primaryKey(),
		userId: text('user_id'),
		roleId: text('role_id').$type<AgentRoleId>().notNull(),
		isCustom: integer('is_custom', { mode: 'boolean' }).notNull().default(false),
		name: text('name').notNull(),
		description: text('description').notNull().default(''),
		systemInstructions: text('system_instructions').notNull(),
		modelRequirementsJson: text('model_requirements_json', { mode: 'json' })
			.$type<AgentModelRequirements>()
			.notNull(),
		harnessPreference: text('harness_preference')
			.$type<HarnessType>()
			.notNull()
			.default('cloudflare_think'),
		fallbackHarnessesJson: text('fallback_harnesses_json', { mode: 'json' })
			.$type<HarnessType[]>()
			.notNull()
			.default(sql`'[]'`),
		allowedToolsJson: text('allowed_tools_json', { mode: 'json' })
			.$type<string[]>()
			.notNull()
			.default(sql`'[]'`),
		mcpServerAllowlistJson: text('mcp_server_allowlist_json', { mode: 'json' })
			.$type<string[]>()
			.notNull()
			.default(sql`'[]'`),
		workspacePermissions: text('workspace_permissions')
			.$type<WorkspacePermissionLevel>()
			.notNull()
			.default('read_write_branch'),
		maxExecutionSteps: integer('max_execution_steps').notNull().default(40),
		tokenBudget: integer('token_budget').notNull().default(120000),
		retryBudget: integer('retry_budget').notNull().default(3),
		inputSchemaJson: text('input_schema_json', { mode: 'json' })
			.$type<Record<string, unknown>>()
			.notNull()
			.default(sql`'{}'`),
		outputSchemaJson: text('output_schema_json', { mode: 'json' })
			.$type<Record<string, unknown>>()
			.notNull()
			.default(sql`'{}'`),
		approvalRequirementsJson: text('approval_requirements_json', { mode: 'json' })
			.$type<AgentApprovalRequirements>()
			.notNull(),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		version: integer('version').notNull().default(1),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_agents_user_idx').on(table.userId),
		index('helios_agents_role_idx').on(table.roleId),
		index('helios_agents_enabled_idx').on(table.enabled),
	],
);

export const heliosAgentTeams = sqliteTable(
	'helios_agent_teams',
	{
		id: text('id').primaryKey(),
		userId: text('user_id').notNull(),
		name: text('name').notNull(),
		description: text('description').notNull().default(''),
		membersJson: text('members_json', { mode: 'json' }).$type<AgentTeamMember[]>().notNull(),
		coordinationMode: text('coordination_mode')
			.$type<TeamCoordinationMode>()
			.notNull()
			.default('dag_parallel'),
		maxConcurrentAgents: integer('max_concurrent_agents').notNull().default(4),
		defaultHarness: text('default_harness')
			.$type<HarnessType>()
			.notNull()
			.default('cloudflare_think'),
		isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_agent_teams_user_idx').on(table.userId),
		index('helios_agent_teams_user_default_idx').on(table.userId, table.isDefault),
	],
);

// ========================================
// 3. ORCHESTRATION (TASKS, DAGS, SESSIONS, EVENTS, APPROVALS)
// ========================================

export const heliosTasks = sqliteTable(
	'helios_tasks',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => heliosProjects.id, { onDelete: 'cascade' }),
		userId: text('user_id').notNull(),
		parentTaskId: text('parent_task_id'),
		title: text('title').notNull(),
		description: text('description').notNull().default(''),
		sdlcStage: text('sdlc_stage').$type<SdlcStage>().notNull().default('intake'),
		state: text('state').$type<TaskState>().notNull().default('DRAFT'),
		priority: integer('priority').notNull().default(50),
		assignedAgentId: text('assigned_agent_id').references(() => heliosAgents.id, {
			onDelete: 'set null',
		}),
		assignedRoleId: text('assigned_role_id').$type<AgentRoleId>(),
		harness: text('harness').$type<HarnessType>(),
		inputPayloadJson: text('input_payload_json', { mode: 'json' })
			.$type<Record<string, unknown>>()
			.notNull()
			.default(sql`'{}'`),
		outputPayloadJson: text('output_payload_json', { mode: 'json' }).$type<
			Record<string, unknown>
		>(),
		verificationEvidenceJson: text('verification_evidence_json', {
			mode: 'json',
		}).$type<VerificationEvidence>(),
		retryCount: integer('retry_count').notNull().default(0),
		maxRetries: integer('max_retries').notNull().default(3),
		tokenBudget: integer('token_budget'),
		tokensUsed: integer('tokens_used').notNull().default(0),
		waitingReason: text('waiting_reason'),
		resumeAfter: integer('resume_after', { mode: 'timestamp' }),
		errorMessage: text('error_message'),
		positionX: real('position_x'),
		positionY: real('position_y'),
		startedAt: integer('started_at', { mode: 'timestamp' }),
		completedAt: integer('completed_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_tasks_project_idx').on(table.projectId),
		index('helios_tasks_user_idx').on(table.userId),
		index('helios_tasks_project_state_idx').on(table.projectId, table.state),
		index('helios_tasks_project_stage_idx').on(table.projectId, table.sdlcStage),
		index('helios_tasks_resume_after_idx').on(table.resumeAfter),
	],
);

export const heliosTaskDependencies = sqliteTable(
	'helios_task_dependencies',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => heliosProjects.id, { onDelete: 'cascade' }),
		taskId: text('task_id')
			.notNull()
			.references(() => heliosTasks.id, { onDelete: 'cascade' }),
		dependsOnTaskId: text('depends_on_task_id')
			.notNull()
			.references(() => heliosTasks.id, { onDelete: 'cascade' }),
		dependencyType: text('dependency_type')
			.$type<TaskDependencyType>()
			.notNull()
			.default('finish_to_start'),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_task_deps_project_idx').on(table.projectId),
		index('helios_task_deps_task_idx').on(table.taskId),
		index('helios_task_deps_depends_on_idx').on(table.dependsOnTaskId),
		uniqueIndex('helios_task_deps_unique_idx').on(table.taskId, table.dependsOnTaskId),
	],
);

export const heliosAgentSessions = sqliteTable(
	'helios_agent_sessions',
	{
		id: text('id').primaryKey(),
		userId: text('user_id').notNull(),
		projectId: text('project_id')
			.notNull()
			.references(() => heliosProjects.id, { onDelete: 'cascade' }),
		taskId: text('task_id').references(() => heliosTasks.id, { onDelete: 'set null' }),
		agentId: text('agent_id').references(() => heliosAgents.id, { onDelete: 'set null' }),
		roleId: text('role_id').$type<AgentRoleId>().notNull(),
		harness: text('harness').$type<HarnessType>().notNull(),
		status: text('status').$type<AgentSessionStatus>().notNull().default('idle'),
		currentStep: integer('current_step').notNull().default(0),
		maxSteps: integer('max_steps').notNull().default(40),
		tokensUsed: integer('tokens_used').notNull().default(0),
		tokenBudget: integer('token_budget').notNull().default(120000),
		retriesUsed: integer('retries_used').notNull().default(0),
		retryBudget: integer('retry_budget').notNull().default(3),
		activeProviderId: text('active_provider_id').$type<InferenceProviderId>(),
		activeModelId: text('active_model_id'),
		checkpointId: text('checkpoint_id'),
		checkpointPayloadJson: text('checkpoint_payload_json', { mode: 'json' }).$type<
			Record<string, unknown>
		>(),
		durableObjectId: text('durable_object_id'),
		sandboxSessionId: text('sandbox_session_id'),
		lastError: text('last_error'),
		startedAt: integer('started_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		lastHeartbeatAt: integer('last_heartbeat_at', { mode: 'timestamp' }).default(
			sql`CURRENT_TIMESTAMP`,
		),
		completedAt: integer('completed_at', { mode: 'timestamp' }),
	},
	(table) => [
		index('helios_agent_sessions_user_idx').on(table.userId),
		index('helios_agent_sessions_project_idx').on(table.projectId),
		index('helios_agent_sessions_task_idx').on(table.taskId),
		index('helios_agent_sessions_status_idx').on(table.status),
		index('helios_agent_sessions_heartbeat_idx').on(table.lastHeartbeatAt),
	],
);

export const heliosEvents = sqliteTable(
	'helios_events',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => heliosProjects.id, { onDelete: 'cascade' }),
		userId: text('user_id').notNull(),
		taskId: text('task_id').references(() => heliosTasks.id, { onDelete: 'set null' }),
		sessionId: text('session_id').references(() => heliosAgentSessions.id, {
			onDelete: 'set null',
		}),
		workflowInstanceId: text('workflow_instance_id'),
		eventType: text('event_type').notNull(),
		actorType: text('actor_type').$type<WorkflowEventActorType>().notNull().default('system'),
		actorId: text('actor_id'),
		fromState: text('from_state').$type<TaskState>(),
		toState: text('to_state').$type<TaskState>(),
		payloadJson: text('payload_json', { mode: 'json' })
			.$type<Record<string, unknown>>()
			.notNull()
			.default(sql`'{}'`),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_events_project_idx').on(table.projectId),
		index('helios_events_user_idx').on(table.userId),
		index('helios_events_task_idx').on(table.taskId),
		index('helios_events_session_idx').on(table.sessionId),
		index('helios_events_type_idx').on(table.eventType),
		index('helios_events_created_at_idx').on(table.createdAt),
	],
);

export const heliosApprovals = sqliteTable(
	'helios_approvals',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => heliosProjects.id, { onDelete: 'cascade' }),
		userId: text('user_id').notNull(),
		taskId: text('task_id').references(() => heliosTasks.id, { onDelete: 'set null' }),
		sessionId: text('session_id').references(() => heliosAgentSessions.id, {
			onDelete: 'set null',
		}),
		actionType: text('action_type').$type<ApprovalActionType>().notNull(),
		title: text('title').notNull(),
		description: text('description').notNull(),
		requestedBy: text('requested_by').notNull(),
		status: text('status').$type<ApprovalStatus>().notNull().default('pending'),
		riskLevel: text('risk_level').$type<ApprovalRiskLevel>().notNull().default('medium'),
		diffSummary: text('diff_summary'),
		payloadJson: text('payload_json', { mode: 'json' })
			.$type<Record<string, unknown>>()
			.notNull()
			.default(sql`'{}'`),
		decidedBy: text('decided_by'),
		decisionComment: text('decision_comment'),
		expiresAt: integer('expires_at', { mode: 'timestamp' }),
		decidedAt: integer('decided_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_approvals_project_idx').on(table.projectId),
		index('helios_approvals_user_idx').on(table.userId),
		index('helios_approvals_status_idx').on(table.status),
		index('helios_approvals_user_status_idx').on(table.userId, table.status),
		index('helios_approvals_expires_at_idx').on(table.expiresAt),
	],
);

// ========================================
// 4. INTELLIGENCE PLANE (PROVIDERS, PROFILES, QUOTAS, USAGE)
// ========================================

export const heliosModelProviders = sqliteTable(
	'helios_model_providers',
	{
		id: text('id').primaryKey(),
		userId: text('user_id'),
		providerId: text('provider_id').$type<InferenceProviderId>().notNull(),
		displayName: text('display_name').notNull(),
		baseUrl: text('base_url').notNull(),
		classification: text('classification')
			.$type<FreeAllowanceClassification>()
			.notNull()
			.default('permanent_recurring'),
		freeEligible: integer('free_eligible', { mode: 'boolean' }).notNull().default(true),
		requiresPaymentMethod: integer('requires_payment_method', { mode: 'boolean' })
			.notNull()
			.default(false),
		prototypingOnly: integer('prototyping_only', { mode: 'boolean' }).notNull().default(false),
		requiresNonEeaConsent: integer('requires_non_eea_consent', { mode: 'boolean' })
			.notNull()
			.default(false),
		secretRefId: text('secret_ref_id'),
		quotaPolicyJson: text('quota_policy_json', { mode: 'json' }).$type<ProviderQuotaPolicy>(),
		circuitState: text('circuit_state').$type<ProviderCircuitState>().notNull().default('closed'),
		consecutiveFailures: integer('consecutive_failures').notNull().default(0),
		cooldownUntil: integer('cooldown_until', { mode: 'timestamp' }),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		priority: integer('priority').notNull().default(100),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_model_providers_user_idx').on(table.userId),
		index('helios_model_providers_provider_idx').on(table.providerId),
		uniqueIndex('helios_model_providers_user_provider_idx').on(table.userId, table.providerId),
		index('helios_model_providers_enabled_idx').on(table.enabled),
	],
);

export const heliosModelProfiles = sqliteTable(
	'helios_model_profiles',
	{
		id: text('id').primaryKey(),
		providerRecordId: text('provider_record_id').references(() => heliosModelProviders.id, {
			onDelete: 'cascade',
		}),
		providerId: text('provider_id').$type<InferenceProviderId>().notNull(),
		modelId: text('model_id').notNull(),
		displayName: text('display_name').notNull(),
		classification: text('classification')
			.$type<FreeAllowanceClassification>()
			.notNull()
			.default('permanent_recurring'),
		freeEligible: integer('free_eligible', { mode: 'boolean' }).notNull().default(true),
		contextWindow: integer('context_window').notNull(),
		maxOutputTokens: integer('max_output_tokens').notNull(),
		supportsToolCalls: integer('supports_tool_calls', { mode: 'boolean' })
			.notNull()
			.default(false),
		supportsStructuredOutput: integer('supports_structured_output', { mode: 'boolean' })
			.notNull()
			.default(false),
		supportsStreaming: integer('supports_streaming', { mode: 'boolean' }).notNull().default(true),
		supportsVision: integer('supports_vision', { mode: 'boolean' }).notNull().default(false),
		supportsReasoning: integer('supports_reasoning', { mode: 'boolean' }).notNull().default(false),
		categoriesJson: text('categories_json', { mode: 'json' })
			.$type<ModelTaskCategory[]>()
			.notNull()
			.default(sql`'[]'`),
		qualityTier: text('quality_tier').$type<ModelQualityTier>().notNull().default('balanced'),
		latencyTier: text('latency_tier').$type<ModelLatencyTier>().notNull().default('standard'),
		maxRecommendedPromptTokens: integer('max_recommended_prompt_tokens'),
		neuronsPerMillionInput: real('neurons_per_million_input'),
		neuronsPerMillionOutput: real('neurons_per_million_output'),
		requiresFreeSuffix: integer('requires_free_suffix', { mode: 'boolean' })
			.notNull()
			.default(false),
		requiresNonEeaConsent: integer('requires_non_eea_consent', { mode: 'boolean' })
			.notNull()
			.default(false),
		prototypingOnly: integer('prototyping_only', { mode: 'boolean' }).notNull().default(false),
		dataRetentionPolicy: text('data_retention_policy')
			.$type<ProviderDataRetentionPolicy>()
			.notNull()
			.default('unknown'),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_model_profiles_provider_idx').on(table.providerId),
		index('helios_model_profiles_model_idx').on(table.modelId),
		uniqueIndex('helios_model_profiles_provider_model_idx').on(table.providerId, table.modelId),
		index('helios_model_profiles_free_idx').on(table.freeEligible),
		index('helios_model_profiles_enabled_idx').on(table.enabled),
	],
);

export const heliosQuotaReservations = sqliteTable(
	'helios_quota_reservations',
	{
		id: text('id').primaryKey(),
		userId: text('user_id').notNull(),
		projectId: text('project_id').references(() => heliosProjects.id, { onDelete: 'set null' }),
		taskId: text('task_id').references(() => heliosTasks.id, { onDelete: 'set null' }),
		providerId: text('provider_id').$type<InferenceProviderId>().notNull(),
		modelId: text('model_id').notNull(),
		estimatedInputTokens: integer('estimated_input_tokens').notNull().default(0),
		estimatedOutputTokens: integer('estimated_output_tokens').notNull().default(0),
		estimatedNeurons: real('estimated_neurons'),
		actualInputTokens: integer('actual_input_tokens'),
		actualOutputTokens: integer('actual_output_tokens'),
		actualNeurons: real('actual_neurons'),
		status: text('status').$type<QuotaReservationStatus>().notNull().default('reserved'),
		reservedAt: integer('reserved_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
		settledAt: integer('settled_at', { mode: 'timestamp' }),
	},
	(table) => [
		index('helios_quota_reservations_user_idx').on(table.userId),
		index('helios_quota_reservations_provider_idx').on(table.providerId),
		index('helios_quota_reservations_status_idx').on(table.status),
		index('helios_quota_reservations_provider_status_idx').on(table.providerId, table.status),
		index('helios_quota_reservations_expires_idx').on(table.expiresAt),
	],
);

export const heliosUsageRecords = sqliteTable(
	'helios_usage_records',
	{
		id: text('id').primaryKey(),
		userId: text('user_id').notNull(),
		projectId: text('project_id').references(() => heliosProjects.id, { onDelete: 'set null' }),
		taskId: text('task_id').references(() => heliosTasks.id, { onDelete: 'set null' }),
		providerId: text('provider_id').notNull(),
		modelId: text('model_id'),
		source: text('source').$type<UsageSource>().notNull().default('local_estimate'),
		window: text('window').$type<UsageWindow>().notNull().default('day'),
		windowStart: integer('window_start', { mode: 'timestamp' }).notNull(),
		windowEnd: integer('window_end', { mode: 'timestamp' }).notNull(),
		requestsUsed: integer('requests_used').notNull().default(0),
		requestsLimit: integer('requests_limit'),
		inputTokensUsed: integer('input_tokens_used').notNull().default(0),
		outputTokensUsed: integer('output_tokens_used').notNull().default(0),
		tokensLimit: integer('tokens_limit'),
		neuronsUsed: real('neurons_used'),
		neuronsLimit: real('neurons_limit'),
		computeSecondsUsed: real('compute_seconds_used'),
		computeCreditUsdUsed: real('compute_credit_usd_used'),
		computeCreditUsdLimit: real('compute_credit_usd_limit'),
		estimatedOutOfPocketUsd: real('estimated_out_of_pocket_usd').notNull().default(0),
		rawHeadersJson: text('raw_headers_json', { mode: 'json' }).$type<Record<string, string>>(),
		capturedAt: integer('captured_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_usage_records_user_idx').on(table.userId),
		index('helios_usage_records_project_idx').on(table.projectId),
		index('helios_usage_records_provider_idx').on(table.providerId),
		index('helios_usage_records_window_idx').on(table.providerId, table.window, table.windowStart),
		index('helios_usage_records_captured_idx').on(table.capturedAt),
	],
);

// ========================================
// 5. EXECUTION, VERIFICATION & DEPLOYMENT PLANE
// ========================================

export const heliosExecutionProviders = sqliteTable(
	'helios_execution_providers',
	{
		id: text('id').primaryKey(),
		userId: text('user_id'),
		providerId: text('provider_id').$type<ExecutionProviderId>().notNull(),
		displayName: text('display_name').notNull(),
		classification: text('classification')
			.$type<FreeAllowanceClassification>()
			.notNull()
			.default('permanent_recurring'),
		freeEligible: integer('free_eligible', { mode: 'boolean' }).notNull().default(true),
		requiresPaymentMethod: integer('requires_payment_method', { mode: 'boolean' })
			.notNull()
			.default(false),
		endpointUrl: text('endpoint_url'),
		secretRefId: text('secret_ref_id'),
		monthlyCreditUsd: real('monthly_credit_usd').notNull().default(0),
		workspaceSpendLimitUsd: real('workspace_spend_limit_usd').notNull().default(0),
		workspaceBudgetUsd: real('workspace_budget_usd').notNull().default(0),
		maxConcurrentSandboxes: integer('max_concurrent_sandboxes').notNull().default(3),
		defaultTimeoutSeconds: integer('default_timeout_seconds').notNull().default(900),
		supportedProjectTypesJson: text('supported_project_types_json', { mode: 'json' })
			.$type<ProjectType[]>()
			.notNull()
			.default(sql`'[]'`),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		status: text('status', { enum: ['active', 'degraded', 'disabled', 'exhausted'] })
			.notNull()
			.default('active'),
		lastHealthCheckAt: integer('last_health_check_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_exec_providers_user_idx').on(table.userId),
		index('helios_exec_providers_provider_idx').on(table.providerId),
		uniqueIndex('helios_exec_providers_user_provider_idx').on(table.userId, table.providerId),
		index('helios_exec_providers_enabled_idx').on(table.enabled),
	],
);

export const heliosWorkspaces = sqliteTable(
	'helios_workspaces',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => heliosProjects.id, { onDelete: 'cascade' }),
		userId: text('user_id').notNull(),
		providerId: text('provider_id').$type<ExecutionProviderId>().notNull(),
		projectType: text('project_type').$type<ProjectType>().notNull(),
		repoFullName: text('repo_full_name'),
		branchName: text('branch_name').notNull().default('main'),
		baseCommitSha: text('base_commit_sha'),
		workingDirectory: text('working_directory').notNull().default('/workspace'),
		imageTag: text('image_tag'),
		externalSandboxId: text('external_sandbox_id'),
		status: text('status').$type<SandboxSessionStatus>().notNull().default('provisioning'),
		previewTier: text('preview_tier').$type<PreviewTier>(),
		previewUrl: text('preview_url'),
		opencodeEndpoint: text('opencode_endpoint'),
		cpuLimit: real('cpu_limit').notNull().default(2),
		memoryLimitMiB: integer('memory_limit_mib').notNull().default(2048),
		diskLimitMiB: integer('disk_limit_mib').notNull().default(8192),
		timeoutSeconds: integer('timeout_seconds').notNull().default(900),
		networkPolicy: text('network_policy')
			.$type<SandboxNetworkPolicy>()
			.notNull()
			.default('package_registries_only'),
		computeSecondsUsed: real('compute_seconds_used').notNull().default(0),
		estimatedCreditUsd: real('estimated_credit_usd').notNull().default(0),
		lastActivityAt: integer('last_activity_at', { mode: 'timestamp' }).default(
			sql`CURRENT_TIMESTAMP`,
		),
		expiresAt: integer('expires_at', { mode: 'timestamp' }),
		terminatedAt: integer('terminated_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_workspaces_project_idx').on(table.projectId),
		index('helios_workspaces_user_idx').on(table.userId),
		index('helios_workspaces_provider_idx').on(table.providerId),
		index('helios_workspaces_status_idx').on(table.status),
		index('helios_workspaces_expires_idx').on(table.expiresAt),
	],
);

export const heliosBuildResults = sqliteTable(
	'helios_build_results',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => heliosProjects.id, { onDelete: 'cascade' }),
		userId: text('user_id').notNull(),
		taskId: text('task_id').references(() => heliosTasks.id, { onDelete: 'set null' }),
		workspaceId: text('workspace_id').references(() => heliosWorkspaces.id, {
			onDelete: 'set null',
		}),
		checkType: text('check_type', { enum: ['build', 'typecheck', 'lint'] }).notNull(),
		command: text('command').notNull(),
		status: text('status', { enum: ['passed', 'failed', 'skipped', 'blocked'] }).notNull(),
		exitCode: integer('exit_code').notNull(),
		durationMs: integer('duration_ms').notNull().default(0),
		stdoutExcerpt: text('stdout_excerpt'),
		stderrExcerpt: text('stderr_excerpt'),
		artifactRef: text('artifact_ref'),
		commitSha: text('commit_sha'),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_build_results_project_idx').on(table.projectId),
		index('helios_build_results_task_idx').on(table.taskId),
		index('helios_build_results_type_idx').on(table.checkType),
		index('helios_build_results_status_idx').on(table.status),
		index('helios_build_results_created_idx').on(table.createdAt),
	],
);

export const heliosTestResults = sqliteTable(
	'helios_test_results',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => heliosProjects.id, { onDelete: 'cascade' }),
		userId: text('user_id').notNull(),
		taskId: text('task_id').references(() => heliosTasks.id, { onDelete: 'set null' }),
		workspaceId: text('workspace_id').references(() => heliosWorkspaces.id, {
			onDelete: 'set null',
		}),
		suiteName: text('suite_name').notNull(),
		runner: text('runner').notNull(),
		command: text('command').notNull(),
		status: text('status', { enum: ['passed', 'failed', 'skipped', 'blocked'] }).notNull(),
		totalTests: integer('total_tests').notNull().default(0),
		passedTests: integer('passed_tests').notNull().default(0),
		failedTests: integer('failed_tests').notNull().default(0),
		skippedTests: integer('skipped_tests').notNull().default(0),
		durationMs: integer('duration_ms').notNull().default(0),
		coveragePercent: real('coverage_percent'),
		reportJson: text('report_json', { mode: 'json' }).$type<Record<string, unknown>>(),
		stdoutExcerpt: text('stdout_excerpt'),
		commitSha: text('commit_sha'),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_test_results_project_idx').on(table.projectId),
		index('helios_test_results_task_idx').on(table.taskId),
		index('helios_test_results_status_idx').on(table.status),
		index('helios_test_results_created_idx').on(table.createdAt),
	],
);

export const heliosReviewFindings = sqliteTable(
	'helios_review_findings',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => heliosProjects.id, { onDelete: 'cascade' }),
		userId: text('user_id').notNull(),
		taskId: text('task_id').references(() => heliosTasks.id, { onDelete: 'set null' }),
		reviewerAgentId: text('reviewer_agent_id').references(() => heliosAgents.id, {
			onDelete: 'set null',
		}),
		reviewType: text('review_type', {
			enum: ['code_review', 'security_audit', 'architecture_review', 'accessibility'],
		}).notNull(),
		severity: text('severity').$type<AuditSeverity>().notNull().default('medium'),
		status: text('status', {
			enum: ['open', 'acknowledged', 'fixed', 'waived', 'false_positive'],
		})
			.notNull()
			.default('open'),
		filePath: text('file_path'),
		lineStart: integer('line_start'),
		lineEnd: integer('line_end'),
		ruleId: text('rule_id'),
		title: text('title').notNull(),
		description: text('description').notNull(),
		recommendation: text('recommendation'),
		resolvedBy: text('resolved_by'),
		resolvedAt: integer('resolved_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_review_findings_project_idx').on(table.projectId),
		index('helios_review_findings_task_idx').on(table.taskId),
		index('helios_review_findings_project_status_idx').on(table.projectId, table.status),
		index('helios_review_findings_severity_idx').on(table.severity),
	],
);

export const heliosDeployments = sqliteTable(
	'helios_deployments',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => heliosProjects.id, { onDelete: 'cascade' }),
		userId: text('user_id').notNull(),
		target: text('target').$type<DeploymentTarget>().notNull(),
		projectType: text('project_type').$type<ProjectType>().notNull(),
		status: text('status').$type<DeploymentStatus>().notNull().default('pending'),
		environment: text('environment').$type<DeploymentEnvironment>().notNull().default('preview'),
		commitSha: text('commit_sha'),
		branchName: text('branch_name'),
		deploymentUrl: text('deployment_url'),
		externalDeploymentId: text('external_deployment_id'),
		compatibilityReportJson: text('compatibility_report_json', {
			mode: 'json',
		}).$type<DeploymentCompatibilityReport>(),
		verificationEvidenceJson: text('verification_evidence_json', {
			mode: 'json',
		}).$type<VerificationEvidence>(),
		approvalId: text('approval_id').references(() => heliosApprovals.id, {
			onDelete: 'set null',
		}),
		logsSummary: text('logs_summary'),
		errorMessage: text('error_message'),
		deployedAt: integer('deployed_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_deployments_project_idx').on(table.projectId),
		index('helios_deployments_user_idx').on(table.userId),
		index('helios_deployments_status_idx').on(table.status),
		index('helios_deployments_target_idx').on(table.target),
		index('helios_deployments_created_idx').on(table.createdAt),
	],
);

// ========================================
// 6. MCP, SECURITY AUDIT & COST CONTROLS
// ========================================

export const heliosMcpServers = sqliteTable(
	'helios_mcp_servers',
	{
		id: text('id').primaryKey(),
		userId: text('user_id').notNull(),
		projectId: text('project_id').references(() => heliosProjects.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		description: text('description').notNull().default(''),
		transport: text('transport').$type<McpTransportType>().notNull().default('streamable_http'),
		endpointUrl: text('endpoint_url'),
		command: text('command'),
		authType: text('auth_type', {
			enum: ['none', 'bearer_secret', 'oauth', 'custom_header'],
		})
			.notNull()
			.default('none'),
		secretRefId: text('secret_ref_id'),
		permissionsJson: text('permissions_json', { mode: 'json' })
			.$type<McpPermissionScope[]>()
			.notNull()
			.default(sql`'["read_only"]'`),
		agentRoleAllowlistJson: text('agent_role_allowlist_json', { mode: 'json' })
			.$type<AgentRoleId[]>()
			.notNull()
			.default(sql`'[]'`),
		allowedToolsJson: text('allowed_tools_json', { mode: 'json' })
			.$type<string[]>()
			.notNull()
			.default(sql`'[]'`),
		deniedToolsJson: text('denied_tools_json', { mode: 'json' })
			.$type<string[]>()
			.notNull()
			.default(sql`'[]'`),
		capabilitiesJson: text('capabilities_json', { mode: 'json' })
			.$type<McpToolCapability[]>()
			.notNull()
			.default(sql`'[]'`),
		requiresApproval: integer('requires_approval', { mode: 'boolean' }).notNull().default(true),
		freeOnlyApproved: integer('free_only_approved', { mode: 'boolean' }).notNull().default(true),
		timeoutMs: integer('timeout_ms').notNull().default(30000),
		status: text('status').$type<McpServerStatus>().notNull().default('active'),
		lastHealthCheckAt: integer('last_health_check_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_mcp_servers_user_idx').on(table.userId),
		index('helios_mcp_servers_project_idx').on(table.projectId),
		index('helios_mcp_servers_status_idx').on(table.status),
		uniqueIndex('helios_mcp_servers_user_name_idx').on(table.userId, table.name),
	],
);

export const heliosAuditRecords = sqliteTable(
	'helios_audit_records',
	{
		id: text('id').primaryKey(),
		userId: text('user_id'),
		projectId: text('project_id').references(() => heliosProjects.id, { onDelete: 'set null' }),
		taskId: text('task_id').references(() => heliosTasks.id, { onDelete: 'set null' }),
		category: text('category').$type<SecurityAuditCategory>().notNull(),
		action: text('action').notNull(),
		actorType: text('actor_type', { enum: ['user', 'agent', 'system', 'webhook'] }).notNull(),
		actorId: text('actor_id'),
		resourceType: text('resource_type').notNull(),
		resourceId: text('resource_id'),
		outcome: text('outcome', {
			enum: ['allowed', 'blocked', 'succeeded', 'failed', 'redacted'],
		}).notNull(),
		severity: text('severity').$type<AuditSeverity>().notNull().default('info'),
		summary: text('summary').notNull(),
		metadataJson: text('metadata_json', { mode: 'json' })
			.$type<Record<string, unknown>>()
			.notNull()
			.default(sql`'{}'`),
		ipAddress: text('ip_address'),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_audit_records_user_idx').on(table.userId),
		index('helios_audit_records_project_idx').on(table.projectId),
		index('helios_audit_records_category_idx').on(table.category),
		index('helios_audit_records_severity_idx').on(table.severity),
		index('helios_audit_records_created_idx').on(table.createdAt),
	],
);

export const heliosCostControls = sqliteTable(
	'helios_cost_controls',
	{
		id: text('id').primaryKey(),
		userId: text('user_id').notNull(),
		scope: text('scope', { enum: ['global', 'user', 'project'] }).notNull().default('user'),
		projectId: text('project_id').references(() => heliosProjects.id, { onDelete: 'cascade' }),
		freeOnly: integer('free_only', { mode: 'boolean' }).notNull().default(true),
		allowPaidModels: integer('allow_paid_models', { mode: 'boolean' }).notNull().default(false),
		allowPaidFallback: integer('allow_paid_fallback', { mode: 'boolean' })
			.notNull()
			.default(false),
		allowAutomaticUpgrades: integer('allow_automatic_upgrades', { mode: 'boolean' })
			.notNull()
			.default(false),
		maxOutOfPocketSpendUsd: real('max_out_of_pocket_spend_usd').notNull().default(0),
		profileName: text('profile_name', {
			enum: ['free_only', 'capped_budget', 'unrestricted'],
		})
			.notNull()
			.default('free_only'),
		policyJson: text('policy_json', { mode: 'json' }).$type<CostPolicyConfig>().notNull(),
		killSwitchJson: text('kill_switch_json', { mode: 'json' }).$type<KillSwitchState>().notNull(),
		dataGovernanceJson: text('data_governance_json', { mode: 'json' })
			.$type<DataGovernancePolicy>()
			.notNull(),
		updatedBy: text('updated_by'),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index('helios_cost_controls_user_idx').on(table.userId),
		index('helios_cost_controls_project_idx').on(table.projectId),
		uniqueIndex('helios_cost_controls_scope_idx').on(table.scope, table.userId, table.projectId),
	],
);

// ========================================
// INFERRED TABLE TYPES
// ========================================

export type HeliosProjectRow = typeof heliosProjects.$inferSelect;
export type NewHeliosProjectRow = typeof heliosProjects.$inferInsert;

export type HeliosRepositoryRow = typeof heliosRepositories.$inferSelect;
export type NewHeliosRepositoryRow = typeof heliosRepositories.$inferInsert;

export type HeliosAgentRow = typeof heliosAgents.$inferSelect;
export type NewHeliosAgentRow = typeof heliosAgents.$inferInsert;

export type HeliosAgentTeamRow = typeof heliosAgentTeams.$inferSelect;
export type NewHeliosAgentTeamRow = typeof heliosAgentTeams.$inferInsert;

export type HeliosTaskRow = typeof heliosTasks.$inferSelect;
export type NewHeliosTaskRow = typeof heliosTasks.$inferInsert;

export type HeliosTaskDependencyRow = typeof heliosTaskDependencies.$inferSelect;
export type NewHeliosTaskDependencyRow = typeof heliosTaskDependencies.$inferInsert;

export type HeliosAgentSessionRow = typeof heliosAgentSessions.$inferSelect;
export type NewHeliosAgentSessionRow = typeof heliosAgentSessions.$inferInsert;

export type HeliosEventRow = typeof heliosEvents.$inferSelect;
export type NewHeliosEventRow = typeof heliosEvents.$inferInsert;

export type HeliosApprovalRow = typeof heliosApprovals.$inferSelect;
export type NewHeliosApprovalRow = typeof heliosApprovals.$inferInsert;

export type HeliosModelProviderRow = typeof heliosModelProviders.$inferSelect;
export type NewHeliosModelProviderRow = typeof heliosModelProviders.$inferInsert;

export type HeliosModelProfileRow = typeof heliosModelProfiles.$inferSelect;
export type NewHeliosModelProfileRow = typeof heliosModelProfiles.$inferInsert;

export type HeliosQuotaReservationRow = typeof heliosQuotaReservations.$inferSelect;
export type NewHeliosQuotaReservationRow = typeof heliosQuotaReservations.$inferInsert;

export type HeliosUsageRecordRow = typeof heliosUsageRecords.$inferSelect;
export type NewHeliosUsageRecordRow = typeof heliosUsageRecords.$inferInsert;

export type HeliosExecutionProviderRow = typeof heliosExecutionProviders.$inferSelect;
export type NewHeliosExecutionProviderRow = typeof heliosExecutionProviders.$inferInsert;

export type HeliosWorkspaceRow = typeof heliosWorkspaces.$inferSelect;
export type NewHeliosWorkspaceRow = typeof heliosWorkspaces.$inferInsert;

export type HeliosBuildResultRow = typeof heliosBuildResults.$inferSelect;
export type NewHeliosBuildResultRow = typeof heliosBuildResults.$inferInsert;

export type HeliosTestResultRow = typeof heliosTestResults.$inferSelect;
export type NewHeliosTestResultRow = typeof heliosTestResults.$inferInsert;

export type HeliosReviewFindingRow = typeof heliosReviewFindings.$inferSelect;
export type NewHeliosReviewFindingRow = typeof heliosReviewFindings.$inferInsert;

export type HeliosDeploymentRow = typeof heliosDeployments.$inferSelect;
export type NewHeliosDeploymentRow = typeof heliosDeployments.$inferInsert;

export type HeliosMcpServerRow = typeof heliosMcpServers.$inferSelect;
export type NewHeliosMcpServerRow = typeof heliosMcpServers.$inferInsert;

export type HeliosAuditRecordRow = typeof heliosAuditRecords.$inferSelect;
export type NewHeliosAuditRecordRow = typeof heliosAuditRecords.$inferInsert;

export type HeliosCostControlRow = typeof heliosCostControls.$inferSelect;
export type NewHeliosCostControlRow = typeof heliosCostControls.$inferInsert;
