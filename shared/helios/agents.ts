import { z } from 'zod';
import {
	InferenceProviderIdSchema,
	ModelTaskCategorySchema,
} from './intelligence';

/**
 * Helios Agent Plane Contracts
 *
 * Defines the 12 built-in software engineering roles (+ custom roles),
 * execution harnesses (Cloudflare Think, Pi Durable, OpenCode Sandbox),
 * agent & team definitions, session state, checkpoints, and activity events.
 */

export const BUILT_IN_AGENT_ROLES = [
	'product_manager',
	'software_architect',
	'project_manager',
	'frontend_engineer',
	'backend_engineer',
	'database_engineer',
	'ui_ux_engineer',
	'qa_engineer',
	'security_engineer',
	'code_reviewer',
	'devops_engineer',
	'documentation_engineer',
] as const;

export const BuiltInAgentRoleIdSchema = z.enum(BUILT_IN_AGENT_ROLES);
export type BuiltInAgentRoleId = z.infer<typeof BuiltInAgentRoleIdSchema>;

export const CustomAgentRoleIdSchema = z
	.string()
	.regex(/^custom:[a-z0-9][a-z0-9_-]{1,48}$/, 'Custom role ID must match custom:<slug>');
export type CustomAgentRoleId = z.infer<typeof CustomAgentRoleIdSchema>;

export const AgentRoleIdSchema = z.union([
	BuiltInAgentRoleIdSchema,
	CustomAgentRoleIdSchema,
	z.literal('custom'),
]);
export type AgentRoleId = z.infer<typeof AgentRoleIdSchema>;

export const HarnessTypeSchema = z.enum([
	'cloudflare_think',
	'pi_durable',
	'opencode_sandbox',
]);
export type HarnessType = z.infer<typeof HarnessTypeSchema>;

export const WorkspacePermissionLevelSchema = z.enum([
	'none',
	'read_only',
	'read_write_branch',
	'read_write_sandbox',
	'deploy_approved',
]);
export type WorkspacePermissionLevel = z.infer<typeof WorkspacePermissionLevelSchema>;

export const AgentModelRequirementsSchema = z.object({
	preferredProviders: z.array(InferenceProviderIdSchema).optional(),
	preferredModels: z.array(z.string().min(1)).optional(),
	taskCategory: ModelTaskCategorySchema,
	minContextWindow: z.number().int().positive().default(16384),
	requiresToolCalls: z.boolean().default(true),
	requiresStructuredOutput: z.boolean().default(false),
	requiresVision: z.boolean().default(false),
	temperature: z.number().min(0).max(2).optional(),
});
export type AgentModelRequirements = z.infer<typeof AgentModelRequirementsSchema>;

export const AgentApprovalRequirementsSchema = z.object({
	requireApprovalForDeploy: z.boolean().default(true),
	requireApprovalForDestructiveGit: z.boolean().default(true),
	requireApprovalForExternalMcp: z.boolean().default(true),
	requireApprovalForSecretsAccess: z.boolean().default(true),
	requireApprovalBeforeCompletion: z.boolean().default(false),
	customApprovalTriggers: z.array(z.string()).default([]),
});
export type AgentApprovalRequirements = z.infer<typeof AgentApprovalRequirementsSchema>;

export const AgentDefinitionSchema = z.object({
	id: z.string().min(1),
	userId: z.string().optional(),
	roleId: AgentRoleIdSchema,
	isCustom: z.boolean().default(false),
	name: z.string().min(1).max(120),
	description: z.string().max(1000),
	systemInstructions: z.string().min(1),
	modelRequirements: AgentModelRequirementsSchema,
	harnessPreference: HarnessTypeSchema,
	fallbackHarnesses: z.array(HarnessTypeSchema).default([]),
	allowedTools: z.array(z.string()),
	mcpServerAllowlist: z.array(z.string()).default([]),
	workspacePermissions: WorkspacePermissionLevelSchema,
	maxExecutionSteps: z.number().int().positive().max(500).default(40),
	tokenBudget: z.number().int().positive().default(120000),
	retryBudget: z.number().int().nonnegative().max(10).default(3),
	inputSchemaJson: z.record(z.string(), z.unknown()).default({}),
	outputSchemaJson: z.record(z.string(), z.unknown()).default({}),
	approvalRequirements: AgentApprovalRequirementsSchema,
	enabled: z.boolean().default(true),
	version: z.number().int().positive().default(1),
	createdAt: z.string().min(1),
	updatedAt: z.string().min(1),
});
export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;

export const TeamCoordinationModeSchema = z.enum([
	'sequential',
	'dag_parallel',
	'hierarchical',
	'review_loop',
]);
export type TeamCoordinationMode = z.infer<typeof TeamCoordinationModeSchema>;

export const AgentTeamMemberSchema = z.object({
	agentId: z.string().min(1),
	roleId: AgentRoleIdSchema,
	isLead: z.boolean().default(false),
	order: z.number().int().nonnegative().default(0),
	parallelGroup: z.string().optional(),
});
export type AgentTeamMember = z.infer<typeof AgentTeamMemberSchema>;

export const AgentTeamDefinitionSchema = z.object({
	id: z.string().min(1),
	userId: z.string().min(1),
	name: z.string().min(1).max(120),
	description: z.string().max(1000).default(''),
	members: z.array(AgentTeamMemberSchema).min(1),
	coordinationMode: TeamCoordinationModeSchema.default('dag_parallel'),
	maxConcurrentAgents: z.number().int().positive().max(20).default(4),
	defaultHarness: HarnessTypeSchema.default('cloudflare_think'),
	isDefault: z.boolean().default(false),
	createdAt: z.string().min(1),
	updatedAt: z.string().min(1),
});
export type AgentTeamDefinition = z.infer<typeof AgentTeamDefinitionSchema>;

export const AgentSessionStatusSchema = z.enum([
	'idle',
	'initializing',
	'running',
	'waiting_for_quota',
	'waiting_for_compute',
	'waiting_for_approval',
	'paused',
	'completed',
	'failed',
	'cancelled',
]);
export type AgentSessionStatus = z.infer<typeof AgentSessionStatusSchema>;

export const AgentSessionStateSchema = z.object({
	id: z.string().min(1),
	userId: z.string().min(1),
	projectId: z.string().min(1),
	taskId: z.string().optional(),
	agentId: z.string().min(1),
	roleId: AgentRoleIdSchema,
	harness: HarnessTypeSchema,
	status: AgentSessionStatusSchema,
	currentStep: z.number().int().nonnegative().default(0),
	maxSteps: z.number().int().positive(),
	tokensUsed: z.number().int().nonnegative().default(0),
	tokenBudget: z.number().int().positive(),
	retriesUsed: z.number().int().nonnegative().default(0),
	retryBudget: z.number().int().nonnegative(),
	activeProviderId: InferenceProviderIdSchema.optional(),
	activeModelId: z.string().optional(),
	checkpointId: z.string().optional(),
	durableObjectId: z.string().optional(),
	sandboxSessionId: z.string().optional(),
	lastError: z.string().optional(),
	startedAt: z.string().min(1),
	lastHeartbeatAt: z.string().min(1),
	completedAt: z.string().optional(),
});
export type AgentSessionState = z.infer<typeof AgentSessionStateSchema>;

export const AgentCheckpointSchema = z.object({
	id: z.string().min(1),
	sessionId: z.string().min(1),
	taskId: z.string().optional(),
	stepNumber: z.number().int().nonnegative(),
	harness: HarnessTypeSchema,
	stateDigest: z.string().min(1),
	summary: z.string(),
	pendingToolCallId: z.string().optional(),
	workspaceGitSha: z.string().optional(),
	resumable: z.boolean().default(true),
	payloadJson: z.record(z.string(), z.unknown()).default({}),
	createdAt: z.string().min(1),
});
export type AgentCheckpoint = z.infer<typeof AgentCheckpointSchema>;

export const AgentActivityEventTypeSchema = z.enum([
	'session_started',
	'step_started',
	'thought',
	'tool_call',
	'tool_result',
	'inference_request',
	'inference_fallback',
	'checkpoint_saved',
	'approval_requested',
	'approval_resolved',
	'file_changed',
	'command_executed',
	'verification_ran',
	'error',
	'session_completed',
]);
export type AgentActivityEventType = z.infer<typeof AgentActivityEventTypeSchema>;

export const AgentActivityEventSchema = z.object({
	id: z.string().min(1),
	sessionId: z.string().min(1),
	projectId: z.string().min(1),
	taskId: z.string().optional(),
	agentId: z.string().min(1),
	roleId: AgentRoleIdSchema,
	type: AgentActivityEventTypeSchema,
	message: z.string(),
	metadata: z.record(z.string(), z.unknown()).optional(),
	createdAt: z.string().min(1),
});
export type AgentActivityEvent = z.infer<typeof AgentActivityEventSchema>;
