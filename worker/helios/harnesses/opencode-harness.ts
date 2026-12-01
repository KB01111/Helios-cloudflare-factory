import type {
	AgentActivityEvent,
	AgentActivityEventType,
	AgentCheckpoint,
	AgentDefinition,
	AgentSessionState,
} from '../../../shared/helios/agents';
import type { ExecutionProviderId } from '../../../shared/helios/execution';
import {
	computeStateDigest,
	HarnessComputeUnavailableError,
	HarnessQuotaExhaustedError,
	HarnessRuntimeRestrictionError,
	type AgentHarness,
	type HarnessCompactContextRequest,
	type HarnessCompactionResult,
	type HarnessGetEventsOptions,
	type HarnessHandoffPacket,
	type HarnessHandoffRequest,
	type HarnessResumeRequest,
	type HarnessRunStepRequest,
	type HarnessStartSessionRequest,
	type HarnessStepResult,
	type SandboxDelegate,
} from './types';

/**
 * Helios OpenCode Sandbox Harness (`opencode_sandbox`)
 *
 * Generates deterministic `opencode.json` pointing exclusively at Helios's
 * `/api/v1/openai` Intelligence Router with a short-lived scoped
 * `HELIOS_SANDBOX_TOKEN` env reference, and runs headless
 * `opencode run --format json` strictly inside isolated Linux sandboxes
 * via `SandboxDelegate`.
 *
 * SECURITY & RUNTIME INVARIANT:
 * Explicitly REFUSES running the OpenCode Node CLI directly inside Cloudflare
 * Workers or browser runtimes.
 */

export const ALLOWED_OPENCODE_SANDBOX_PROVIDERS: readonly ExecutionProviderId[] = [
	'modal',
	'local_wsl',
	'e2b',
	'github_actions',
] as const;

export interface ScopedSandboxToken {
	token: string;
	expiresAt: string;
	scopes: readonly string[];
}

export type SandboxTokenIssuer = (params: {
	sessionId: string;
	projectId: string;
	userId: string;
	agentId: string;
	ttlSeconds: number;
}) => Promise<ScopedSandboxToken> | ScopedSandboxToken;

export interface OpenCodeConfigOptions {
	heliosApiBaseUrl: string;
	defaultModelId?: string;
	allowedModels?: readonly string[];
	freeOnly?: boolean;
	agentRole?: string;
	permissionMode?: 'read_only' | 'workspace_write';
}

export interface OpenCodeProviderConfig {
	npm: string;
	name: string;
	options: {
		baseURL: string;
		apiKey: string;
		headers?: Record<string, string>;
	};
	models: Record<string, { name: string }>;
}

export interface OpenCodeConfigFile {
	$schema: string;
	model: string;
	provider: {
		helios: OpenCodeProviderConfig;
	};
	permission: {
		edit: 'allow' | 'deny';
		bash: 'allow' | 'ask' | 'deny';
		webfetch: 'deny';
	};
	autoupdate: false;
	share: 'disabled';
}

/**
 * Builds an OpenCode configuration file (`opencode.json`) that routes 100% of
 * inference through Helios's `/api/v1/openai` router and references only the
 * short-lived `HELIOS_SANDBOX_TOKEN` environment variable (never raw API keys).
 */
export function buildOpenCodeConfig(options: OpenCodeConfigOptions): OpenCodeConfigFile {
	const normalizedBase = options.heliosApiBaseUrl.replace(/\/+$/, '');
	const openAiBaseUrl = normalizedBase.endsWith('/api/v1/openai')
		? normalizedBase
		: `${normalizedBase}/api/v1/openai`;

	const freeOnly = options.freeOnly ?? true;
	const defaultModel = options.defaultModelId ?? 'helios/auto-free';

	if (freeOnly && /paid|pro-billed|enterprise/i.test(defaultModel)) {
		throw new HarnessRuntimeRestrictionError(
			'OPENCODE_PAID_MODEL_BLOCKED',
			`Refused paid model "${defaultModel}" in FREE_ONLY OpenCode config.`,
		);
	}

	const modelList =
		options.allowedModels && options.allowedModels.length > 0
			? [...new Set([defaultModel, ...options.allowedModels])]
			: [defaultModel];

	const modelsRecord: Record<string, { name: string }> = {};
	for (const modelId of modelList) {
		modelsRecord[modelId] = { name: modelId };
	}

	const isReadOnly = options.permissionMode === 'read_only';

	return {
		$schema: 'https://opencode.ai/config.json',
		model: `helios/${defaultModel}`,
		provider: {
			helios: {
				npm: '@ai-sdk/openai-compatible',
				name: 'Helios Zero-Cost Intelligence Router',
				options: {
					baseURL: openAiBaseUrl,
					apiKey: '{env:HELIOS_SANDBOX_TOKEN}',
					headers: {
						'X-Helios-Harness': 'opencode_sandbox',
						...(options.agentRole ? { 'X-Helios-Agent-Role': options.agentRole } : {}),
					},
				},
				models: modelsRecord,
			},
		},
		permission: {
			edit: isReadOnly ? 'deny' : 'allow',
			bash: isReadOnly ? 'deny' : 'allow',
			webfetch: 'deny',
		},
		autoupdate: false,
		share: 'disabled',
	};
}

export interface ParsedOpenCodeEvent {
	type: string;
	content?: string;
	toolName?: string;
	filePath?: string;
	promptTokens?: number;
	completionTokens?: number;
	totalTokens?: number;
	raw: Record<string, unknown>;
}

export interface ParsedOpenCodeRunOutput {
	assistantContent: string;
	changedFiles: string[];
	events: ParsedOpenCodeEvent[];
	usage: {
		promptTokens: number;
		completionTokens: number;
		totalTokens: number;
	};
}

export function parseOpenCodeJsonOutput(stdout: string): ParsedOpenCodeRunOutput {
	const lines = stdout
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0);

	const contentParts: string[] = [];
	const changedFiles = new Set<string>();
	const events: ParsedOpenCodeEvent[] = [];
	let promptTokens = 0;
	let completionTokens = 0;
	let totalTokens = 0;

	for (const line of lines) {
		try {
			const parsed: unknown = JSON.parse(line);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
			const obj = parsed as Record<string, unknown>;
			const type = typeof obj.type === 'string' ? obj.type : 'message';
			const text =
				typeof obj.content === 'string'
					? obj.content
					: typeof obj.text === 'string'
						? obj.text
						: undefined;
			if (text && (type === 'text' || type === 'assistant' || type === 'message' || type === 'result')) {
				contentParts.push(text);
			}

			const filePath = typeof obj.filePath === 'string' ? obj.filePath : typeof obj.path === 'string' ? obj.path : undefined;
			if (filePath && (type === 'file_changed' || type === 'file_edit' || type === 'file_write')) {
				changedFiles.add(filePath);
			}

			const usage = obj.usage as Record<string, unknown> | undefined;
			if (usage && typeof usage === 'object') {
				const p = typeof usage.promptTokens === 'number' ? usage.promptTokens : typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
				const c = typeof usage.completionTokens === 'number' ? usage.completionTokens : typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
				const t = typeof usage.totalTokens === 'number' ? usage.totalTokens : p + c;
				promptTokens += p;
				completionTokens += c;
				totalTokens += t;
			}

			events.push({
				type,
				content: text,
				toolName: typeof obj.toolName === 'string' ? obj.toolName : undefined,
				filePath,
				promptTokens,
				completionTokens,
				totalTokens,
				raw: obj,
			});
		} catch {
			// Non-JSON line (e.g. CLI banner/stderr bleed); keep as plain text fallback
			contentParts.push(line);
		}
	}

	return {
		assistantContent: contentParts.join('\n').trim(),
		changedFiles: [...changedFiles],
		events,
		usage: {
			promptTokens,
			completionTokens,
			totalTokens,
		},
	};
}

function shellEscapePosix(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface OpenCodeSandboxHarnessOptions {
	sandbox?: SandboxDelegate;
	heliosApiBaseUrl: string;
	issueSandboxToken: SandboxTokenIssuer;
	freeOnly?: boolean;
	tokenTtlSeconds?: number;
	workspaceDir?: string;
	now?: () => Date;
	idGenerator?: (prefix: string) => string;
}

interface OpenCodeSessionInternal {
	state: AgentSessionState;
	agent: AgentDefinition;
	sandboxSessionId: string;
	configPath: string;
	config: OpenCodeConfigFile;
	promptHistory: string[];
	archivedPrompts: string[];
	changedFiles: Set<string>;
	checkpoints: AgentCheckpoint[];
	events: AgentActivityEvent[];
	completedOperations: Map<string, HarnessStepResult>;
}

/**
 * Verifies that OpenCode CLI execution is strictly confined to an isolated
 * Linux sandbox and NEVER executed directly inside Cloudflare Workers.
 */
export function assertIsolatedLinuxSandbox(sandbox: SandboxDelegate | undefined): SandboxDelegate {
	if (!sandbox) {
		throw new HarnessRuntimeRestrictionError(
			'OPENCODE_WORKER_EXECUTION_FORBIDDEN',
			'OpenCode CLI cannot run directly inside Cloudflare Workers. Provide an isolated Linux SandboxDelegate (e.g. Modal Starter or local WSL2).',
		);
	}
	if (sandbox.runtimeEnvironment === 'cloudflare_worker') {
		throw new HarnessRuntimeRestrictionError(
			'OPENCODE_WORKER_EXECUTION_FORBIDDEN',
			'Refused to invoke OpenCode Node CLI inside a Cloudflare Worker isolate. OpenCode must execute inside an isolated Linux sandbox.',
		);
	}
	if (!ALLOWED_OPENCODE_SANDBOX_PROVIDERS.includes(sandbox.providerId)) {
		throw new HarnessRuntimeRestrictionError(
			'OPENCODE_UNSUPPORTED_RUNTIME',
			`Sandbox provider "${sandbox.providerId}" is not an isolated Linux sandbox capable of running OpenCode CLI.`,
		);
	}
	return sandbox;
}

export class OpenCodeSandboxHarness implements AgentHarness {
	readonly harnessType = 'opencode_sandbox' as const;

	private readonly sandbox?: SandboxDelegate;
	private readonly heliosApiBaseUrl: string;
	private readonly issueSandboxToken: SandboxTokenIssuer;
	private readonly freeOnly: boolean;
	private readonly tokenTtlSeconds: number;
	private readonly workspaceDir: string;
	private readonly now: () => Date;
	private readonly idGenerator: (prefix: string) => string;
	private readonly sessions = new Map<string, OpenCodeSessionInternal>();
	private counter = 0;

	constructor(options: OpenCodeSandboxHarnessOptions) {
		this.sandbox = options.sandbox;
		this.heliosApiBaseUrl = options.heliosApiBaseUrl;
		this.issueSandboxToken = options.issueSandboxToken;
		this.freeOnly = options.freeOnly ?? true;
		this.tokenTtlSeconds = Math.min(Math.max(options.tokenTtlSeconds ?? 900, 60), 3600);
		this.workspaceDir = options.workspaceDir ?? '/workspace';
		this.now = options.now ?? (() => new Date());
		this.idGenerator =
			options.idGenerator ??
			((prefix: string) => `${prefix}_${Date.now().toString(36)}_${(++this.counter).toString(36)}`);
	}

	async startSession(request: HarnessStartSessionRequest): Promise<AgentSessionState> {
		const sandbox = assertIsolatedLinuxSandbox(this.sandbox);
		const nowIso = this.now().toISOString();
		const sessionId = request.sessionId ?? this.idGenerator('oc_sess');

		let sandboxSessionId = request.sandboxSessionId;
		if (!sandboxSessionId) {
			if (!sandbox.createWorkspace) {
				throw new HarnessComputeUnavailableError(
					'No sandboxSessionId provided and SandboxDelegate does not implement createWorkspace().',
					{ providerId: sandbox.providerId },
				);
			}
			const created = await sandbox.createWorkspace({
				id: this.idGenerator('ws'),
				projectId: request.projectId,
				userId: request.userId,
				projectType: 'existing_github',
				providerId: sandbox.providerId,
				branchName: 'main',
				workingDirectory: this.workspaceDir,
				cpuLimit: 2,
				memoryLimitMiB: 2048,
				diskLimitMiB: 8192,
				timeoutSeconds: 900,
				envVarKeys: ['HELIOS_SANDBOX_TOKEN'],
				networkPolicy: 'package_registries_only',
				createdAt: nowIso,
			});
			sandboxSessionId = created.id;
		}

		const config = buildOpenCodeConfig({
			heliosApiBaseUrl: this.heliosApiBaseUrl,
			defaultModelId: request.agent.modelRequirements.preferredModels?.[0] ?? 'helios/auto-free',
			allowedModels: request.agent.modelRequirements.preferredModels,
			freeOnly: this.freeOnly,
			agentRole: request.agent.roleId,
			permissionMode:
				request.agent.workspacePermissions === 'read_only' ||
				request.agent.workspacePermissions === 'none'
					? 'read_only'
					: 'workspace_write',
		});

		const configPath = `${this.workspaceDir.replace(/\/+$/, '')}/opencode.json`;
		await sandbox.writeFile(sandboxSessionId, configPath, `${JSON.stringify(config, null, 2)}\n`);

		const state: AgentSessionState = {
			id: sessionId,
			userId: request.userId,
			projectId: request.projectId,
			taskId: request.taskId,
			agentId: request.agent.id,
			roleId: request.agent.roleId,
			harness: 'opencode_sandbox',
			status: 'running',
			currentStep: 0,
			maxSteps: request.agent.maxExecutionSteps,
			tokensUsed: 0,
			tokenBudget: request.agent.tokenBudget,
			retriesUsed: 0,
			retryBudget: request.agent.retryBudget,
			sandboxSessionId,
			startedAt: nowIso,
			lastHeartbeatAt: nowIso,
		};

		const internal: OpenCodeSessionInternal = {
			state,
			agent: request.agent,
			sandboxSessionId,
			configPath,
			config,
			promptHistory: request.initialPrompt ? [request.initialPrompt] : [],
			archivedPrompts: [],
			changedFiles: new Set<string>(),
			checkpoints: [],
			events: [],
			completedOperations: new Map(),
		};

		this.sessions.set(sessionId, internal);
		this.emitEvent(
			internal,
			'session_started',
			`Provisioned OpenCode sandbox session (${sandbox.providerId}) with opencode.json -> ${config.provider.helios.options.baseURL}.`,
			{
				sandboxSessionId,
				configPath,
				providerId: sandbox.providerId,
			},
		);

		return { ...state };
	}

	async runStep(request: HarnessRunStepRequest): Promise<HarnessStepResult> {
		const sandbox = assertIsolatedLinuxSandbox(this.sandbox);
		const internal = this.requireSession(request.sessionId);
		const operationId = request.operationId ?? this.idGenerator('oc_op');

		const previous = internal.completedOperations.get(operationId);
		if (previous) {
			return { ...previous, idempotentReplay: true };
		}

		if (internal.state.status === 'cancelled' || internal.state.status === 'completed') {
			throw new Error(`Cannot execute step on ${internal.state.status} OpenCode session "${request.sessionId}".`);
		}
		if (internal.state.currentStep >= internal.state.maxSteps) {
			internal.state.status = 'failed';
			internal.state.lastError = `Execution step budget (${internal.state.maxSteps}) exhausted.`;
			throw new Error(internal.state.lastError);
		}

		const prompt =
			request.userPrompt ??
			internal.promptHistory[internal.promptHistory.length - 1] ??
			'Continue task in workspace and verify changes.';
		if (request.userPrompt) {
			internal.promptHistory.push(request.userPrompt);
		}

		const issuedToken = await this.issueSandboxToken({
			sessionId: internal.state.id,
			projectId: internal.state.projectId,
			userId: internal.state.userId,
			agentId: internal.state.agentId,
			ttlSeconds: this.tokenTtlSeconds,
		});

		if (!issuedToken.token.trim()) {
			throw new HarnessRuntimeRestrictionError(
				'OPENCODE_MISSING_SCOPED_TOKEN',
				'Refused to launch OpenCode without a valid short-lived HELIOS_SANDBOX_TOKEN.',
			);
		}
		const tokenExpiryMs = Date.parse(issuedToken.expiresAt);
		if (!Number.isFinite(tokenExpiryMs) || tokenExpiryMs <= this.now().getTime()) {
			throw new HarnessRuntimeRestrictionError(
				'OPENCODE_EXPIRED_SCOPED_TOKEN',
				'Refused to launch OpenCode with an already-expired HELIOS_SANDBOX_TOKEN.',
			);
		}

		const nextStep = internal.state.currentStep + 1;
		internal.state.status = 'running';
		internal.state.lastHeartbeatAt = this.now().toISOString();
		this.emitEvent(internal, 'step_started', `Executing headless opencode run --format json (step ${nextStep}).`, {
			stepNumber: nextStep,
			operationId,
		});

		const command = `opencode run --format json ${shellEscapePosix(prompt)}`;

		try {
			const execResult = await sandbox.executeCommand({
				commandId: operationId,
				sandboxSessionId: internal.sandboxSessionId,
				command,
				cwd: this.workspaceDir,
				timeoutSeconds: 300,
				envOverrides: {
					HELIOS_SANDBOX_TOKEN: issuedToken.token,
					OPENCODE_CONFIG: internal.configPath,
				},
			});

			this.emitEvent(internal, 'command_executed', `OpenCode exited with code ${execResult.exitCode}.`, {
				commandId: execResult.commandId,
				exitCode: execResult.exitCode,
				durationMs: execResult.durationMs,
			});

			if (execResult.exitCode !== 0 && /429|quota|rate limit/i.test(execResult.stderr)) {
				throw new HarnessQuotaExhaustedError(`OpenCode router hit quota limit: ${execResult.stderr}`);
			}

			const parsed = parseOpenCodeJsonOutput(execResult.stdout);
			for (const file of parsed.changedFiles) {
				internal.changedFiles.add(file);
				this.emitEvent(internal, 'file_changed', `Modified ${file}`, { filePath: file });
			}

			internal.state.currentStep = nextStep;
			internal.state.tokensUsed += parsed.usage.totalTokens;
			internal.state.activeModelId = internal.config.model;
			internal.state.activeProviderId = 'openai_compatible';
			internal.state.lastHeartbeatAt = this.now().toISOString();

			if (execResult.exitCode !== 0) {
				internal.state.status = 'failed';
				internal.state.lastError = execResult.stderr || `OpenCode exited with status ${execResult.exitCode}`;
				this.emitEvent(internal, 'error', internal.state.lastError);
			}

			const savedCheckpoint = await this.checkpoint(
				internal.state.id,
				`OpenCode sandbox step ${nextStep} (exit ${execResult.exitCode})`,
			);

			const result: HarnessStepResult = {
				session: { ...internal.state },
				stepNumber: nextStep,
				operationId,
				idempotentReplay: false,
				assistantContent: parsed.assistantContent,
				toolCallsExecuted: [],
				pausedForApproval: false,
				pausedForQuota: false,
				pausedForCompute: false,
				checkpoint: savedCheckpoint,
				usage: parsed.usage,
				providerId: 'openai_compatible',
				modelId: internal.config.model,
				finished: execResult.exitCode === 0,
			};

			internal.completedOperations.set(operationId, result);
			return result;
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
			throw error;
		}
	}

	async checkpoint(sessionId: string, reason = 'opencode_checkpoint'): Promise<AgentCheckpoint> {
		const internal = this.requireSession(sessionId);
		const nowIso = this.now().toISOString();
		const payload: Record<string, unknown> = {
			sandboxSessionId: internal.sandboxSessionId,
			configPath: internal.configPath,
			promptHistory: internal.promptHistory,
			changedFiles: [...internal.changedFiles],
		};
		const ckpt: AgentCheckpoint = {
			id: this.idGenerator('oc_ckpt'),
			sessionId: internal.state.id,
			taskId: internal.state.taskId,
			stepNumber: internal.state.currentStep,
			harness: 'opencode_sandbox',
			stateDigest: computeStateDigest(payload),
			summary: reason,
			resumable: internal.state.status !== 'cancelled',
			payloadJson: payload,
			createdAt: nowIso,
		};
		internal.checkpoints.push(ckpt);
		internal.state.checkpointId = ckpt.id;
		internal.state.lastHeartbeatAt = nowIso;
		this.emitEvent(internal, 'checkpoint_saved', reason, { checkpointId: ckpt.id });
		return ckpt;
	}

	async resume(request: HarnessResumeRequest): Promise<AgentSessionState> {
		const internal = this.requireSession(request.sessionId);
		if (internal.state.status === 'cancelled') {
			throw new Error(`Cannot resume cancelled OpenCode session "${request.sessionId}".`);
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
		if (this.sandbox?.terminateSession) {
			await this.sandbox.terminateSession(internal.sandboxSessionId, reason);
		}
		this.emitEvent(internal, 'session_completed', `OpenCode session cancelled: ${reason}`, {
			cancelled: true,
		});
		return { ...internal.state };
	}

	async compactContext(request: HarnessCompactContextRequest): Promise<HarnessCompactionResult> {
		const internal = this.requireSession(request.sessionId);
		const maxRetained = Math.max(1, request.maxRetainedMessages ?? 4);
		const archiveCount = Math.max(0, internal.promptHistory.length - maxRetained);
		const archived = internal.promptHistory.slice(0, archiveCount);
		internal.archivedPrompts.push(...archived);
		internal.promptHistory = internal.promptHistory.slice(archiveCount);

		const summaryMessage =
			request.summaryOverride ??
			`Compacted ${archived.length} OpenCode prompt(s); changed files: ${[...internal.changedFiles].join(', ') || 'none'}.`;
		const ckpt = await this.checkpoint(internal.state.id, 'Non-destructive OpenCode context compaction');
		return {
			sessionId: internal.state.id,
			archivedMessageCount: archived.length,
			retainedMessageCount: internal.promptHistory.length,
			summaryMessage,
			checkpointId: ckpt.id,
			nonDestructive: true,
			compactedAt: this.now().toISOString(),
		};
	}

	async handoff(request: HarnessHandoffRequest): Promise<HarnessHandoffPacket> {
		const internal = this.requireSession(request.sessionId);
		const ckpt = await this.checkpoint(internal.state.id, `OpenCode handoff to ${request.toRoleId}`);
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
			summary: `OpenCode sandbox handoff after step ${internal.state.currentStep}.`,
			checkpointId: ckpt.id,
			changedFiles: request.changedFiles ?? [...internal.changedFiles],
			artifacts: request.artifacts ?? {},
			createdAt: this.now().toISOString(),
		};
	}

	async getEvents(sessionId: string, options: HarnessGetEventsOptions = {}): Promise<AgentActivityEvent[]> {
		const internal = this.requireSession(sessionId);
		let events = internal.events;
		if (options.afterEventId) {
			const idx = events.findIndex((e) => e.id === options.afterEventId);
			if (idx >= 0) events = events.slice(idx + 1);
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

	getGeneratedConfig(sessionId: string): OpenCodeConfigFile | null {
		const internal = this.sessions.get(sessionId);
		return internal ? structuredClone(internal.config) : null;
	}

	private requireSession(sessionId: string): OpenCodeSessionInternal {
		const internal = this.sessions.get(sessionId);
		if (!internal) {
			throw new Error(`OpenCode sandbox session "${sessionId}" not found.`);
		}
		return internal;
	}

	private emitEvent(
		internal: OpenCodeSessionInternal,
		type: AgentActivityEventType,
		message: string,
		metadata?: Record<string, unknown>,
	): void {
		internal.events.push({
			id: this.idGenerator('oc_evt'),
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
