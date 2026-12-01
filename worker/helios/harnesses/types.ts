import type {
	AgentActivityEvent,
	AgentCheckpoint,
	AgentDefinition,
	AgentRoleId,
	AgentSessionState,
	HarnessType,
} from '../../../shared/helios/agents';
import type {
	CommandExecutionRequest,
	CommandExecutionResult,
	ExecutionProviderId,
	SandboxSession,
	WorkspaceSpec,
} from '../../../shared/helios/execution';
import type {
	InferenceMessage,
	InferenceRequest,
	InferenceResponse,
	InferenceStreamChunk,
	InferenceToolCall,
	InferenceToolDefinition,
} from '../../../shared/helios/intelligence';
import type { ApprovalActionType, ApprovalRequest, ApprovalRiskLevel } from '../../../shared/helios/orchestration';

/**
 * Helios Standardized Agent Harness Contracts
 *
 * Defines the harness execution interface shared by:
 *   1. `CloudflareThinkHarness` (`cloudflare_think`)
 *   2. `PiDurableHarness` + `HeliosPiAgentDO` (`pi_durable`)
 *   3. `OpenCodeSandboxHarness` (`opencode_sandbox`)
 *
 * Decouples all harnesses from the Intelligence Router and Sandbox Manager
 * through `InferenceDelegate` and `SandboxDelegate` so there are zero circular
 * imports and 100% of inference routes through Helios's zero-cost router.
 */

export interface InferenceDelegate {
	infer(request: InferenceRequest): Promise<InferenceResponse>;
	stream?(request: InferenceRequest): AsyncIterable<InferenceStreamChunk>;
}

export interface SandboxDelegate {
	readonly providerId: ExecutionProviderId;
	readonly runtimeEnvironment?: 'linux_sandbox' | 'cloudflare_worker';
	createWorkspace?(spec: WorkspaceSpec): Promise<SandboxSession>;
	writeFile(sandboxSessionId: string, filePath: string, content: string): Promise<void>;
	readFile?(sandboxSessionId: string, filePath: string): Promise<string>;
	executeCommand(request: CommandExecutionRequest): Promise<CommandExecutionResult>;
	terminateSession?(sandboxSessionId: string, reason?: string): Promise<void>;
}

export interface HarnessToolInvocation {
	sessionId: string;
	projectId: string;
	taskId?: string;
	agentId: string;
	roleId: AgentRoleId;
	toolCallId: string;
	toolName: string;
	argumentsJson: string;
	parsedArguments: Record<string, unknown>;
}

export interface HarnessToolExecutionResult {
	toolCallId: string;
	toolName: string;
	success: boolean;
	output: string;
	metadata?: Record<string, unknown>;
	errorMessage?: string;
	changedFiles?: string[];
}

export interface ToolExecutorDelegate {
	executeTool(invocation: HarnessToolInvocation): Promise<HarnessToolExecutionResult>;
}

export interface BeforeToolApprovalDecision {
	decision: 'allow' | 'require_approval' | 'deny';
	reason: string;
	actionType?: ApprovalActionType;
	riskLevel?: ApprovalRiskLevel;
}

export type BeforeToolHook = (
	invocation: HarnessToolInvocation,
	agent: AgentDefinition,
) => Promise<BeforeToolApprovalDecision> | BeforeToolApprovalDecision;

export interface HarnessStartSessionRequest {
	sessionId?: string;
	userId: string;
	projectId: string;
	taskId?: string;
	agent: AgentDefinition;
	initialPrompt?: string;
	initialMessages?: InferenceMessage[];
	availableTools?: InferenceToolDefinition[];
	sandboxSessionId?: string;
	restartLimit?: number;
	metadata?: Record<string, unknown>;
}

export interface HarnessRunStepRequest {
	sessionId: string;
	operationId?: string;
	userPrompt?: string;
	additionalMessages?: InferenceMessage[];
	tools?: InferenceToolDefinition[];
	nonReplayableSideEffects?: boolean;
	metadata?: Record<string, unknown>;
}

export interface HarnessStepResult {
	session: AgentSessionState;
	stepNumber: number;
	operationId: string;
	idempotentReplay: boolean;
	assistantContent: string;
	toolCallsExecuted: HarnessToolExecutionResult[];
	pendingApproval?: ApprovalRequest;
	pausedForApproval: boolean;
	pausedForQuota: boolean;
	pausedForCompute: boolean;
	checkpoint?: AgentCheckpoint;
	usage: {
		promptTokens: number;
		completionTokens: number;
		totalTokens: number;
	};
	providerId?: InferenceResponse['providerId'];
	modelId?: string;
	finished: boolean;
}

export interface HarnessApprovalResolution {
	approvalId: string;
	approved: boolean;
	decidedBy: string;
	comment?: string;
}

export interface HarnessResumeRequest {
	sessionId: string;
	checkpointId?: string;
	approvalResolution?: HarnessApprovalResolution;
	reason?: string;
	isCrashRecovery?: boolean;
}

export interface HarnessCompactContextRequest {
	sessionId: string;
	maxRetainedMessages?: number;
	summaryOverride?: string;
}

export interface HarnessCompactionResult {
	sessionId: string;
	archivedMessageCount: number;
	retainedMessageCount: number;
	summaryMessage: string;
	checkpointId: string;
	nonDestructive: true;
	compactedAt: string;
}

export interface HarnessHandoffRequest {
	sessionId: string;
	toAgentId: string;
	toRoleId: AgentRoleId;
	objective: string;
	artifacts?: Record<string, unknown>;
	changedFiles?: string[];
}

export interface HarnessHandoffPacket {
	handoffId: string;
	fromSessionId: string;
	fromAgentId: string;
	fromRoleId: AgentRoleId;
	toAgentId: string;
	toRoleId: AgentRoleId;
	projectId: string;
	taskId?: string;
	objective: string;
	summary: string;
	checkpointId: string;
	changedFiles: string[];
	artifacts: Record<string, unknown>;
	createdAt: string;
}

export interface HarnessGetEventsOptions {
	limit?: number;
	afterEventId?: string;
}

export interface AgentHarness {
	readonly harnessType: HarnessType;
	startSession(request: HarnessStartSessionRequest): Promise<AgentSessionState>;
	runStep(request: HarnessRunStepRequest): Promise<HarnessStepResult>;
	checkpoint(sessionId: string, reason?: string): Promise<AgentCheckpoint>;
	resume(request: HarnessResumeRequest): Promise<AgentSessionState>;
	cancel(sessionId: string, reason?: string): Promise<AgentSessionState>;
	compactContext(request: HarnessCompactContextRequest): Promise<HarnessCompactionResult>;
	handoff(request: HarnessHandoffRequest): Promise<HarnessHandoffPacket>;
	getEvents(sessionId: string, options?: HarnessGetEventsOptions): Promise<AgentActivityEvent[]>;
	getSession(sessionId: string): Promise<AgentSessionState | null>;
}

export class HarnessQuotaExhaustedError extends Error {
	readonly retryAfterIso?: string;
	readonly providerId?: string;

	constructor(message: string, options?: { retryAfterIso?: string; providerId?: string }) {
		super(message);
		this.name = 'HarnessQuotaExhaustedError';
		this.retryAfterIso = options?.retryAfterIso;
		this.providerId = options?.providerId;
	}
}

export class HarnessComputeUnavailableError extends Error {
	readonly retryAfterIso?: string;
	readonly providerId?: string;

	constructor(message: string, options?: { retryAfterIso?: string; providerId?: string }) {
		super(message);
		this.name = 'HarnessComputeUnavailableError';
		this.retryAfterIso = options?.retryAfterIso;
		this.providerId = options?.providerId;
	}
}

export class HarnessRuntimeRestrictionError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = 'HarnessRuntimeRestrictionError';
		this.code = code;
	}
}

export const DEFAULT_APPROVAL_TOOL_PATTERNS: ReadonlyArray<{
	pattern: RegExp;
	actionType: ApprovalActionType;
	riskLevel: ApprovalRiskLevel;
	requirementKey:
		| 'requireApprovalForDeploy'
		| 'requireApprovalForDestructiveGit'
		| 'requireApprovalForExternalMcp'
		| 'requireApprovalForSecretsAccess';
}> = [
	{
		pattern: /(deploy|wrangler_deploy|publish_release)/i,
		actionType: 'deploy_production',
		riskLevel: 'high',
		requirementKey: 'requireApprovalForDeploy',
	},
	{
		pattern: /(git_force_push|git_reset_hard|delete_branch|drop_table|rm_rf|destructive)/i,
		actionType: 'destructive_command',
		riskLevel: 'critical',
		requirementKey: 'requireApprovalForDestructiveGit',
	},
	{
		pattern: /^mcp:/i,
		actionType: 'external_mcp_tool',
		riskLevel: 'medium',
		requirementKey: 'requireApprovalForExternalMcp',
	},
	{
		pattern: /(secret|credential|vault|token_read)/i,
		actionType: 'secret_access',
		riskLevel: 'high',
		requirementKey: 'requireApprovalForSecretsAccess',
	},
];

export function evaluateDefaultBeforeToolPolicy(
	invocation: HarnessToolInvocation,
	agent: AgentDefinition,
): BeforeToolApprovalDecision {
	const customMatches = agent.approvalRequirements.customApprovalTriggers.some(
		(trigger) => invocation.toolName.toLowerCase().includes(trigger.toLowerCase()),
	);
	if (customMatches) {
		return {
			decision: 'require_approval',
			reason: `Tool "${invocation.toolName}" matches custom approval trigger for agent "${agent.name}".`,
			actionType: 'custom',
			riskLevel: 'high',
		};
	}

	for (const rule of DEFAULT_APPROVAL_TOOL_PATTERNS) {
		if (rule.pattern.test(invocation.toolName) && agent.approvalRequirements[rule.requirementKey]) {
			return {
				decision: 'require_approval',
				reason: `Tool "${invocation.toolName}" requires human approval (${rule.requirementKey}).`,
				actionType: rule.actionType,
				riskLevel: rule.riskLevel,
			};
		}
	}

	if (agent.allowedTools.length > 0 && !agent.allowedTools.includes(invocation.toolName)) {
		return {
			decision: 'deny',
			reason: `Tool "${invocation.toolName}" is not in allowedTools for role "${agent.roleId}".`,
		};
	}

	return {
		decision: 'allow',
		reason: 'Tool permitted by agent policy.',
	};
}

export function safeParseToolArguments(argumentsJson: string): Record<string, unknown> {
	if (!argumentsJson.trim()) return {};
	try {
		const parsed: unknown = JSON.parse(argumentsJson);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return { value: parsed };
	} catch {
		return { rawArguments: argumentsJson };
	}
}

export function computeStateDigest(input: unknown): string {
	const serialized = JSON.stringify(input);
	let hash = 0x811c9dc5;
	for (let i = 0; i < serialized.length; i++) {
		hash ^= serialized.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return `fnv1a-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function extractToolCallSummary(toolCalls: readonly InferenceToolCall[] | undefined): string {
	if (!toolCalls || toolCalls.length === 0) return 'no-tools';
	return toolCalls.map((call) => call.function.name).join(', ');
}
