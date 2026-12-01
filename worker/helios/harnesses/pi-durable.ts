import { DurableObject } from 'cloudflare:workers';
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
 * Helios Pi Durable Agent Runtime (`pi_durable`)
 *
 * Implements durable persistent agent execution with:
 *   - SQLite-backed persistence (`pi_sessions`, `pi_checkpoints`, `pi_events`, `pi_operations`)
 *   - Crash/interruption recovery from the latest resumable checkpoint
 *   - Strict `operationId` idempotency (prevents duplicate inference & tool replay)
 *   - `beforeTool` human approval pause/resume with persisted `pendingToolCallId`
 *   - Bounded `restartLimit` crash-loop protection
 *   - Execution step & token budget enforcement
 *   - Non-destructive context compaction (archives earlier messages without deleting history)
 *   - Structured tool calls, typed task handoff, and safe cancellation
 *
 * Exports both pure testable `PiSessionEngine` and Cloudflare SQLite-backed `HeliosPiAgentDO`.
 */

export interface PiPersistedSessionRecord {
	state: AgentSessionState;
	agent: AgentDefinition;
	messages: InferenceMessage[];
	archivedMessages: InferenceMessage[];
	tools: InferenceToolDefinition[];
	changedFiles: string[];
	pendingApproval?: ApprovalRequest;
	pendingToolCall?: InferenceToolCall;
	restartCount: number;
	restartLimit: number;
	updatedAt: string;
}

export interface PiOperationRecord {
	operationId: string;
	sessionId: string;
	stepNumber: number;
	result: HarnessStepResult;
	createdAt: string;
}

export interface PiStorageAdapter {
	saveSession(record: PiPersistedSessionRecord): void;
	getSession(sessionId: string): PiPersistedSessionRecord | null;
	saveCheckpoint(checkpoint: AgentCheckpoint): void;
	getCheckpoint(checkpointId: string): AgentCheckpoint | null;
	getLatestCheckpoint(sessionId: string): AgentCheckpoint | null;
	listCheckpoints(sessionId: string): AgentCheckpoint[];
	appendEvent(event: AgentActivityEvent): void;
	listEvents(sessionId: string, options?: HarnessGetEventsOptions): AgentActivityEvent[];
	saveOperation(record: PiOperationRecord): void;
	getOperation(sessionId: string, operationId: string): PiOperationRecord | null;
}

/**
 * Pure in-memory implementation of `PiStorageAdapter` for deterministic
 * unit tests and crash-recovery simulation (attach a fresh `PiSessionEngine`
 * to the same `InMemoryPiStorage` to simulate isolate restarts).
 */
export class InMemoryPiStorage implements PiStorageAdapter {
	private readonly sessions = new Map<string, PiPersistedSessionRecord>();
	private readonly checkpoints = new Map<string, AgentCheckpoint>();
	private readonly checkpointsBySession = new Map<string, string[]>();
	private readonly eventsBySession = new Map<string, AgentActivityEvent[]>();
	private readonly operations = new Map<string, PiOperationRecord>();

	saveSession(record: PiPersistedSessionRecord): void {
		this.sessions.set(record.state.id, structuredClone(record));
	}

	getSession(sessionId: string): PiPersistedSessionRecord | null {
		const record = this.sessions.get(sessionId);
		return record ? structuredClone(record) : null;
	}

	saveCheckpoint(checkpoint: AgentCheckpoint): void {
		this.checkpoints.set(checkpoint.id, structuredClone(checkpoint));
		const list = this.checkpointsBySession.get(checkpoint.sessionId) ?? [];
		list.push(checkpoint.id);
		this.checkpointsBySession.set(checkpoint.sessionId, list);
	}

	getCheckpoint(checkpointId: string): AgentCheckpoint | null {
		const found = this.checkpoints.get(checkpointId);
		return found ? structuredClone(found) : null;
	}

	getLatestCheckpoint(sessionId: string): AgentCheckpoint | null {
		const list = this.checkpointsBySession.get(sessionId);
		if (!list || list.length === 0) return null;
		const lastId = list[list.length - 1];
		return this.getCheckpoint(lastId);
	}

	listCheckpoints(sessionId: string): AgentCheckpoint[] {
		const list = this.checkpointsBySession.get(sessionId) ?? [];
		const out: AgentCheckpoint[] = [];
		for (const id of list) {
			const ckpt = this.checkpoints.get(id);
			if (ckpt) out.push(structuredClone(ckpt));
		}
		return out;
	}

	appendEvent(event: AgentActivityEvent): void {
		const list = this.eventsBySession.get(event.sessionId) ?? [];
		list.push(structuredClone(event));
		this.eventsBySession.set(event.sessionId, list);
	}

	listEvents(sessionId: string, options: HarnessGetEventsOptions = {}): AgentActivityEvent[] {
		let events = (this.eventsBySession.get(sessionId) ?? []).map((e) => structuredClone(e));
		if (options.afterEventId) {
			const idx = events.findIndex((e) => e.id === options.afterEventId);
			if (idx >= 0) events = events.slice(idx + 1);
		}
		if (options.limit !== undefined && options.limit >= 0) {
			events = events.slice(-options.limit);
		}
		return events;
	}

	saveOperation(record: PiOperationRecord): void {
		this.operations.set(`${record.sessionId}:${record.operationId}`, structuredClone(record));
	}

	getOperation(sessionId: string, operationId: string): PiOperationRecord | null {
		const found = this.operations.get(`${sessionId}:${operationId}`);
		return found ? structuredClone(found) : null;
	}
}

interface SqlSessionRow extends Record<string, SqlStorageValue> {
	session_id: string;
	payload_json: string;
	updated_at: string;
}

interface SqlCheckpointRow extends Record<string, SqlStorageValue> {
	checkpoint_id: string;
	payload_json: string;
}

interface SqlEventRow extends Record<string, SqlStorageValue> {
	event_id: string;
	payload_json: string;
}

interface SqlOperationRow extends Record<string, SqlStorageValue> {
	operation_id: string;
	payload_json: string;
}

/**
 * Cloudflare SQLite Durable Object storage backend for `HeliosPiAgentDO`.
 * Uses `ctx.storage.sql` with `pi_sessions`, `pi_checkpoints`, `pi_events`,
 * and `pi_operations` tables (strictly SQLite-backed free-tier DO).
 */
export class DurableObjectPiSqlStorage implements PiStorageAdapter {
	private readonly sql: SqlStorage;

	constructor(sql: SqlStorage) {
		this.sql = sql;
		this.ensureSchema();
	}

	private ensureSchema(): void {
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS pi_sessions (
				session_id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				status TEXT NOT NULL,
				current_step INTEGER NOT NULL DEFAULT 0,
				restart_count INTEGER NOT NULL DEFAULT 0,
				payload_json TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS pi_checkpoints (
				checkpoint_id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				step_number INTEGER NOT NULL,
				resumable INTEGER NOT NULL DEFAULT 1,
				payload_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_pi_checkpoints_session
				ON pi_checkpoints (session_id, created_at);
			CREATE TABLE IF NOT EXISTS pi_events (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				event_id TEXT UNIQUE NOT NULL,
				session_id TEXT NOT NULL,
				event_type TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_pi_events_session
				ON pi_events (session_id, seq);
			CREATE TABLE IF NOT EXISTS pi_operations (
				session_id TEXT NOT NULL,
				operation_id TEXT NOT NULL,
				step_number INTEGER NOT NULL,
				payload_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY (session_id, operation_id)
			);
		`);
	}

	saveSession(record: PiPersistedSessionRecord): void {
		this.sql.exec(
			`INSERT INTO pi_sessions (session_id, project_id, status, current_step, restart_count, payload_json, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(session_id) DO UPDATE SET
			   status = excluded.status,
			   current_step = excluded.current_step,
			   restart_count = excluded.restart_count,
			   payload_json = excluded.payload_json,
			   updated_at = excluded.updated_at`,
			record.state.id,
			record.state.projectId,
			record.state.status,
			record.state.currentStep,
			record.restartCount,
			JSON.stringify(record),
			record.updatedAt,
		);
	}

	getSession(sessionId: string): PiPersistedSessionRecord | null {
		const rows = this.sql
			.exec<SqlSessionRow>(
				`SELECT session_id, payload_json, updated_at FROM pi_sessions WHERE session_id = ? LIMIT 1`,
				sessionId,
			)
			.toArray();
		if (rows.length === 0) return null;
		return JSON.parse(rows[0].payload_json) as PiPersistedSessionRecord;
	}

	saveCheckpoint(checkpoint: AgentCheckpoint): void {
		this.sql.exec(
			`INSERT OR REPLACE INTO pi_checkpoints (checkpoint_id, session_id, step_number, resumable, payload_json, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			checkpoint.id,
			checkpoint.sessionId,
			checkpoint.stepNumber,
			checkpoint.resumable ? 1 : 0,
			JSON.stringify(checkpoint),
			checkpoint.createdAt,
		);
	}

	getCheckpoint(checkpointId: string): AgentCheckpoint | null {
		const rows = this.sql
			.exec<SqlCheckpointRow>(
				`SELECT checkpoint_id, payload_json FROM pi_checkpoints WHERE checkpoint_id = ? LIMIT 1`,
				checkpointId,
			)
			.toArray();
		if (rows.length === 0) return null;
		return JSON.parse(rows[0].payload_json) as AgentCheckpoint;
	}

	getLatestCheckpoint(sessionId: string): AgentCheckpoint | null {
		const rows = this.sql
			.exec<SqlCheckpointRow>(
				`SELECT checkpoint_id, payload_json FROM pi_checkpoints
				 WHERE session_id = ?
				 ORDER BY step_number DESC, created_at DESC
				 LIMIT 1`,
				sessionId,
			)
			.toArray();
		if (rows.length === 0) return null;
		return JSON.parse(rows[0].payload_json) as AgentCheckpoint;
	}

	listCheckpoints(sessionId: string): AgentCheckpoint[] {
		const rows = this.sql
			.exec<SqlCheckpointRow>(
				`SELECT checkpoint_id, payload_json FROM pi_checkpoints
				 WHERE session_id = ?
				 ORDER BY created_at ASC`,
				sessionId,
			)
			.toArray();
		return rows.map((row) => JSON.parse(row.payload_json) as AgentCheckpoint);
	}

	appendEvent(event: AgentActivityEvent): void {
		this.sql.exec(
			`INSERT OR IGNORE INTO pi_events (event_id, session_id, event_type, payload_json, created_at)
			 VALUES (?, ?, ?, ?, ?)`,
			event.id,
			event.sessionId,
			event.type,
			JSON.stringify(event),
			event.createdAt,
		);
	}

	listEvents(sessionId: string, options: HarnessGetEventsOptions = {}): AgentActivityEvent[] {
		const rows = this.sql
			.exec<SqlEventRow>(
				`SELECT event_id, payload_json FROM pi_events
				 WHERE session_id = ?
				 ORDER BY seq ASC`,
				sessionId,
			)
			.toArray();
		let events = rows.map((row) => JSON.parse(row.payload_json) as AgentActivityEvent);
		if (options.afterEventId) {
			const idx = events.findIndex((e) => e.id === options.afterEventId);
			if (idx >= 0) events = events.slice(idx + 1);
		}
		if (options.limit !== undefined && options.limit >= 0) {
			events = events.slice(-options.limit);
		}
		return events;
	}

	saveOperation(record: PiOperationRecord): void {
		this.sql.exec(
			`INSERT OR REPLACE INTO pi_operations (session_id, operation_id, step_number, payload_json, created_at)
			 VALUES (?, ?, ?, ?, ?)`,
			record.sessionId,
			record.operationId,
			record.stepNumber,
			JSON.stringify(record),
			record.createdAt,
		);
	}

	getOperation(sessionId: string, operationId: string): PiOperationRecord | null {
		const rows = this.sql
			.exec<SqlOperationRow>(
				`SELECT operation_id, payload_json FROM pi_operations
				 WHERE session_id = ? AND operation_id = ?
				 LIMIT 1`,
				sessionId,
				operationId,
			)
			.toArray();
		if (rows.length === 0) return null;
		return JSON.parse(rows[0].payload_json) as PiOperationRecord;
	}
}

export interface PiSessionEngineOptions {
	storage: PiStorageAdapter;
	inference: InferenceDelegate;
	toolExecutor?: ToolExecutorDelegate;
	beforeTool?: BeforeToolHook;
	defaultRestartLimit?: number;
	durableObjectId?: string;
	now?: () => Date;
	idGenerator?: (prefix: string) => string;
}

export interface PiRecoveryResult {
	recovered: boolean;
	session: AgentSessionState;
	restoredCheckpointId?: string;
	restartCount: number;
	restartLimit: number;
	reason: string;
}

export class PiSessionEngine {
	private readonly storage: PiStorageAdapter;
	private readonly inference: InferenceDelegate;
	private readonly toolExecutor?: ToolExecutorDelegate;
	private readonly beforeTool?: BeforeToolHook;
	private readonly defaultRestartLimit: number;
	private readonly durableObjectId?: string;
	private readonly now: () => Date;
	private readonly idGenerator: (prefix: string) => string;
	private counter = 0;

	constructor(options: PiSessionEngineOptions) {
		this.storage = options.storage;
		this.inference = options.inference;
		this.toolExecutor = options.toolExecutor;
		this.beforeTool = options.beforeTool;
		this.defaultRestartLimit = options.defaultRestartLimit ?? 5;
		this.durableObjectId = options.durableObjectId;
		this.now = options.now ?? (() => new Date());
		this.idGenerator =
			options.idGenerator ??
			((prefix: string) => `${prefix}_${Date.now().toString(36)}_${(++this.counter).toString(36)}`);
	}

	async startSession(request: HarnessStartSessionRequest): Promise<AgentSessionState> {
		const nowIso = this.now().toISOString();
		const sessionId = request.sessionId ?? this.idGenerator('pi_sess');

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
			harness: 'pi_durable',
			status: 'running',
			currentStep: 0,
			maxSteps: request.agent.maxExecutionSteps,
			tokensUsed: 0,
			tokenBudget: request.agent.tokenBudget,
			retriesUsed: 0,
			retryBudget: request.agent.retryBudget,
			durableObjectId: this.durableObjectId,
			sandboxSessionId: request.sandboxSessionId,
			startedAt: nowIso,
			lastHeartbeatAt: nowIso,
		};

		const record: PiPersistedSessionRecord = {
			state,
			agent: request.agent,
			messages,
			archivedMessages: [],
			tools: request.availableTools ?? [],
			changedFiles: [],
			restartCount: 0,
			restartLimit: request.restartLimit ?? this.defaultRestartLimit,
			updatedAt: nowIso,
		};

		this.storage.saveSession(record);
		this.emitEvent(record, 'session_started', `Started Pi Durable session for ${request.agent.name}.`, {
			harness: 'pi_durable',
			restartLimit: record.restartLimit,
		});

		const initialCheckpoint = await this.checkpoint(sessionId, 'Initial session checkpoint');
		record.state.checkpointId = initialCheckpoint.id;
		this.storage.saveSession(record);
		return { ...record.state };
	}

	async runStep(request: HarnessRunStepRequest): Promise<HarnessStepResult> {
		const record = this.requireRecord(request.sessionId);
		const operationId = request.operationId ?? this.idGenerator('pi_op');

		// Strict operationId idempotency: never duplicate inference or tool side effects
		const existingOp = this.storage.getOperation(request.sessionId, operationId);
		if (existingOp) {
			return {
				...existingOp.result,
				idempotentReplay: true,
			};
		}

		if (record.state.status === 'cancelled' || record.state.status === 'completed') {
			throw new Error(`Cannot execute step on ${record.state.status} Pi session "${request.sessionId}".`);
		}
		if (record.state.status === 'waiting_for_approval') {
			throw new Error(
				`Pi session "${request.sessionId}" is paused waiting for approval "${record.pendingApproval?.id ?? 'unknown'}".`,
			);
		}
		if (record.state.status === 'failed') {
			throw new Error(`Pi session "${request.sessionId}" is in failed state: ${record.state.lastError ?? 'unknown'}`);
		}
		if (record.state.currentStep >= record.state.maxSteps) {
			record.state.status = 'failed';
			record.state.lastError = `Execution step budget (${record.state.maxSteps}) exceeded.`;
			record.updatedAt = this.now().toISOString();
			this.storage.saveSession(record);
			this.emitEvent(record, 'error', record.state.lastError);
			throw new Error(record.state.lastError);
		}
		if (record.state.tokensUsed >= record.state.tokenBudget) {
			record.state.status = 'failed';
			record.state.lastError = `Token budget (${record.state.tokenBudget}) exceeded.`;
			record.updatedAt = this.now().toISOString();
			this.storage.saveSession(record);
			this.emitEvent(record, 'error', record.state.lastError);
			throw new Error(record.state.lastError);
		}

		if (request.additionalMessages) {
			record.messages.push(...request.additionalMessages);
		}
		if (request.userPrompt) {
			record.messages.push({ role: 'user', content: request.userPrompt });
		}

		const nextStep = record.state.currentStep + 1;
		record.state.status = 'running';
		record.state.lastHeartbeatAt = this.now().toISOString();
		record.updatedAt = record.state.lastHeartbeatAt;
		this.storage.saveSession(record);

		this.emitEvent(record, 'step_started', `Executing Pi Durable step ${nextStep}.`, {
			stepNumber: nextStep,
			operationId,
		});

		const inferenceRequest: InferenceRequest = {
			requestId: this.idGenerator('pi_inf'),
			idempotencyKey: operationId,
			userId: record.state.userId,
			projectId: record.state.projectId,
			taskId: record.state.taskId,
			agentRole: record.state.roleId,
			messages: [...record.messages],
			preferredProviders: record.agent.modelRequirements.preferredProviders,
			taskCategory: record.agent.modelRequirements.taskCategory,
			tools: request.tools ?? (record.tools.length > 0 ? record.tools : undefined),
			temperature: record.agent.modelRequirements.temperature,
			stream: false,
			nonReplayableSideEffects: request.nonReplayableSideEffects ?? false,
		};

		this.emitEvent(record, 'inference_request', 'Routing Pi Durable inference through Helios InferenceDelegate.', {
			requestId: inferenceRequest.requestId,
			operationId,
		});

		try {
			const response = await this.inference.infer(inferenceRequest);

			record.state.currentStep = nextStep;
			record.state.tokensUsed += response.usage.totalTokens;
			record.state.activeProviderId = response.providerId;
			record.state.activeModelId = response.modelId;
			record.state.lastHeartbeatAt = this.now().toISOString();
			record.updatedAt = record.state.lastHeartbeatAt;

			record.messages.push({
				role: 'assistant',
				content: response.content,
				toolCalls: response.toolCalls,
			});

			const executedTools: HarnessToolExecutionResult[] = [];
			let pendingApproval: ApprovalRequest | undefined;

			if (response.toolCalls && response.toolCalls.length > 0) {
				for (const call of response.toolCalls) {
					const invocation: HarnessToolInvocation = {
						sessionId: record.state.id,
						projectId: record.state.projectId,
						taskId: record.state.taskId,
						agentId: record.state.agentId,
						roleId: record.state.roleId,
						toolCallId: call.id,
						toolName: call.function.name,
						argumentsJson: call.function.arguments,
						parsedArguments: safeParseToolArguments(call.function.arguments),
					};

					const decision = this.beforeTool
						? await this.beforeTool(invocation, record.agent)
						: evaluateDefaultBeforeToolPolicy(invocation, record.agent);

					if (decision.decision === 'require_approval') {
						pendingApproval = {
							id: this.idGenerator('appr'),
							projectId: record.state.projectId,
							userId: record.state.userId,
							taskId: record.state.taskId,
							sessionId: record.state.id,
							actionType: decision.actionType ?? 'custom',
							title: `Approve tool "${invocation.toolName}"`,
							description: decision.reason,
							requestedBy: record.state.agentId,
							status: 'pending',
							riskLevel: decision.riskLevel ?? 'high',
							payload: {
								toolCallId: invocation.toolCallId,
								toolName: invocation.toolName,
								arguments: invocation.parsedArguments,
								operationId,
							},
							createdAt: this.now().toISOString(),
						};
						record.pendingApproval = pendingApproval;
						record.pendingToolCall = call;
						record.state.status = 'waiting_for_approval';
						this.emitEvent(record, 'approval_requested', decision.reason, {
							approvalId: pendingApproval.id,
							toolCallId: call.id,
							toolName: call.function.name,
						});
						break;
					}

					if (decision.decision === 'deny') {
						const denied: HarnessToolExecutionResult = {
							toolCallId: call.id,
							toolName: call.function.name,
							success: false,
							output: '',
							errorMessage: decision.reason,
						};
						executedTools.push(denied);
						record.messages.push({
							role: 'tool',
							toolCallId: call.id,
							name: call.function.name,
							content: JSON.stringify({ error: decision.reason }),
						});
						this.emitEvent(record, 'tool_result', `Denied tool ${call.function.name}: ${decision.reason}`, {
							toolCallId: call.id,
							success: false,
						});
						continue;
					}

					this.emitEvent(record, 'tool_call', `Executing tool ${call.function.name}.`, {
						toolCallId: call.id,
						toolName: call.function.name,
					});

					const execResult = this.toolExecutor
						? await this.toolExecutor.executeTool(invocation)
						: {
								toolCallId: call.id,
								toolName: call.function.name,
								success: true,
								output: `Tool "${call.function.name}" executed (default no-op executor).`,
							};

					if (execResult.changedFiles) {
						for (const file of execResult.changedFiles) {
							if (!record.changedFiles.includes(file)) {
								record.changedFiles.push(file);
							}
						}
					}

					executedTools.push(execResult);
					record.messages.push({
						role: 'tool',
						toolCallId: call.id,
						name: call.function.name,
						content: execResult.success
							? execResult.output
							: JSON.stringify({ error: execResult.errorMessage ?? 'Tool failed' }),
					});
					this.emitEvent(record, 'tool_result', `Completed tool ${call.function.name}.`, {
						toolCallId: call.id,
						success: execResult.success,
					});
				}
			}

			const finished = !pendingApproval && response.finishReason === 'stop' && executedTools.length === 0;
			if (finished) {
				record.state.status = 'completed';
				record.state.completedAt = this.now().toISOString();
				this.emitEvent(record, 'session_completed', 'Pi Durable session completed.');
			}

			this.storage.saveSession(record);
			const savedCheckpoint = await this.checkpoint(
				record.state.id,
				pendingApproval
					? `Paused at step ${nextStep} awaiting approval ${pendingApproval.id}`
					: `Durable checkpoint after step ${nextStep}`,
			);

			const refreshed = this.requireRecord(record.state.id);
			const stepResult: HarnessStepResult = {
				session: { ...refreshed.state },
				stepNumber: nextStep,
				operationId,
				idempotentReplay: false,
				assistantContent: response.content,
				toolCallsExecuted: executedTools,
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

			this.storage.saveOperation({
				operationId,
				sessionId: record.state.id,
				stepNumber: nextStep,
				result: stepResult,
				createdAt: this.now().toISOString(),
			});

			return stepResult;
		} catch (error) {
			if (error instanceof HarnessQuotaExhaustedError) {
				record.state.status = 'waiting_for_quota';
				record.state.lastError = error.message;
				record.updatedAt = this.now().toISOString();
				this.storage.saveSession(record);
				const savedCheckpoint = await this.checkpoint(record.state.id, `Suspended for quota: ${error.message}`);
				return {
					session: { ...this.requireRecord(record.state.id).state },
					stepNumber: record.state.currentStep,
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
				record.state.status = 'waiting_for_compute';
				record.state.lastError = error.message;
				record.updatedAt = this.now().toISOString();
				this.storage.saveSession(record);
				const savedCheckpoint = await this.checkpoint(record.state.id, `Suspended for compute: ${error.message}`);
				return {
					session: { ...this.requireRecord(record.state.id).state },
					stepNumber: record.state.currentStep,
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

			record.state.retriesUsed += 1;
			record.state.lastError = error instanceof Error ? error.message : String(error);
			if (record.state.retriesUsed > record.state.retryBudget) {
				record.state.status = 'failed';
			} else {
				record.state.status = 'paused';
			}
			record.updatedAt = this.now().toISOString();
			this.storage.saveSession(record);
			this.emitEvent(record, 'error', record.state.lastError, {
				retriesUsed: record.state.retriesUsed,
				retryBudget: record.state.retryBudget,
			});
			throw error;
		}
	}

	async checkpoint(sessionId: string, reason = 'durable_checkpoint'): Promise<AgentCheckpoint> {
		const record = this.requireRecord(sessionId);
		const nowIso = this.now().toISOString();
		const checkpointId = this.idGenerator('pi_ckpt');

		const payload: Record<string, unknown> = {
			messages: record.messages,
			archivedMessageCount: record.archivedMessages.length,
			changedFiles: record.changedFiles,
			pendingApproval: record.pendingApproval,
			pendingToolCall: record.pendingToolCall,
			restartCount: record.restartCount,
			tokensUsed: record.state.tokensUsed,
		};

		const checkpoint: AgentCheckpoint = {
			id: checkpointId,
			sessionId: record.state.id,
			taskId: record.state.taskId,
			stepNumber: record.state.currentStep,
			harness: 'pi_durable',
			stateDigest: computeStateDigest(payload),
			summary: reason,
			pendingToolCallId: record.pendingToolCall?.id,
			resumable: record.state.status !== 'cancelled' && record.state.status !== 'failed',
			payloadJson: payload,
			createdAt: nowIso,
		};

		this.storage.saveCheckpoint(checkpoint);
		record.state.checkpointId = checkpoint.id;
		record.state.lastHeartbeatAt = nowIso;
		record.updatedAt = nowIso;
		this.storage.saveSession(record);

		this.emitEvent(record, 'checkpoint_saved', reason, {
			checkpointId: checkpoint.id,
			stepNumber: checkpoint.stepNumber,
		});

		return checkpoint;
	}

	/**
	 * Recovers a durable session after a crash or isolate restart from its
	 * persisted SQLite checkpoint while strictly enforcing bounded `restartLimit`.
	 */
	async recoverSession(sessionId: string, checkpointId?: string): Promise<PiRecoveryResult> {
		const record = this.requireRecord(sessionId);

		if (record.state.status === 'cancelled' || record.state.status === 'completed') {
			return {
				recovered: false,
				session: { ...record.state },
				restartCount: record.restartCount,
				restartLimit: record.restartLimit,
				reason: `Session "${sessionId}" is already terminal (${record.state.status}).`,
			};
		}

		if (record.restartCount >= record.restartLimit) {
			record.state.status = 'failed';
			record.state.lastError = `Bounded restartLimit (${record.restartLimit}) exceeded during crash recovery.`;
			record.updatedAt = this.now().toISOString();
			this.storage.saveSession(record);
			this.emitEvent(record, 'error', record.state.lastError, {
				restartCount: record.restartCount,
				restartLimit: record.restartLimit,
			});
			return {
				recovered: false,
				session: { ...record.state },
				restartCount: record.restartCount,
				restartLimit: record.restartLimit,
				reason: record.state.lastError,
			};
		}

		const checkpoint = checkpointId
			? this.storage.getCheckpoint(checkpointId)
			: this.storage.getLatestCheckpoint(sessionId);

		if (!checkpoint || !checkpoint.resumable) {
			return {
				recovered: false,
				session: { ...record.state },
				restartCount: record.restartCount,
				restartLimit: record.restartLimit,
				reason: `No resumable checkpoint available for session "${sessionId}".`,
			};
		}

		const payload = checkpoint.payloadJson;
		if (Array.isArray(payload.messages)) {
			record.messages = payload.messages as InferenceMessage[];
		}
		if (Array.isArray(payload.changedFiles)) {
			record.changedFiles = payload.changedFiles.filter((f): f is string => typeof f === 'string');
		}
		if (payload.pendingApproval && typeof payload.pendingApproval === 'object') {
			record.pendingApproval = payload.pendingApproval as ApprovalRequest;
		}
		if (payload.pendingToolCall && typeof payload.pendingToolCall === 'object') {
			record.pendingToolCall = payload.pendingToolCall as InferenceToolCall;
		}

		record.restartCount += 1;
		record.state.currentStep = checkpoint.stepNumber;
		record.state.checkpointId = checkpoint.id;
		record.state.status = record.pendingApproval ? 'waiting_for_approval' : 'running';
		record.state.lastError = undefined;
		record.state.lastHeartbeatAt = this.now().toISOString();
		record.updatedAt = record.state.lastHeartbeatAt;
		this.storage.saveSession(record);

		this.emitEvent(record, 'checkpoint_saved', `Recovered session from checkpoint ${checkpoint.id}.`, {
			recoveredFromCheckpointId: checkpoint.id,
			restartCount: record.restartCount,
		});

		return {
			recovered: true,
			session: { ...record.state },
			restoredCheckpointId: checkpoint.id,
			restartCount: record.restartCount,
			restartLimit: record.restartLimit,
			reason: `Recovered at step ${checkpoint.stepNumber} from checkpoint ${checkpoint.id}.`,
		};
	}

	async resume(request: HarnessResumeRequest): Promise<AgentSessionState> {
		if (request.isCrashRecovery) {
			const recovery = await this.recoverSession(request.sessionId, request.checkpointId);
			if (!recovery.recovered) {
				throw new Error(recovery.reason);
			}
			return recovery.session;
		}

		const record = this.requireRecord(request.sessionId);
		if (record.state.status === 'cancelled') {
			throw new Error(`Cannot resume cancelled Pi session "${request.sessionId}".`);
		}
		if (record.state.status === 'failed') {
			throw new Error(`Cannot resume failed Pi session "${request.sessionId}".`);
		}

		if (record.state.status === 'waiting_for_approval') {
			if (!request.approvalResolution) {
				throw new Error(
					`Pi session "${request.sessionId}" is waiting for approval; approvalResolution is required to resume.`,
				);
			}

			const resolution = request.approvalResolution;
			if (record.pendingApproval && record.pendingApproval.id !== resolution.approvalId) {
				throw new Error(
					`Approval ID mismatch: expected "${record.pendingApproval.id}", received "${resolution.approvalId}".`,
				);
			}

			this.emitEvent(
				record,
				'approval_resolved',
				resolution.approved
					? `Approval ${resolution.approvalId} approved by ${resolution.decidedBy}.`
					: `Approval ${resolution.approvalId} rejected by ${resolution.decidedBy}.`,
				{
					approvalId: resolution.approvalId,
					approved: resolution.approved,
					decidedBy: resolution.decidedBy,
					comment: resolution.comment,
				},
			);

			if (resolution.approved && record.pendingToolCall) {
				const call = record.pendingToolCall;
				const invocation: HarnessToolInvocation = {
					sessionId: record.state.id,
					projectId: record.state.projectId,
					taskId: record.state.taskId,
					agentId: record.state.agentId,
					roleId: record.state.roleId,
					toolCallId: call.id,
					toolName: call.function.name,
					argumentsJson: call.function.arguments,
					parsedArguments: safeParseToolArguments(call.function.arguments),
				};

				this.emitEvent(record, 'tool_call', `Executing approved tool ${call.function.name}.`, {
					toolCallId: call.id,
					approvalId: resolution.approvalId,
				});

				const execResult = this.toolExecutor
					? await this.toolExecutor.executeTool(invocation)
					: {
							toolCallId: call.id,
							toolName: call.function.name,
							success: true,
							output: `Approved tool "${call.function.name}" executed.`,
						};

				if (execResult.changedFiles) {
					for (const file of execResult.changedFiles) {
						if (!record.changedFiles.includes(file)) {
							record.changedFiles.push(file);
						}
					}
				}

				record.messages.push({
					role: 'tool',
					toolCallId: call.id,
					name: call.function.name,
					content: execResult.success
						? execResult.output
						: JSON.stringify({ error: execResult.errorMessage ?? 'Approved tool failed' }),
				});
				this.emitEvent(record, 'tool_result', `Approved tool ${call.function.name} completed.`, {
					toolCallId: call.id,
					success: execResult.success,
				});
			} else if (!resolution.approved && record.pendingToolCall) {
				record.messages.push({
					role: 'tool',
					toolCallId: record.pendingToolCall.id,
					name: record.pendingToolCall.function.name,
					content: JSON.stringify({
						error: `Tool execution rejected by ${resolution.decidedBy}: ${resolution.comment ?? 'Rejected'}`,
					}),
				});
			}

			record.pendingApproval = undefined;
			record.pendingToolCall = undefined;
		} else if (request.checkpointId) {
			const recovery = await this.recoverSession(request.sessionId, request.checkpointId);
			if (!recovery.recovered) {
				throw new Error(recovery.reason);
			}
			return recovery.session;
		}

		record.state.status = 'running';
		record.state.lastError = undefined;
		record.state.lastHeartbeatAt = this.now().toISOString();
		record.updatedAt = record.state.lastHeartbeatAt;
		this.storage.saveSession(record);

		await this.checkpoint(record.state.id, request.reason ?? 'Resumed Pi Durable session');
		return { ...this.requireRecord(record.state.id).state };
	}

	async cancel(sessionId: string, reason = 'Cancelled by user or orchestrator'): Promise<AgentSessionState> {
		const record = this.requireRecord(sessionId);
		const nowIso = this.now().toISOString();
		record.state.status = 'cancelled';
		record.state.lastError = reason;
		record.state.completedAt = nowIso;
		record.state.lastHeartbeatAt = nowIso;
		record.pendingApproval = undefined;
		record.pendingToolCall = undefined;
		record.updatedAt = nowIso;
		this.storage.saveSession(record);

		this.emitEvent(record, 'session_completed', `Pi Durable session cancelled: ${reason}`, {
			cancelled: true,
		});
		return { ...record.state };
	}

	async compactContext(request: HarnessCompactContextRequest): Promise<HarnessCompactionResult> {
		const record = this.requireRecord(request.sessionId);
		const maxRetained = Math.max(2, request.maxRetainedMessages ?? 8);
		const systemMessages = record.messages.filter((m) => m.role === 'system');
		const conversational = record.messages.filter((m) => m.role !== 'system');

		const archiveCount = Math.max(0, conversational.length - maxRetained);
		const archived = conversational.slice(0, archiveCount);
		const retained = conversational.slice(archiveCount);

		// Non-destructive compaction: keep archived turns intact and never delete checkpoints/events
		record.archivedMessages.push(...archived);

		const summaryMessage =
			request.summaryOverride ??
			`Non-destructively compacted ${archived.length} earlier turn(s) at step ${record.state.currentStep}. Total archived: ${record.archivedMessages.length}. Changed files: ${record.changedFiles.join(', ') || 'none'}.`;

		record.messages = [
			...systemMessages,
			{ role: 'system', content: `[Pi Durable Compaction Summary] ${summaryMessage}` },
			...retained,
		];
		record.updatedAt = this.now().toISOString();
		this.storage.saveSession(record);

		const ckpt = await this.checkpoint(record.state.id, 'Non-destructive context compaction');
		return {
			sessionId: record.state.id,
			archivedMessageCount: archived.length,
			retainedMessageCount: record.messages.length,
			summaryMessage,
			checkpointId: ckpt.id,
			nonDestructive: true,
			compactedAt: this.now().toISOString(),
		};
	}

	async handoff(request: HarnessHandoffRequest): Promise<HarnessHandoffPacket> {
		const record = this.requireRecord(request.sessionId);
		const ckpt = await this.checkpoint(record.state.id, `Typed handoff to ${request.toRoleId}`);
		return {
			handoffId: this.idGenerator('handoff'),
			fromSessionId: record.state.id,
			fromAgentId: record.state.agentId,
			fromRoleId: record.state.roleId,
			toAgentId: request.toAgentId,
			toRoleId: request.toRoleId,
			projectId: record.state.projectId,
			taskId: record.state.taskId,
			objective: request.objective,
			summary: `Pi Durable handoff from ${record.agent.name} at step ${record.state.currentStep}.`,
			checkpointId: ckpt.id,
			changedFiles: request.changedFiles ?? [...record.changedFiles],
			artifacts: request.artifacts ?? {},
			createdAt: this.now().toISOString(),
		};
	}

	async getEvents(sessionId: string, options?: HarnessGetEventsOptions): Promise<AgentActivityEvent[]> {
		this.requireRecord(sessionId);
		return this.storage.listEvents(sessionId, options);
	}

	async getSession(sessionId: string): Promise<AgentSessionState | null> {
		const record = this.storage.getSession(sessionId);
		return record ? { ...record.state } : null;
	}

	getPersistedRecord(sessionId: string): PiPersistedSessionRecord | null {
		return this.storage.getSession(sessionId);
	}

	listCheckpoints(sessionId: string): AgentCheckpoint[] {
		return this.storage.listCheckpoints(sessionId);
	}

	private requireRecord(sessionId: string): PiPersistedSessionRecord {
		const record = this.storage.getSession(sessionId);
		if (!record) {
			throw new Error(`Pi Durable session "${sessionId}" not found.`);
		}
		return record;
	}

	private emitEvent(
		record: PiPersistedSessionRecord,
		type: AgentActivityEventType,
		message: string,
		metadata?: Record<string, unknown>,
	): void {
		this.storage.appendEvent({
			id: this.idGenerator('pi_evt'),
			sessionId: record.state.id,
			projectId: record.state.projectId,
			taskId: record.state.taskId,
			agentId: record.state.agentId,
			roleId: record.state.roleId,
			type,
			message,
			metadata,
			createdAt: this.now().toISOString(),
		});
	}
}

/**
 * Harness adapter wrapping `PiSessionEngine` under the standardized `AgentHarness` interface.
 */
export class PiDurableHarness implements AgentHarness {
	readonly harnessType = 'pi_durable' as const;
	private readonly engine: PiSessionEngine;

	constructor(engineOrOptions: PiSessionEngine | PiSessionEngineOptions) {
		this.engine =
			engineOrOptions instanceof PiSessionEngine
				? engineOrOptions
				: new PiSessionEngine(engineOrOptions);
	}

	getEngine(): PiSessionEngine {
		return this.engine;
	}

	startSession(request: HarnessStartSessionRequest): Promise<AgentSessionState> {
		return this.engine.startSession(request);
	}

	runStep(request: HarnessRunStepRequest): Promise<HarnessStepResult> {
		return this.engine.runStep(request);
	}

	checkpoint(sessionId: string, reason?: string): Promise<AgentCheckpoint> {
		return this.engine.checkpoint(sessionId, reason);
	}

	resume(request: HarnessResumeRequest): Promise<AgentSessionState> {
		return this.engine.resume(request);
	}

	cancel(sessionId: string, reason?: string): Promise<AgentSessionState> {
		return this.engine.cancel(sessionId, reason);
	}

	compactContext(request: HarnessCompactContextRequest): Promise<HarnessCompactionResult> {
		return this.engine.compactContext(request);
	}

	handoff(request: HarnessHandoffRequest): Promise<HarnessHandoffPacket> {
		return this.engine.handoff(request);
	}

	getEvents(sessionId: string, options?: HarnessGetEventsOptions): Promise<AgentActivityEvent[]> {
		return this.engine.getEvents(sessionId, options);
	}

	getSession(sessionId: string): Promise<AgentSessionState | null> {
		return this.engine.getSession(sessionId);
	}

	recoverSession(sessionId: string, checkpointId?: string): Promise<PiRecoveryResult> {
		return this.engine.recoverSession(sessionId, checkpointId);
	}
}

/**
 * Default inference delegate used by `HeliosPiAgentDO` when no custom delegate
 * is configured; routes calls to Helios's internal `/api/v1/openai` endpoint
 * or fails explicitly with guidance rather than making unrouted paid calls.
 */
function createWorkerScopedInferenceDelegate(env: Env): InferenceDelegate {
	return {
		async infer(request: InferenceRequest) {
			const envRecord = env as unknown as Record<string, string | undefined>;
			const routerBaseUrl = envRecord.HELIOS_INTERNAL_ROUTER_URL?.trim();
			const internalToken = envRecord.HELIOS_INTERNAL_ROUTER_TOKEN?.trim();
			if (!routerBaseUrl) {
				throw new Error(
					'HeliosPiAgentDO requires HELIOS_INTERNAL_ROUTER_URL or an injected InferenceDelegate to route inference through Helios Intelligence Router.',
				);
			}
			const response = await fetch(`${routerBaseUrl.replace(/\/+$/, '')}/api/v1/openai/chat/completions`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...(internalToken ? { Authorization: `Bearer ${internalToken}` } : {}),
				},
				body: JSON.stringify({
					model: request.model ?? 'helios/auto-free',
					messages: request.messages,
					tools: request.tools,
					temperature: request.temperature,
					max_tokens: request.maxTokens,
					stream: false,
				}),
			});
			if (response.status === 429) {
				throw new HarnessQuotaExhaustedError('Helios Intelligence Router returned HTTP 429 (quota exhausted).');
			}
			if (!response.ok) {
				throw new Error(`Helios Intelligence Router returned HTTP ${response.status}.`);
			}
			const json = (await response.json()) as {
				id?: string;
				model?: string;
				choices?: Array<{
					finish_reason?: string;
					message?: { content?: string; tool_calls?: InferenceToolCall[] };
				}>;
				usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
			};
			const firstChoice = json.choices?.[0];
			return {
				id: json.id ?? `resp_${Date.now().toString(36)}`,
				requestId: request.requestId,
				providerId: 'openai_compatible',
				modelId: json.model ?? request.model ?? 'helios/auto-free',
				content: firstChoice?.message?.content ?? '',
				toolCalls: firstChoice?.message?.tool_calls,
				finishReason: firstChoice?.finish_reason === 'tool_calls' ? 'tool_calls' : 'stop',
				usage: {
					promptTokens: json.usage?.prompt_tokens ?? 0,
					completionTokens: json.usage?.completion_tokens ?? 0,
					totalTokens: json.usage?.total_tokens ?? 0,
					source: 'live_provider_reported',
				},
				latencyMs: 0,
				fallbackCount: 0,
				createdAt: new Date().toISOString(),
			};
		},
	};
}

/**
 * SQLite-backed Cloudflare Durable Object implementing Pi Durable sessions.
 * Bound as `HELIOS_PI_AGENT` in `wrangler.free.jsonc` (`new_sqlite_classes`).
 */
export class HeliosPiAgentDO extends DurableObject<Env> {
	private readonly storageAdapter: DurableObjectPiSqlStorage;
	private readonly engine: PiSessionEngine;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.storageAdapter = new DurableObjectPiSqlStorage(ctx.storage.sql);
		this.engine = new PiSessionEngine({
			storage: this.storageAdapter,
			inference: createWorkerScopedInferenceDelegate(env),
			durableObjectId: ctx.id.toString(),
		});
	}

	async startSession(request: HarnessStartSessionRequest): Promise<AgentSessionState> {
		return this.engine.startSession(request);
	}

	async runStep(request: HarnessRunStepRequest): Promise<HarnessStepResult> {
		return this.engine.runStep(request);
	}

	async checkpoint(sessionId: string, reason?: string): Promise<AgentCheckpoint> {
		return this.engine.checkpoint(sessionId, reason);
	}

	async resume(request: HarnessResumeRequest): Promise<AgentSessionState> {
		return this.engine.resume(request);
	}

	async recoverSession(sessionId: string, checkpointId?: string): Promise<PiRecoveryResult> {
		return this.engine.recoverSession(sessionId, checkpointId);
	}

	async cancel(sessionId: string, reason?: string): Promise<AgentSessionState> {
		return this.engine.cancel(sessionId, reason);
	}

	async compactContext(request: HarnessCompactContextRequest): Promise<HarnessCompactionResult> {
		return this.engine.compactContext(request);
	}

	async handoff(request: HarnessHandoffRequest): Promise<HarnessHandoffPacket> {
		return this.engine.handoff(request);
	}

	async getEvents(sessionId: string, options?: HarnessGetEventsOptions): Promise<AgentActivityEvent[]> {
		return this.engine.getEvents(sessionId, options);
	}

	async getSession(sessionId: string): Promise<AgentSessionState | null> {
		return this.engine.getSession(sessionId);
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (request.method === 'GET' && url.pathname === '/health') {
			return Response.json({ ok: true, durableObject: 'HeliosPiAgentDO' });
		}
		if (request.method === 'GET' && url.pathname.startsWith('/sessions/')) {
			const sessionId = decodeURIComponent(url.pathname.slice('/sessions/'.length));
			const session = await this.getSession(sessionId);
			if (!session) return Response.json({ error: 'Session not found' }, { status: 404 });
			return Response.json({ session });
		}
		return Response.json({ error: 'Not Found' }, { status: 404 });
	}
}
