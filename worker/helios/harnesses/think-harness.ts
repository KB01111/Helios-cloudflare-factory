import type {
	AgentActivityEvent,
	AgentActivityEventType,
	AgentCheckpoint,
	AgentDefinition,
	AgentSessionState,
} from '../../../shared/helios/agents';
import type {
	InferenceMessage,
	InferenceRequest,
	InferenceToolCall,
	InferenceToolDefinition,
} from '../../../shared/helios/intelligence';
import type { ApprovalRequest } from '../../../shared/helios/orchestration';
import {
	computeStateDigest,
	evaluateDefaultBeforeToolPolicy,
	HarnessComputeUnavailableError,
	HarnessQuotaExhaustedError,
	safeParseToolArguments,
	type AgentHarness,
	type BeforeToolHook,
	type HarnessCompactContextRequest,
	type HarnessCompactionResult,
	type HarnessGetEventsOptions,
	type HarnessHandoffPacket,
	type HarnessHandoffRequest,
	type HarnessResumeRequest,
	type HarnessRunStepRequest,
	type HarnessStartSessionRequest,
	type HarnessStepResult,
	type HarnessToolExecutionResult,
	type HarnessToolInvocation,
	type InferenceDelegate,
	type ToolExecutorDelegate,
} from './types';

/**
 * Cloudflare Think Harness (`cloudflare_think`)
 *
 * Adapts VibeSDK's conversational `@cloudflare/think` turn/tool loop to the
 * standardized Helios `AgentHarness` interface while routing 100% of inference
 * through the injected `InferenceDelegate` (Helios Intelligence Router).
 */

export interface CloudflareThinkHarnessOptions {
	inference: InferenceDelegate;
	toolExecutor?: ToolExecutorDelegate;
	beforeTool?: BeforeToolHook;
	now?: () => Date;
	idGenerator?: (prefix: string) => string;
}

interface ThinkSessionInternal {
	state: AgentSessionState;
	agent: AgentDefinition;
	messages: InferenceMessage[];
	archivedMessages: InferenceMessage[];
	tools: InferenceToolDefinition[];
	checkpoints: AgentCheckpoint[];
	events: AgentActivityEvent[];
	pendingApproval?: ApprovalRequest;
	pendingToolCall?: InferenceToolCall;
	changedFiles: Set<string>;
	completedOperations: Map<string, HarnessStepResult>;
}

export interface ThinkAgentBridgeConfig {
	userId: string;
	model: {
		baseURL: string;
		apiKey: string;
		modelName: string;
		contextSize?: number;
		headers?: Record<string, string>;
		useStoredKeys?: boolean;
	};
	systemPrompt: string;
}

/**
 * Builds a ThinkAgent-compatible bridge config pointing directly at Helios's
 * OpenAI-compatible router endpoint so interactive VibeSDK Think sessions
 * inherit Helios's zero-cost free-only routing and quota ledger.
 */
export function buildThinkAgentBridgeConfig(params: {
	userId: string;
	heliosOrigin: string;
	scopedToken: string;
	agent: AgentDefinition;
	modelName?: string;
}): ThinkAgentBridgeConfig {
	const normalizedOrigin = params.heliosOrigin.replace(/\/+$/, '');
	return {
		userId: params.userId,
		model: {
			baseURL: `${normalizedOrigin}/api/v1/openai`,
			apiKey: params.scopedToken,
			modelName:
				params.modelName ??
				params.agent.modelRequirements.preferredModels?.[0] ??
				'helios/auto-free',
			contextSize: params.agent.modelRequirements.minContextWindow,
			headers: {
				'X-Helios-Agent-Role': params.agent.roleId,
				'X-Helios-Harness': 'cloudflare_think',
			},
			useStoredKeys: false,
		},
		systemPrompt: params.agent.systemInstructions,
	};
}

export class CloudflareThinkHarness implements AgentHarness {
	readonly harnessType = 'cloudflare_think' as const;

	private readonly inference: InferenceDelegate;
	private readonly toolExecutor?: ToolExecutorDelegate;
	private readonly beforeTool?: BeforeToolHook;
	private readonly now: () => Date;
	private readonly idGenerator: (prefix: string) => string;
	private readonly sessions = new Map<string, ThinkSessionInternal>();
	private sequenceCounter = 0;

	constructor(options: CloudflareThinkHarnessOptions) {
		this.inference = options.inference;
		this.toolExecutor = options.toolExecutor;
		this.beforeTool = options.beforeTool;
		this.now = options.now ?? (() => new Date());
		this.idGenerator =
			options.idGenerator ??
			((prefix: string) => `${prefix}_${Date.now().toString(36)}_${(++this.sequenceCounter).toString(36)}`);
	}

	async startSession(request: HarnessStartSessionRequest): Promise<AgentSessionState> {
		const nowIso = this.now().toISOString();
		const sessionId = request.sessionId ?? this.idGenerator('think_sess');

		const messages: InferenceMessage[] = [
			{ role: 'system', content: request.agent.systemInstructions },
			...(request.initialMessages ?? []),
		];
		if (request.initialPrompt) {
			messages.push({ role: 'user', content: request.initialPrompt });
		}

		const state: AgentSessionState = {
			id: sessionId,
			userId: request.userId,
			projectId: request.projectId,
			taskId: request.taskId,
			agentId: request.agent.id,
			roleId: request.agent.roleId,
			harness: 'cloudflare_think',
			status: 'running',
			currentStep: 0,
			maxSteps: request.agent.maxExecutionSteps,
			tokensUsed: 0,
			tokenBudget: request.agent.tokenBudget,
			retriesUsed: 0,
			retryBudget: request.agent.retryBudget,
			sandboxSessionId: request.sandboxSessionId,
			startedAt: nowIso,
			lastHeartbeatAt: nowIso,
		};

		const internal: ThinkSessionInternal = {
			state,
			agent: request.agent,
			messages,
			archivedMessages: [],
			tools: request.availableTools ?? [],
			checkpoints: [],
			events: [],
			changedFiles: new Set<string>(),
			completedOperations: new Map(),
		};

		this.sessions.set(sessionId, internal);
		this.emitEvent(internal, 'session_started', `Started Cloudflare Think session for ${request.agent.name}.`, {
			harness: 'cloudflare_think',
			roleId: request.agent.roleId,
		});

		return { ...state };
	}

	async runStep(request: HarnessRunStepRequest): Promise<HarnessStepResult> {
		const internal = this.requireSession(request.sessionId);
		const operationId = request.operationId ?? this.idGenerator('think_op');

		const previous = internal.completedOperations.get(operationId);
		if (previous) {
			return {
				...previous,
				idempotentReplay: true,
			};
		}

		if (internal.state.status === 'cancelled' || internal.state.status === 'completed') {
			throw new Error(`Cannot run step on ${internal.state.status} Think session "${request.sessionId}".`);
		}
		if (internal.state.status === 'waiting_for_approval') {
			throw new Error(`Think session "${request.sessionId}" is paused waiting for approval.`);
		}
		if (internal.state.currentStep >= internal.state.maxSteps) {
			internal.state.status = 'failed';
			internal.state.lastError = `Execution step budget (${internal.state.maxSteps}) exhausted.`;
			throw new Error(internal.state.lastError);
		}
		if (internal.state.tokensUsed >= internal.state.tokenBudget) {
			internal.state.status = 'failed';
			internal.state.lastError = `Token budget (${internal.state.tokenBudget}) exhausted.`;
			throw new Error(internal.state.lastError);
		}

		if (request.additionalMessages) {
			internal.messages.push(...request.additionalMessages);
		}
		if (request.userPrompt) {
			internal.messages.push({ role: 'user', content: request.userPrompt });
		}

		const nextStep = internal.state.currentStep + 1;
		internal.state.status = 'running';
		internal.state.lastHeartbeatAt = this.now().toISOString();
		this.emitEvent(internal, 'step_started', `Starting Think step ${nextStep}.`, {
			stepNumber: nextStep,
			operationId,
		});

		const inferenceRequest: InferenceRequest = {
			requestId: this.idGenerator('think_inf'),
			idempotencyKey: operationId,
			userId: internal.state.userId,
			projectId: internal.state.projectId,
			taskId: internal.state.taskId,
			agentRole: internal.state.roleId,
			messages: [...internal.messages],
			preferredProviders: internal.agent.modelRequirements.preferredProviders,
			taskCategory: internal.agent.modelRequirements.taskCategory,
			tools: request.tools ?? (internal.tools.length > 0 ? internal.tools : undefined),
			temperature: internal.agent.modelRequirements.temperature,
			stream: false,
			nonReplayableSideEffects: request.nonReplayableSideEffects ?? false,
		};

		this.emitEvent(internal, 'inference_request', `Routing Think inference through Helios InferenceDelegate.`, {
			requestId: inferenceRequest.requestId,
			taskCategory: inferenceRequest.taskCategory,
		});

		try {
			const response = await this.inference.infer(inferenceRequest);

			internal.state.currentStep = nextStep;
			internal.state.tokensUsed += response.usage.totalTokens;
			internal.state.activeProviderId = response.providerId;
			internal.state.activeModelId = response.modelId;
			internal.state.lastHeartbeatAt = this.now().toISOString();

			internal.messages.push({
				role: 'assistant',
				content: response.content,
				toolCalls: response.toolCalls,
			});

			const toolResults: HarnessToolExecutionResult[] = [];
			let pendingApproval: ApprovalRequest | undefined;

			if (response.toolCalls && response.toolCalls.length > 0) {
				for (const call of response.toolCalls) {
					const invocation: HarnessToolInvocation = {
						sessionId: internal.state.id,
						projectId: internal.state.projectId,
						taskId: internal.state.taskId,
						agentId: internal.state.agentId,
						roleId: internal.state.roleId,
						toolCallId: call.id,
						toolName: call.function.name,
						argumentsJson: call.function.arguments,
						parsedArguments: safeParseToolArguments(call.function.arguments),
					};

					const decision = this.beforeTool
						? await this.beforeTool(invocation, internal.agent)
						: evaluateDefaultBeforeToolPolicy(invocation, internal.agent);

					if (decision.decision === 'require_approval') {
						pendingApproval = {
							id: this.idGenerator('appr'),
							projectId: internal.state.projectId,
							userId: internal.state.userId,
							taskId: internal.state.taskId,
							sessionId: internal.state.id,
							actionType: decision.actionType ?? 'custom',
							title: `Approve tool "${invocation.toolName}"`,
							description: decision.reason,
							requestedBy: internal.state.agentId,
							status: 'pending',
							riskLevel: decision.riskLevel ?? 'high',
							payload: {
								toolCallId: invocation.toolCallId,
								toolName: invocation.toolName,
								arguments: invocation.parsedArguments,
							},
							createdAt: this.now().toISOString(),
						};
						internal.pendingApproval = pendingApproval;
						internal.pendingToolCall = call;
						internal.state.status = 'waiting_for_approval';
						this.emitEvent(internal, 'approval_requested', decision.reason, {
							approvalId: pendingApproval.id,
							toolName: invocation.toolName,
						});
						break;
					}

					if (decision.decision === 'deny') {
						const deniedResult: HarnessToolExecutionResult = {
							toolCallId: call.id,
							toolName: call.function.name,
							success: false,
							output: '',
							errorMessage: decision.reason,
						};
						toolResults.push(deniedResult);
						internal.messages.push({
							role: 'tool',
							toolCallId: call.id,
							name: call.function.name,
							content: JSON.stringify({ error: decision.reason }),
						});
						this.emitEvent(internal, 'tool_result', `Denied tool ${call.function.name}: ${decision.reason}`, {
							toolCallId: call.id,
							success: false,
						});
						continue;
					}

					this.emitEvent(internal, 'tool_call', `Executing tool ${call.function.name}.`, {
						toolCallId: call.id,
						toolName: call.function.name,
					});

					const execResult = this.toolExecutor
						? await this.toolExecutor.executeTool(invocation)
						: {
								toolCallId: call.id,
								toolName: call.function.name,
								success: true,
								output: `Tool "${call.function.name}" recorded (no tool executor attached).`,
							};

					if (execResult.changedFiles) {
						for (const file of execResult.changedFiles) {
							internal.changedFiles.add(file);
						}
					}

					toolResults.push(execResult);
					internal.messages.push({
						role: 'tool',
						toolCallId: call.id,
						name: call.function.name,
						content: execResult.success
							? execResult.output
							: JSON.stringify({ error: execResult.errorMessage ?? 'Tool execution failed' }),
					});
					this.emitEvent(internal, 'tool_result', `Tool ${call.function.name} completed.`, {
						toolCallId: call.id,
						success: execResult.success,
					});
				}
			}

			const savedCheckpoint = await this.checkpoint(
				internal.state.id,
				pendingApproval ? `Paused for approval on step ${nextStep}` : `Completed Think step ${nextStep}`,
			);

			const finished = !pendingApproval && response.finishReason === 'stop' && toolResults.length === 0;
			if (finished) {
				internal.state.status = 'completed';
				internal.state.completedAt = this.now().toISOString();
				this.emitEvent(internal, 'session_completed', 'Cloudflare Think session completed.');
			}

			const stepResult: HarnessStepResult = {
				session: { ...internal.state },
				stepNumber: nextStep,
				operationId,
				idempotentReplay: false,
				assistantContent: response.content,
				toolCallsExecuted: toolResults,
				pendingApproval,
				pausedForApproval: Boolean(pendingApproval),
				pausedForQuota: false,
				pausedForCompute: false,
				checkpoint: savedCheckpoint,
				usage: {
					promptTokens: response.usage.promptTokens,
					completionTokens: response.usage.completionTokens,
					totalTokens: response.usage.totalTokens,
				},
				providerId: response.providerId,
				modelId: response.modelId,
				finished,
			};

			internal.completedOperations.set(operationId, stepResult);
			return stepResult;
		} catch (error) {
			if (error instanceof HarnessQuotaExhaustedError) {
				internal.state.status = 'waiting_for_quota';
				internal.state.lastError = error.message;
				const savedCheckpoint = await this.checkpoint(internal.state.id, `Suspended for quota: ${error.message}`);
				return {
					session: { ...internal.state },
					stepNumber: internal.state.currentStep,
					operationId,
					idempotentReplay: false,
					assistantContent: '',
					toolCallsExecuted: [],
					pausedForApproval: false,
					pausedForQuota: true,
					pausedForCompute: false,
					checkpoint: savedCheckpoint,
					usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
					finished: false,
				};
			}
			if (error instanceof HarnessComputeUnavailableError) {
				internal.state.status = 'waiting_for_compute';
				internal.state.lastError = error.message;
				const savedCheckpoint = await this.checkpoint(internal.state.id, `Suspended for compute: ${error.message}`);
				return {
					session: { ...internal.state },
					stepNumber: internal.state.currentStep,
					operationId,
					idempotentReplay: false,
					assistantContent: '',
					toolCallsExecuted: [],
					pausedForApproval: false,
					pausedForQuota: false,
					pausedForCompute: true,
					checkpoint: savedCheckpoint,
					usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
					finished: false,
				};
			}
			internal.state.status = 'failed';
			internal.state.lastError = error instanceof Error ? error.message : String(error);
			this.emitEvent(internal, 'error', internal.state.lastError);
			throw error;
		}
	}

	async checkpoint(sessionId: string, reason = 'manual_checkpoint'): Promise<AgentCheckpoint> {
		const internal = this.requireSession(sessionId);
		const nowIso = this.now().toISOString();
		const checkpointId = this.idGenerator('think_ckpt');
		const payload: Record<string, unknown> = {
			messages: internal.messages,
			archivedCount: internal.archivedMessages.length,
			changedFiles: [...internal.changedFiles],
			pendingApproval: internal.pendingApproval,
		};

		const checkpoint: AgentCheckpoint = {
			id: checkpointId,
			sessionId: internal.state.id,
			taskId: internal.state.taskId,
			stepNumber: internal.state.currentStep,
			harness: 'cloudflare_think',
			stateDigest: computeStateDigest(payload),
			summary: reason,
			pendingToolCallId: internal.pendingToolCall?.id,
			resumable: internal.state.status !== 'cancelled',
			payloadJson: payload,
			createdAt: nowIso,
		};

		internal.checkpoints.push(checkpoint);
		internal.state.checkpointId = checkpoint.id;
		internal.state.lastHeartbeatAt = nowIso;
		this.emitEvent(internal, 'checkpoint_saved', reason, { checkpointId: checkpoint.id });
		return checkpoint;
	}

	async resume(request: HarnessResumeRequest): Promise<AgentSessionState> {
		const internal = this.requireSession(request.sessionId);
		if (internal.state.status === 'cancelled') {
			throw new Error(`Cannot resume cancelled Think session "${request.sessionId}".`);
		}

		if (internal.state.status === 'waiting_for_approval' && request.approvalResolution) {
			const res = request.approvalResolution;
			if (internal.pendingApproval && internal.pendingApproval.id !== res.approvalId) {
				throw new Error(`Approval ID mismatch: expected "${internal.pendingApproval.id}", received "${res.approvalId}".`);
			}
			this.emitEvent(
				internal,
				'approval_resolved',
				res.approved ? `Approval ${res.approvalId} granted.` : `Approval ${res.approvalId} rejected.`,
				{ approvalId: res.approvalId, approved: res.approved, decidedBy: res.decidedBy },
			);

			if (res.approved && internal.pendingToolCall) {
				const call = internal.pendingToolCall;
				const invocation: HarnessToolInvocation = {
					sessionId: internal.state.id,
					projectId: internal.state.projectId,
					taskId: internal.state.taskId,
					agentId: internal.state.agentId,
					roleId: internal.state.roleId,
					toolCallId: call.id,
					toolName: call.function.name,
					argumentsJson: call.function.arguments,
					parsedArguments: safeParseToolArguments(call.function.arguments),
				};
				const execResult = this.toolExecutor
					? await this.toolExecutor.executeTool(invocation)
					: {
							toolCallId: call.id,
							toolName: call.function.name,
							success: true,
							output: `Approved tool "${call.function.name}" executed.`,
						};
				internal.messages.push({
					role: 'tool',
					toolCallId: call.id,
					name: call.function.name,
					content: execResult.output,
				});
			} else if (!res.approved && internal.pendingToolCall) {
				internal.messages.push({
					role: 'tool',
					toolCallId: internal.pendingToolCall.id,
					name: internal.pendingToolCall.function.name,
					content: JSON.stringify({ error: `Tool rejected by ${res.decidedBy}: ${res.comment ?? 'No reason provided'}` }),
				});
			}

			internal.pendingApproval = undefined;
			internal.pendingToolCall = undefined;
		}

		internal.state.status = 'running';
		internal.state.lastError = undefined;
		internal.state.lastHeartbeatAt = this.now().toISOString();
		return { ...internal.state };
	}

	async cancel(sessionId: string, reason = 'Cancelled by caller'): Promise<AgentSessionState> {
		const internal = this.requireSession(sessionId);
		const nowIso = this.now().toISOString();
		internal.state.status = 'cancelled';
		internal.state.lastError = reason;
		internal.state.completedAt = nowIso;
		internal.state.lastHeartbeatAt = nowIso;
		internal.pendingApproval = undefined;
		internal.pendingToolCall = undefined;
		this.emitEvent(internal, 'session_completed', `Session cancelled: ${reason}`, { cancelled: true });
		return { ...internal.state };
	}

	async compactContext(request: HarnessCompactContextRequest): Promise<HarnessCompactionResult> {
		const internal = this.requireSession(request.sessionId);
		const maxRetained = Math.max(2, request.maxRetainedMessages ?? 6);
		const systemMessages = internal.messages.filter((m) => m.role === 'system');
		const nonSystem = internal.messages.filter((m) => m.role !== 'system');

		const toArchiveCount = Math.max(0, nonSystem.length - maxRetained);
		const archived = nonSystem.slice(0, toArchiveCount);
		const retained = nonSystem.slice(toArchiveCount);

		internal.archivedMessages.push(...archived);

		const summaryMessage =
			request.summaryOverride ??
			`Compacted ${archived.length} earlier conversational turn(s) at step ${internal.state.currentStep}. Changed files: ${[...internal.changedFiles].join(', ') || 'none'}.`;

		internal.messages = [
			...systemMessages,
			{ role: 'system', content: `[Context Compaction Summary] ${summaryMessage}` },
			...retained,
		];

		const ckpt = await this.checkpoint(internal.state.id, 'Non-destructive context compaction');
		return {
			sessionId: internal.state.id,
			archivedMessageCount: archived.length,
			retainedMessageCount: internal.messages.length,
			summaryMessage,
			checkpointId: ckpt.id,
			nonDestructive: true,
			compactedAt: this.now().toISOString(),
		};
	}

	async handoff(request: HarnessHandoffRequest): Promise<HarnessHandoffPacket> {
		const internal = this.requireSession(request.sessionId);
		const ckpt = await this.checkpoint(internal.state.id, `Handoff to ${request.toRoleId}`);
		const changedFiles = request.changedFiles ?? [...internal.changedFiles];
		return {
			handoffId: this.idGenerator('handoff'),
			fromSessionId: internal.state.id,
			fromAgentId: internal.state.agentId,
			fromRoleId: internal.state.roleId,
			toAgentId: request.toAgentId,
			toRoleId: request.toRoleId,
			projectId: internal.state.projectId,
			taskId: internal.state.taskId,
			objective: request.objective,
			summary: `Handed off from ${internal.agent.name} after step ${internal.state.currentStep}.`,
			checkpointId: ckpt.id,
			changedFiles,
			artifacts: request.artifacts ?? {},
			createdAt: this.now().toISOString(),
		};
	}

	async getEvents(sessionId: string, options: HarnessGetEventsOptions = {}): Promise<AgentActivityEvent[]> {
		const internal = this.requireSession(sessionId);
		let events = internal.events;
		if (options.afterEventId) {
			const idx = events.findIndex((e) => e.id === options.afterEventId);
			if (idx >= 0) {
				events = events.slice(idx + 1);
			}
		}
		if (options.limit !== undefined && options.limit >= 0) {
			events = events.slice(-options.limit);
		}
		return events.map((e) => ({ ...e }));
	}

	async getSession(sessionId: string): Promise<AgentSessionState | null> {
		const internal = this.sessions.get(sessionId);
		return internal ? { ...internal.state } : null;
	}

	private requireSession(sessionId: string): ThinkSessionInternal {
		const internal = this.sessions.get(sessionId);
		if (!internal) {
			throw new Error(`Cloudflare Think session "${sessionId}" not found.`);
		}
		return internal;
	}

	private emitEvent(
		internal: ThinkSessionInternal,
		type: AgentActivityEventType,
		message: string,
		metadata?: Record<string, unknown>,
	): void {
		internal.events.push({
			id: this.idGenerator('evt'),
			sessionId: internal.state.id,
			projectId: internal.state.projectId,
			taskId: internal.state.taskId,
			agentId: internal.state.agentId,
			roleId: internal.state.roleId,
			type,
			message,
			metadata,
			createdAt: this.now().toISOString(),
		});
	}
}
