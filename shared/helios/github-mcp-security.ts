import { z } from 'zod';
import { AgentRoleIdSchema } from './agents';

/**
 * Helios GitHub, MCP & Security Governance Contracts
 *
 * Covers GitHub repository/branch/commit/PR/issue/workflow/webhook contracts,
 * Model Context Protocol (MCP) server registry & per-agent allowlists,
 * security audit records, secret redaction reports, and data governance policies.
 */

// ========================================
// GITHUB CONTRACTS
// ========================================

export const GitHubVisibilitySchema = z.enum(['public', 'private', 'internal']);
export type GitHubVisibility = z.infer<typeof GitHubVisibilitySchema>;

export const GitHubRepositoryRefSchema = z.object({
	owner: z.string().min(1),
	name: z.string().min(1),
	fullName: z.string().min(1),
	defaultBranch: z.string().min(1).default('main'),
	visibility: GitHubVisibilitySchema.default('private'),
	htmlUrl: z.string().url(),
	cloneUrl: z.string().url().optional(),
	installationId: z.number().int().positive().optional(),
	externalRepoId: z.number().int().positive().optional(),
	isArchived: z.boolean().default(false),
});
export type GitHubRepositoryRef = z.infer<typeof GitHubRepositoryRefSchema>;

export const GitHubBranchRefSchema = z.object({
	name: z.string().min(1),
	sha: z.string().min(1),
	protected: z.boolean().default(false),
	isDefault: z.boolean().default(false),
});
export type GitHubBranchRef = z.infer<typeof GitHubBranchRefSchema>;

export const GitHubCommitSummarySchema = z.object({
	sha: z.string().min(1),
	message: z.string(),
	authorName: z.string(),
	authorEmail: z.string().optional(),
	committedAt: z.string().min(1),
	htmlUrl: z.string().url().optional(),
	addedFiles: z.array(z.string()).default([]),
	modifiedFiles: z.array(z.string()).default([]),
	removedFiles: z.array(z.string()).default([]),
});
export type GitHubCommitSummary = z.infer<typeof GitHubCommitSummarySchema>;

export const GitHubPullRequestStateSchema = z.enum(['open', 'closed', 'merged', 'draft']);
export type GitHubPullRequestState = z.infer<typeof GitHubPullRequestStateSchema>;

export const GitHubPullRequestSummarySchema = z.object({
	number: z.number().int().positive(),
	title: z.string().min(1),
	body: z.string().default(''),
	state: GitHubPullRequestStateSchema,
	headBranch: z.string().min(1),
	baseBranch: z.string().min(1),
	headSha: z.string().min(1),
	htmlUrl: z.string().url(),
	authorLogin: z.string().min(1),
	labels: z.array(z.string()).default([]),
	mergeable: z.boolean().optional(),
	createdAt: z.string().min(1),
	updatedAt: z.string().min(1),
	mergedAt: z.string().optional(),
});
export type GitHubPullRequestSummary = z.infer<typeof GitHubPullRequestSummarySchema>;

export const GitHubIssueStateSchema = z.enum(['open', 'closed']);
export type GitHubIssueState = z.infer<typeof GitHubIssueStateSchema>;

export const GitHubIssueSummarySchema = z.object({
	number: z.number().int().positive(),
	title: z.string().min(1),
	body: z.string().default(''),
	state: GitHubIssueStateSchema,
	htmlUrl: z.string().url(),
	authorLogin: z.string().min(1),
	labels: z.array(z.string()).default([]),
	assignees: z.array(z.string()).default([]),
	createdAt: z.string().min(1),
	updatedAt: z.string().min(1),
});
export type GitHubIssueSummary = z.infer<typeof GitHubIssueSummarySchema>;

export const GitHubWorkflowRunStatusSchema = z.enum([
	'queued',
	'in_progress',
	'completed',
	'waiting',
	'requested',
	'pending',
]);
export type GitHubWorkflowRunStatus = z.infer<typeof GitHubWorkflowRunStatusSchema>;

export const GitHubWorkflowRunConclusionSchema = z.enum([
	'success',
	'failure',
	'neutral',
	'cancelled',
	'skipped',
	'timed_out',
	'action_required',
	'stale',
	'startup_failure',
]);
export type GitHubWorkflowRunConclusion = z.infer<typeof GitHubWorkflowRunConclusionSchema>;

export const GitHubWorkflowRunSummarySchema = z.object({
	id: z.number().int().positive(),
	name: z.string().min(1),
	workflowId: z.number().int().positive().optional(),
	headBranch: z.string().min(1),
	headSha: z.string().min(1),
	status: GitHubWorkflowRunStatusSchema,
	conclusion: GitHubWorkflowRunConclusionSchema.nullable().optional(),
	runnerOs: z.enum(['ubuntu', 'windows', 'macos']).optional(),
	billedMinutesMultiplier: z.number().int().positive().optional(),
	htmlUrl: z.string().url(),
	createdAt: z.string().min(1),
	updatedAt: z.string().min(1),
});
export type GitHubWorkflowRunSummary = z.infer<typeof GitHubWorkflowRunSummarySchema>;

export const GitHubWebhookEventTypeSchema = z.enum([
	'push',
	'pull_request',
	'pull_request_review',
	'issues',
	'issue_comment',
	'workflow_run',
	'check_suite',
	'check_run',
	'installation',
	'ping',
]);
export type GitHubWebhookEventType = z.infer<typeof GitHubWebhookEventTypeSchema>;

export const GitHubWebhookEventSchema = z.object({
	deliveryId: z.string().min(1),
	eventType: GitHubWebhookEventTypeSchema,
	action: z.string().optional(),
	repositoryFullName: z.string().min(1),
	senderLogin: z.string().optional(),
	installationId: z.number().int().positive().optional(),
	signatureVerified: z.boolean(),
	payload: z.record(z.string(), z.unknown()),
	receivedAt: z.string().min(1),
});
export type GitHubWebhookEvent = z.infer<typeof GitHubWebhookEventSchema>;

// ========================================
// MCP (MODEL CONTEXT PROTOCOL) CONTRACTS
// ========================================

export const McpTransportTypeSchema = z.enum([
	'streamable_http',
	'sse',
	'stdio_sandbox',
]);
export type McpTransportType = z.infer<typeof McpTransportTypeSchema>;

export const McpPermissionScopeSchema = z.enum([
	'read_only',
	'read_write',
	'execute',
	'network',
	'secrets_scoped',
]);
export type McpPermissionScope = z.infer<typeof McpPermissionScopeSchema>;

export const McpToolCapabilitySchema = z.object({
	name: z.string().min(1),
	description: z.string().default(''),
	inputSchema: z.record(z.string(), z.unknown()).default({}),
	readOnly: z.boolean().default(true),
	destructive: z.boolean().default(false),
	requiresApproval: z.boolean().default(false),
});
export type McpToolCapability = z.infer<typeof McpToolCapabilitySchema>;

export const McpServerStatusSchema = z.enum([
	'active',
	'disabled',
	'degraded',
	'error',
]);
export type McpServerStatus = z.infer<typeof McpServerStatusSchema>;

export const McpServerRegistrationSchema = z.object({
	id: z.string().min(1),
	userId: z.string().min(1),
	projectId: z.string().optional(),
	name: z.string().min(1).max(120),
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
	capabilities: z.array(McpToolCapabilitySchema).default([]),
	requiresApproval: z.boolean().default(true),
	freeOnlyApproved: z.boolean().default(true),
	timeoutMs: z.number().int().positive().max(120000).default(30000),
	status: McpServerStatusSchema.default('active'),
	lastHealthCheckAt: z.string().optional(),
	createdAt: z.string().min(1),
	updatedAt: z.string().min(1),
});
export type McpServerRegistration = z.infer<typeof McpServerRegistrationSchema>;

export const McpToolInvocationRecordSchema = z.object({
	id: z.string().min(1),
	serverId: z.string().min(1),
	projectId: z.string().optional(),
	taskId: z.string().optional(),
	agentId: z.string().min(1),
	roleId: AgentRoleIdSchema,
	toolName: z.string().min(1),
	approved: z.boolean(),
	approvalId: z.string().optional(),
	status: z.enum(['succeeded', 'failed', 'blocked', 'timed_out']),
	durationMs: z.number().nonnegative(),
	errorMessage: z.string().optional(),
	invokedAt: z.string().min(1),
});
export type McpToolInvocationRecord = z.infer<typeof McpToolInvocationRecordSchema>;

// ========================================
// SECURITY, REDACTION & DATA GOVERNANCE
// ========================================

export const AuditSeveritySchema = z.enum([
	'info',
	'low',
	'medium',
	'high',
	'critical',
]);
export type AuditSeverity = z.infer<typeof AuditSeveritySchema>;

export const SecurityAuditCategorySchema = z.enum([
	'cost_policy',
	'secret_redaction',
	'approval_gate',
	'mcp_access',
	'sandbox_command',
	'github_webhook',
	'deployment',
	'data_governance',
	'auth_access',
	'kill_switch',
]);
export type SecurityAuditCategory = z.infer<typeof SecurityAuditCategorySchema>;

export const SecurityAuditRecordSchema = z.object({
	id: z.string().min(1),
	userId: z.string().optional(),
	projectId: z.string().optional(),
	taskId: z.string().optional(),
	category: SecurityAuditCategorySchema,
	action: z.string().min(1),
	actorType: z.enum(['user', 'agent', 'system', 'webhook']),
	actorId: z.string().optional(),
	resourceType: z.string().min(1),
	resourceId: z.string().optional(),
	outcome: z.enum(['allowed', 'blocked', 'succeeded', 'failed', 'redacted']),
	severity: AuditSeveritySchema.default('info'),
	summary: z.string().min(1),
	metadata: z.record(z.string(), z.unknown()).default({}),
	ipAddress: z.string().optional(),
	createdAt: z.string().min(1),
});
export type SecurityAuditRecord = z.infer<typeof SecurityAuditRecordSchema>;

export const SecretRedactionMatchSchema = z.object({
	ruleId: z.string().min(1),
	secretType: z.string().min(1),
	fieldPath: z.string().optional(),
	lineNumber: z.number().int().positive().optional(),
	replacementToken: z.string().min(1),
	confidence: z.enum(['low', 'medium', 'high']).default('high'),
});
export type SecretRedactionMatch = z.infer<typeof SecretRedactionMatchSchema>;

export const SecretRedactionReportSchema = z.object({
	redacted: z.boolean(),
	matchCount: z.number().int().nonnegative(),
	matches: z.array(SecretRedactionMatchSchema).default([]),
	scannedBytes: z.number().int().nonnegative(),
	targetContext: z.enum(['prompt', 'tool_output', 'log', 'artifact', 'webhook', 'audit']),
	scannedAt: z.string().min(1),
});
export type SecretRedactionReport = z.infer<typeof SecretRedactionReportSchema>;

export const DataGovernancePolicySchema = z.object({
	allowEeaGemini: z.boolean().default(false),
	allowPrototypingProviders: z.boolean().default(false),
	confidentialRepo: z.boolean().default(false),
	allowedRegions: z.array(z.string().min(2)).default(['US', 'EU', 'GLOBAL']),
	redactSecretsBeforeInference: z.boolean().default(true),
	blockTrainingProvidersForPrivateRepos: z.boolean().default(true),
	requireSignedGitHubWebhooks: z.boolean().default(true),
	requireUserApprovalForDeploys: z.boolean().default(true),
	updatedAt: z.string().optional(),
});
export type DataGovernancePolicy = z.infer<typeof DataGovernancePolicySchema>;

export const DEFAULT_DATA_GOVERNANCE_POLICY: DataGovernancePolicy = {
	allowEeaGemini: false,
	allowPrototypingProviders: false,
	confidentialRepo: false,
	allowedRegions: ['US', 'EU', 'GLOBAL'],
	redactSecretsBeforeInference: true,
	blockTrainingProvidersForPrivateRepos: true,
	requireSignedGitHubWebhooks: true,
	requireUserApprovalForDeploys: true,
};
