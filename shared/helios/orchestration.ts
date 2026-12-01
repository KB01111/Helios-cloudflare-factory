import { z } from 'zod';
import { AgentRoleIdSchema, HarnessTypeSchema } from './agents';

/**
 * Helios Orchestration Plane Contracts
 *
 * Durable DAG task scheduling, all 19 SDLC stages, workflow audit events,
 * human approval gates, and mandatory verification evidence before completion.
 */

export const TASK_STATES = [
	'DRAFT',
	'READY',
	'QUEUED',
	'RUNNING',
	'WAITING_FOR_QUOTA',
	'WAITING_FOR_COMPUTE',
	'WAITING_FOR_APPROVAL',
	'VERIFYING',
	'COMPLETED',
	'FAILED',
	'CANCELLED',
] as const;

export const TaskStateSchema = z.enum(TASK_STATES);
export type TaskState = z.infer<typeof TaskStateSchema>;

export const SDLC_STAGES = [
	'intake',
	'requirements',
	'product_spec',
	'architecture',
	'data_modeling',
	'ui_ux_design',
	'task_decomposition',
	'workspace_provisioning',
	'implementation',
	'integration',
	'static_analysis',
	'build_verification',
	'automated_testing',
	'code_review',
	'security_audit',
	'preview_verification',
	'approval_gate',
	'deployment',
	'documentation_handoff',
] as const;

export const SdlcStageSchema = z.enum(SDLC_STAGES);
export type SdlcStage = z.infer<typeof SdlcStageSchema>;

export const VerificationCheckTypeSchema = z.enum([
	'build',
	'typecheck',
	'lint',
	'test',
	'review',
	'security',
]);
export type VerificationCheckType = z.infer<typeof VerificationCheckTypeSchema>;

export const VerificationCheckStatusSchema = z.enum([
	'passed',
	'failed',
	'skipped',
	'not_run',
	'blocked',
]);
export type VerificationCheckStatus = z.infer<typeof VerificationCheckStatusSchema>;

export const VerificationCheckResultSchema = z.object({
	checkType: VerificationCheckTypeSchema,
	status: VerificationCheckStatusSchema,
	summary: z.string(),
	command: z.string().optional(),
	exitCode: z.number().int().optional(),
	durationMs: z.number().nonnegative().optional(),
	totalCount: z.number().int().nonnegative().optional(),
	passedCount: z.number().int().nonnegative().optional(),
	failedCount: z.number().int().nonnegative().optional(),
	criticalFindingsCount: z.number().int().nonnegative().default(0),
	highFindingsCount: z.number().int().nonnegative().default(0),
	artifactRef: z.string().optional(),
	verifiedAt: z.string().optional(),
});
export type VerificationCheckResult = z.infer<typeof VerificationCheckResultSchema>;

export const VerificationEvidenceSchema = z.object({
	build: VerificationCheckResultSchema,
	typecheck: VerificationCheckResultSchema,
	lint: VerificationCheckResultSchema,
	test: VerificationCheckResultSchema,
	review: VerificationCheckResultSchema,
	security: VerificationCheckResultSchema,
	requiredChecks: z
		.array(VerificationCheckTypeSchema)
		.default(['build', 'typecheck', 'lint', 'test', 'review', 'security']),
	allRequiredPassed: z.boolean(),
	evidenceHash: z.string().optional(),
	verifiedAt: z.string().optional(),
});
export type VerificationEvidence = z.infer<typeof VerificationEvidenceSchema>;

export const TaskNodePositionSchema = z.object({
	x: z.number(),
	y: z.number(),
});
export type TaskNodePosition = z.infer<typeof TaskNodePositionSchema>;

export const TaskNodeSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	userId: z.string().min(1),
	parentTaskId: z.string().optional(),
	title: z.string().min(1).max(200),
	description: z.string().default(''),
	sdlcStage: SdlcStageSchema,
	state: TaskStateSchema.default('DRAFT'),
	priority: z.number().int().min(0).max(100).default(50),
	assignedAgentId: z.string().optional(),
	assignedRoleId: AgentRoleIdSchema.optional(),
	harness: HarnessTypeSchema.optional(),
	inputPayload: z.record(z.string(), z.unknown()).default({}),
	outputPayload: z.record(z.string(), z.unknown()).optional(),
	verificationEvidence: VerificationEvidenceSchema.optional(),
	retryCount: z.number().int().nonnegative().default(0),
	maxRetries: z.number().int().nonnegative().default(3),
	tokenBudget: z.number().int().positive().optional(),
	tokensUsed: z.number().int().nonnegative().default(0),
	waitingReason: z.string().optional(),
	resumeAfter: z.string().optional(),
	errorMessage: z.string().optional(),
	position: TaskNodePositionSchema.optional(),
	startedAt: z.string().optional(),
	completedAt: z.string().optional(),
	createdAt: z.string().min(1),
	updatedAt: z.string().min(1),
});
export type TaskNode = z.infer<typeof TaskNodeSchema>;

export const TaskDependencyTypeSchema = z.enum([
	'finish_to_start',
	'soft_context',
	'approval_gate',
	'artifact_handoff',
]);
export type TaskDependencyType = z.infer<typeof TaskDependencyTypeSchema>;

export const TaskDependencySchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	taskId: z.string().min(1),
	dependsOnTaskId: z.string().min(1),
	dependencyType: TaskDependencyTypeSchema.default('finish_to_start'),
	createdAt: z.string().min(1),
});
export type TaskDependency = z.infer<typeof TaskDependencySchema>;

export const TaskGraphStatusSchema = z.enum([
	'idle',
	'running',
	'paused',
	'waiting',
	'completed',
	'failed',
	'cancelled',
]);
export type TaskGraphStatus = z.infer<typeof TaskGraphStatusSchema>;

export const TaskGraphSchema = z.object({
	projectId: z.string().min(1),
	userId: z.string().min(1),
	version: z.number().int().positive().default(1),
	nodes: z.array(TaskNodeSchema),
	dependencies: z.array(TaskDependencySchema),
	currentStage: SdlcStageSchema,
	overallStatus: TaskGraphStatusSchema,
	updatedAt: z.string().min(1),
});
export type TaskGraph = z.infer<typeof TaskGraphSchema>;

export const WorkflowEventActorTypeSchema = z.enum([
	'system',
	'agent',
	'user',
	'webhook',
	'scheduler',
]);
export type WorkflowEventActorType = z.infer<typeof WorkflowEventActorTypeSchema>;

export const WorkflowEventSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	userId: z.string().min(1),
	taskId: z.string().optional(),
	sessionId: z.string().optional(),
	workflowInstanceId: z.string().optional(),
	eventType: z.string().min(1),
	actorType: WorkflowEventActorTypeSchema,
	actorId: z.string().optional(),
	fromState: TaskStateSchema.optional(),
	toState: TaskStateSchema.optional(),
	payload: z.record(z.string(), z.unknown()).default({}),
	createdAt: z.string().min(1),
});
export type WorkflowEvent = z.infer<typeof WorkflowEventSchema>;

export const ApprovalActionTypeSchema = z.enum([
	'deploy_production',
	'merge_pr',
	'push_branch',
	'destructive_command',
	'paid_override',
	'external_mcp_tool',
	'secret_access',
	'stage_gate',
	'custom',
]);
export type ApprovalActionType = z.infer<typeof ApprovalActionTypeSchema>;

export const ApprovalStatusSchema = z.enum([
	'pending',
	'approved',
	'rejected',
	'expired',
	'cancelled',
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalRiskLevelSchema = z.enum([
	'low',
	'medium',
	'high',
	'critical',
]);
export type ApprovalRiskLevel = z.infer<typeof ApprovalRiskLevelSchema>;

export const ApprovalRequestSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	userId: z.string().min(1),
	taskId: z.string().optional(),
	sessionId: z.string().optional(),
	actionType: ApprovalActionTypeSchema,
	title: z.string().min(1).max(200),
	description: z.string(),
	requestedBy: z.string().min(1),
	status: ApprovalStatusSchema.default('pending'),
	riskLevel: ApprovalRiskLevelSchema.default('medium'),
	diffSummary: z.string().optional(),
	payload: z.record(z.string(), z.unknown()).default({}),
	decidedBy: z.string().optional(),
	decisionComment: z.string().optional(),
	expiresAt: z.string().optional(),
	decidedAt: z.string().optional(),
	createdAt: z.string().min(1),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;
