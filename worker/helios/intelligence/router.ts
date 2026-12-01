/**
 * Helios Centralized Intelligence Router
 *
 * Integrates:
 * - `CostPolicyEngine` (strict `FREE_ONLY`, kill switches, paid-model & regional/privacy blocks)
 * - `ModelRegistry` (dynamic capability profiles, Groq 8K TPM prompt budgeting, rolling latency/success metrics)
 * - `QuotaLedger` / `HeliosQuotaCoordinatorDO` (atomic multi-agent quota reservations & conservative reconciliation)
 * - Per-provider circuit breakers (`closed` / `half_open` / `open`)
 * - `Retry-After` handling, exponential backoff with jitter, bounded retry & fallback budgets
 * - Context-window validation & max output token enforcement
 * - Streaming-safe error recovery (fallback only before first chunk is yielded)
 * - Strict non-replay guard for side-effectful tool operations when switching providers
 * - Fallback history recording & clean `WAITING_FOR_QUOTA` typed error/result
 */

import type {
	CostDecisionReasonCode,
	CostEvaluationDecision,
	UsageSnapshot,
} from '../../../shared/helios/cost-policy';
import {
	InferenceRequestSchema,
	RoutingPolicySchema,
	type FallbackEvent,
	type InferenceProviderId,
	type InferenceRequest,
	type InferenceResponse,
	type InferenceStreamChunk,
	type ModelCapabilityProfile,
	type ProviderCircuitState,
	type ProviderHealthSnapshot,
	type RoutingPolicy,
} from '../../../shared/helios/intelligence';
import {
	isOpenRouterFreeModel,
	isPaidOnlyWorkersAiModel,
} from '../cost-policy/catalog';
import type { CostPolicyEngine } from '../cost-policy/engine';
import {
	ProviderAdapterError,
	type AIGatewayRoutingConfig,
	type AdapterCallContext,
	type InferenceProviderAdapter,
} from './adapters';
import {
	type ProviderQuotaStatus,
	type QuotaLedger,
	type ReconcileUsageInput,
	type ReconcileUsageResult,
	type ReserveQuotaInput,
	type ReserveQuotaResult,
} from './quota-do';
import {
	ModelRegistry,
	estimateNeuronsForModel,
	estimatePromptTokens,
} from './registry';

// ========================================
// QUOTA COORDINATOR CLIENT INTERFACE
// ========================================

export interface QuotaCoordinatorClient {
	reserveQuota(input: ReserveQuotaInput): Promise<ReserveQuotaResult> | ReserveQuotaResult;
	reconcileUsage(input: ReconcileUsageInput): Promise<ReconcileUsageResult> | ReconcileUsageResult;
	releaseReservation(reservationId: string): Promise<boolean> | boolean;
	getQuotaStatus(
		providerId?: InferenceProviderId,
	): Promise<ProviderQuotaStatus[]> | ProviderQuotaStatus[];
	setProviderCooldown(
		providerId: InferenceProviderId,
		cooldownUntilMs: number | undefined,
	): Promise<void> | void;
}

export function createQuotaClientFromLedger(ledger: QuotaLedger): QuotaCoordinatorClient {
	return {
		reserveQuota: (input) => ledger.reserveQuota(input),
		reconcileUsage: (input) => ledger.reconcileUsage(input),
		releaseReservation: (reservationId) => ledger.releaseReservation(reservationId),
		getQuotaStatus: (providerId) => ledger.getQuotaStatus(providerId),
		setProviderCooldown: (providerId, cooldownUntilMs) =>
			ledger.setProviderCooldown(providerId, cooldownUntilMs),
	};
}

// ========================================
// TYPED ROUTER ERRORS & WAITING_FOR_QUOTA
// ========================================

export type IntelligenceRouterErrorCode =
	| 'WAITING_FOR_QUOTA'
	| 'COST_POLICY_BLOCKED'
	| 'NON_REPLAYABLE_SIDE_EFFECT'
	| 'CONTEXT_WINDOW_EXCEEDED'
	| 'NO_ELIGIBLE_MODEL'
	| 'ALL_PROVIDERS_FAILED'
	| 'STREAM_INTERRUPTED'
	| 'CANCELLED';

export interface ExhaustedProviderInfo {
	providerId: InferenceProviderId;
	modelId?: string;
	reason: string;
	retryAfterMs?: number;
	resetAt?: string;
}

export class IntelligenceRouterError extends Error {
	readonly code: IntelligenceRouterErrorCode;
	readonly httpStatus: number;
	readonly fallbackHistory: FallbackEvent[];

	constructor(options: {
		code: IntelligenceRouterErrorCode;
		message: string;
		httpStatus: number;
		fallbackHistory?: FallbackEvent[];
		cause?: unknown;
	}) {
		super(options.message);
		this.name = 'IntelligenceRouterError';
		this.code = options.code;
		this.httpStatus = options.httpStatus;
		this.fallbackHistory = options.fallbackHistory ?? [];
		if (options.cause !== undefined) {
			(this as { cause?: unknown }).cause = options.cause;
		}
	}
}

export class WaitingForQuotaError extends IntelligenceRouterError {
	readonly retryAfterMs: number;
	readonly resumeAt: string;
	readonly exhaustedProviders: ExhaustedProviderInfo[];

	constructor(options: {
		message: string;
		retryAfterMs: number;
		resumeAt: string;
		exhaustedProviders: ExhaustedProviderInfo[];
		fallbackHistory: FallbackEvent[];
	}) {
		super({
			code: 'WAITING_FOR_QUOTA',
			message: options.message,
			httpStatus: 429,
			fallbackHistory: options.fallbackHistory,
		});
		this.name = 'WaitingForQuotaError';
		this.retryAfterMs = options.retryAfterMs;
		this.resumeAt = options.resumeAt;
		this.exhaustedProviders = options.exhaustedProviders;
	}
}

export class CostPolicyBlockedError extends IntelligenceRouterError {
	readonly reasonCode: CostDecisionReasonCode;
	readonly decision: CostEvaluationDecision;

	constructor(decision: CostEvaluationDecision, fallbackHistory: FallbackEvent[] = []) {
		super({
			code: 'COST_POLICY_BLOCKED',
			message: decision.explanation,
			httpStatus: 403,
			fallbackHistory,
		});
		this.name = 'CostPolicyBlockedError';
		this.reasonCode = decision.reasonCode;
		this.decision = decision;
	}
}

export class NonReplayableSideEffectError extends IntelligenceRouterError {
	readonly providerId: InferenceProviderId;
	readonly modelId: string;
	readonly originalError: unknown;

	constructor(options: {
		providerId: InferenceProviderId;
		modelId: string;
		message: string;
		originalError: unknown;
		fallbackHistory: FallbackEvent[];
	}) {
		super({
			code: 'NON_REPLAYABLE_SIDE_EFFECT',
			message: options.message,
			httpStatus: 409,
			fallbackHistory: options.fallbackHistory,
			cause: options.originalError,
		});
		this.name = 'NonReplayableSideEffectError';
		this.providerId = options.providerId;
		this.modelId = options.modelId;
		this.originalError = options.originalError;
	}
}

export class ContextWindowExceededError extends IntelligenceRouterError {
	readonly estimatedPromptTokens: number;
	readonly maxContextWindow: number;

	constructor(options: {
		message: string;
		estimatedPromptTokens: number;
		maxContextWindow: number;
	}) {
		super({
			code: 'CONTEXT_WINDOW_EXCEEDED',
			message: options.message,
			httpStatus: 400,
		});
		this.name = 'ContextWindowExceededError';
		this.estimatedPromptTokens = options.estimatedPromptTokens;
		this.maxContextWindow = options.maxContextWindow;
	}
}

export type InferenceRouteOutcome =
	| {
			status: 'completed';
			response: InferenceResponse;
	  }
	| {
			status: 'WAITING_FOR_QUOTA';
			retryAfterMs: number;
			resumeAt: string;
			exhaustedProviders: ExhaustedProviderInfo[];
			fallbackHistory: FallbackEvent[];
			reason: string;
	  };

// ========================================
// CIRCUIT BREAKER STATE
// ========================================

interface ProviderCircuitRecord {
	state: ProviderCircuitState;
	consecutiveFailures: number;
	lastStatusCode?: number;
	lastError?: string;
	openedAtMs?: number;
	cooldownUntilMs?: number;
	totalLatencyMs: number;
	latencySamples: number;
}

// ========================================
// ROUTER OPTIONS & DEFAULTS
// ========================================

export const DEFAULT_FREE_ROUTING_POLICY: RoutingPolicy = RoutingPolicySchema.parse({
	id: 'helios-default-free',
	name: 'Helios Default Zero-Cost Routing Policy',
	strategy: 'free_priority',
	providerOrder: ['groq', 'openrouter', 'workers_ai', 'ollama', 'gemini', 'nvidia_nim'],
	requireToolCalls: false,
	requireStructuredOutput: false,
	maxFallbackAttempts: 6,
	blockReplayOnSideEffects: true,
	enforceFreeOnly: true,
	allowLocalOllamaFallback: true,
	gatewayByokOnly: true,
});

export interface IntelligenceRouterOptions {
	costPolicyEngine: CostPolicyEngine;
	registry?: ModelRegistry;
	quotaCoordinator: QuotaCoordinatorClient;
	adapters: Partial<Record<InferenceProviderId, InferenceProviderAdapter>>;
	defaultRoutingPolicy?: Partial<RoutingPolicy>;
	aiGateway?: AIGatewayRoutingConfig;
	/** Max retries on the same candidate before failing over (bounded retry budget). */
	maxRetriesPerCandidate?: number;
	baseRetryDelayMs?: number;
	maxRetryDelayMs?: number;
	/** Max inline wait for a Retry-After header before immediately failing over to another provider. */
	maxInlineRetryAfterMs?: number;
	/** Consecutive failures required to open a provider circuit breaker. */
	circuitFailureThreshold?: number;
	/** Cooldown duration in ms before an open circuit moves to half_open. */
	circuitCooldownMs?: number;
	/** Default request timeout per provider attempt. */
	requestTimeoutMs?: number;
	/** Max fallback events retained in router ring buffer. */
	maxFallbackHistoryEntries?: number;
	/** Optional callback invoked whenever a fallback occurs. */
	onFallbackEvent?: (event: FallbackEvent) => void;
	/** Injectable clock for deterministic tests. */
	now?: () => number;
	/** Injectable sleep function for deterministic tests (defaults to setTimeout). */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** Injectable RNG [0, 1) for deterministic jitter tests. */
	random?: () => number;
}

export interface RouteCallOptions {
	signal?: AbortSignal;
	routingPolicy?: Partial<RoutingPolicy>;
	timeoutMs?: number;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error('Aborted during backoff sleep'));
			return;
		}
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(new Error('Aborted during backoff sleep'));
		};
		const timer = setTimeout(() => {
			if (signal) signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		if (signal) {
			signal.addEventListener('abort', onAbort, { once: true });
		}
	});
}

function inferProviderFromExplicitModel(modelId: string): InferenceProviderId | undefined {
	const trimmed = modelId.trim();
	if (trimmed.includes(':')) {
		const prefix = trimmed.slice(0, trimmed.indexOf(':')) as InferenceProviderId;
		const validPrefixes: readonly InferenceProviderId[] = [
			'groq',
			'workers_ai',
			'openrouter',
			'gemini',
			'nvidia_nim',
			'ollama',
			'openai_compatible',
		];
		if (validPrefixes.includes(prefix)) {
			return prefix;
		}
	}
	if (trimmed.startsWith('@cf/') || trimmed.startsWith('@hf/')) {
		return 'workers_ai';
	}
	if (trimmed.endsWith(':free')) {
		return 'openrouter';
	}
	if (trimmed.startsWith('gemini-')) {
		return 'gemini';
	}
	return undefined;
}

function stripProviderPrefix(modelId: string, providerId: InferenceProviderId): string {
	const prefix = `${providerId}:`;
	return modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId;
}

function isAutoModelSelector(model?: string): boolean {
	if (!model) return true;
	const normalized = model.trim().toLowerCase();
	return (
		normalized === '' ||
		normalized === 'auto' ||
		normalized === 'helios/auto-free' ||
		normalized === 'helios/default'
	);
}

export class IntelligenceRouter {
	private readonly costPolicy: CostPolicyEngine;
	private readonly registry: ModelRegistry;
	private readonly quota: QuotaCoordinatorClient;
	private readonly adapters = new Map<InferenceProviderId, InferenceProviderAdapter>();
	private readonly defaultPolicy: RoutingPolicy;
	private readonly aiGateway?: AIGatewayRoutingConfig;
	private readonly maxRetriesPerCandidate: number;
	private readonly baseRetryDelayMs: number;
	private readonly maxRetryDelayMs: number;
	private readonly maxInlineRetryAfterMs: number;
	private readonly circuitFailureThreshold: number;
	private readonly circuitCooldownMs: number;
	private readonly requestTimeoutMs: number;
	private readonly maxFallbackHistoryEntries: number;
	private readonly onFallbackEvent?: (event: FallbackEvent) => void;
	private readonly now: () => number;
	private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	private readonly random: () => number;

	private readonly circuits = new Map<InferenceProviderId, ProviderCircuitRecord>();
	private readonly fallbackHistory: FallbackEvent[] = [];
	private roundRobinCounter = 0;

	constructor(options: IntelligenceRouterOptions) {
		this.costPolicy = options.costPolicyEngine;
		this.registry = options.registry ?? new ModelRegistry();
		this.quota = options.quotaCoordinator;
		this.defaultPolicy = RoutingPolicySchema.parse({
			...DEFAULT_FREE_ROUTING_POLICY,
			...options.defaultRoutingPolicy,
		});
		this.aiGateway = options.aiGateway;
		this.maxRetriesPerCandidate = Math.max(0, options.maxRetriesPerCandidate ?? 1);
		this.baseRetryDelayMs = Math.max(0, options.baseRetryDelayMs ?? 200);
		this.maxRetryDelayMs = Math.max(this.baseRetryDelayMs, options.maxRetryDelayMs ?? 2_000);
		this.maxInlineRetryAfterMs = Math.max(0, options.maxInlineRetryAfterMs ?? 2_000);
		this.circuitFailureThreshold = Math.max(1, options.circuitFailureThreshold ?? 3);
		this.circuitCooldownMs = Math.max(1_000, options.circuitCooldownMs ?? 30_000);
		this.requestTimeoutMs = Math.max(500, options.requestTimeoutMs ?? 45_000);
		this.maxFallbackHistoryEntries = Math.max(10, options.maxFallbackHistoryEntries ?? 200);
		this.onFallbackEvent = options.onFallbackEvent;
		this.now = options.now ?? (() => Date.now());
		this.sleep = options.sleep ?? defaultSleep;
		this.random = options.random ?? (() => Math.random());

		for (const [pid, adapter] of Object.entries(options.adapters)) {
			if (adapter) {
				this.adapters.set(pid as InferenceProviderId, adapter);
			}
		}
	}

	registerAdapter(adapter: InferenceProviderAdapter): void {
		this.adapters.set(adapter.providerId, adapter);
	}

	getRegistry(): ModelRegistry {
		return this.registry;
	}

	getCostPolicyEngine(): CostPolicyEngine {
		return this.costPolicy;
	}

	getFallbackHistory(): FallbackEvent[] {
		return [...this.fallbackHistory];
	}

	// ========================================
	// CIRCUIT BREAKER HELPERS
	// ========================================

	private getOrCreateCircuit(providerId: InferenceProviderId): ProviderCircuitRecord {
		let rec = this.circuits.get(providerId);
		if (!rec) {
			rec = {
				state: 'closed',
				consecutiveFailures: 0,
				totalLatencyMs: 0,
				latencySamples: 0,
			};
			this.circuits.set(providerId, rec);
		}
		return rec;
	}

	private evaluateCircuit(providerId: InferenceProviderId, nowMs: number): {
		allowed: boolean;
		state: ProviderCircuitState;
		retryAfterMs?: number;
	} {
		const rec = this.getOrCreateCircuit(providerId);
		if (rec.state === 'open') {
			if (rec.cooldownUntilMs !== undefined && nowMs >= rec.cooldownUntilMs) {
				rec.state = 'half_open';
				return { allowed: true, state: 'half_open' };
			}
			const retryAfterMs =
				rec.cooldownUntilMs !== undefined
					? Math.max(1_000, rec.cooldownUntilMs - nowMs)
					: this.circuitCooldownMs;
			return { allowed: false, state: 'open', retryAfterMs };
		}
		return { allowed: true, state: rec.state };
	}

	private recordCircuitSuccess(providerId: InferenceProviderId, latencyMs: number): void {
		const rec = this.getOrCreateCircuit(providerId);
		rec.state = 'closed';
		rec.consecutiveFailures = 0;
		rec.lastError = undefined;
		rec.lastStatusCode = 200;
		rec.openedAtMs = undefined;
		rec.cooldownUntilMs = undefined;
		rec.totalLatencyMs += Math.max(0, latencyMs);
		rec.latencySamples += 1;
	}

	private recordCircuitFailure(
		providerId: InferenceProviderId,
		error: ProviderAdapterError,
		nowMs: number,
	): void {
		const rec = this.getOrCreateCircuit(providerId);
		rec.consecutiveFailures += 1;
		rec.lastStatusCode = error.httpStatus;
		rec.lastError = error.message;

		const shouldTrip =
			rec.state === 'half_open' ||
			rec.consecutiveFailures >= this.circuitFailureThreshold ||
			error.code === 'quota_exhausted' ||
			error.code === 'auth_failed' ||
			error.code === 'payment_required';

		if (shouldTrip) {
			rec.state = 'open';
			rec.openedAtMs = nowMs;
			const cooldownMs = Math.max(error.retryAfterMs ?? 0, this.circuitCooldownMs);
			rec.cooldownUntilMs = nowMs + cooldownMs;
		}
	}

	async getProviderHealthSnapshots(): Promise<ProviderHealthSnapshot[]> {
		const nowMs = this.now();
		const nowIso = new Date(nowMs).toISOString();
		const quotaStatuses = await this.quota.getQuotaStatus();
		const quotaByProvider = new Map(quotaStatuses.map((s) => [s.providerId, s]));

		const providerIds = new Set<InferenceProviderId>([
			...this.adapters.keys(),
			...this.circuits.keys(),
		]);

		const snapshots: ProviderHealthSnapshot[] = [];
		for (const providerId of providerIds) {
			const circuitEval = this.evaluateCircuit(providerId, nowMs);
			const rec = this.getOrCreateCircuit(providerId);
			const qStatus = quotaByProvider.get(providerId);
			const killStatus = this.costPolicy.isProviderKilled(providerId, nowMs);

			snapshots.push({
				providerId,
				circuitState: circuitEval.state,
				healthy:
					!killStatus.disabled &&
					circuitEval.state !== 'open' &&
					!(qStatus?.exhausted ?? false),
				consecutiveFailures: rec.consecutiveFailures,
				lastStatusCode: rec.lastStatusCode,
				lastError: rec.lastError,
				avgLatencyMs:
					rec.latencySamples > 0
						? Math.round((rec.totalLatencyMs / rec.latencySamples) * 100) / 100
						: undefined,
				cooldownUntil:
					rec.cooldownUntilMs !== undefined && rec.cooldownUntilMs > nowMs
						? new Date(rec.cooldownUntilMs).toISOString()
						: qStatus?.cooldownUntil,
				quotaExhausted: qStatus?.exhausted ?? false,
				quotaResetAt: qStatus?.nextResetAt,
				checkedAt: nowIso,
			});
		}
		return snapshots;
	}

	// ========================================
	// CANDIDATE RESOLUTION & PRE-FLIGHT POLICY CHECKS
	// ========================================

	private checkExplicitModelBeforeSelection(
		request: InferenceRequest,
		policy: RoutingPolicy,
		estimatedPromptTokens: number,
	): void {
		const nowMs = this.now();
		// Check global kill switch upfront so callers immediately receive BLOCKED_GLOBAL_KILL_SWITCH
		const ks = this.costPolicy.getKillSwitchState();
		if (ks.globalHalted) {
			const decision = this.costPolicy.evaluate(
				{
					action: 'inference',
					providerId: request.preferredProviders?.[0] ?? policy.providerOrder[0] ?? 'groq',
					modelId: request.model,
					classification: 'permanent_recurring',
					estimatedOutOfPocketUsd: 0,
					isFallback: false,
					requiresPaidUpgrade: false,
					isPrototypingOnly: false,
					confidentialRepo: request.dataGovernance?.confidentialRepo ?? false,
					region: request.dataGovernance?.region,
				},
				{ nowMs },
			);
			throw new CostPolicyBlockedError(decision);
		}

		if (isAutoModelSelector(request.model)) {
			return;
		}

		const requested = request.model as string;
		const matchedProfiles = this.registry.findModelsByIdentifier(requested);

		if (matchedProfiles.length > 0) {
			const largestCtx = Math.max(...matchedProfiles.map((p) => p.contextWindow));
			if (estimatedPromptTokens > largestCtx) {
				throw new ContextWindowExceededError({
					message: `Estimated prompt (${estimatedPromptTokens} tokens) exceeds context window (${largestCtx}) for requested model '${requested}'.`,
					estimatedPromptTokens,
					maxContextWindow: largestCtx,
				});
			}

			// If every matched profile is blocked by CostPolicyEngine, surface the policy decision explicitly.
			const decisions = matchedProfiles.map((profile) =>
				this.evaluateProfilePolicy(profile, request, false, nowMs),
			);
			if (decisions.every((d) => !d.allowed)) {
				throw new CostPolicyBlockedError(decisions[0]);
			}
			return;
		}

		// Unknown / unregistered explicit model: infer provider and evaluate fail-closed via CostPolicyEngine!
		const inferredProvider =
			inferProviderFromExplicitModel(requested) ??
			request.preferredProviders?.[0] ??
			'openai_compatible';
		const rawModelId = stripProviderPrefix(requested, inferredProvider);

		let classification: 'permanent_recurring' | 'paid_only' | 'time_limited_trial' | 'unknown' =
			'unknown';
		if (inferredProvider === 'workers_ai' && isPaidOnlyWorkersAiModel(rawModelId)) {
			classification = 'paid_only';
		} else if (inferredProvider === 'openrouter' && !isOpenRouterFreeModel(rawModelId)) {
			classification = 'paid_only';
		} else if (inferredProvider === 'nvidia_nim') {
			classification = 'time_limited_trial';
		}

		const decision = this.costPolicy.evaluate(
			{
				action: 'inference',
				providerId: inferredProvider,
				modelId: rawModelId,
				classification,
				estimatedOutOfPocketUsd: classification === 'paid_only' ? 0.01 : 0,
				estimatedTokens: estimatedPromptTokens,
				isFallback: false,
				requiresPaidUpgrade: false,
				isPrototypingOnly: inferredProvider === 'nvidia_nim',
				region: request.dataGovernance?.region,
				confidentialRepo: request.dataGovernance?.confidentialRepo ?? false,
				userId: request.userId,
				projectId: request.projectId,
				taskId: request.taskId,
			},
			{
				isEeaOrUkOrCh: request.dataGovernance?.isEeaOrUkOrCh,
				nowMs,
			},
		);

		if (!decision.allowed) {
			throw new CostPolicyBlockedError(decision);
		}
	}

	private evaluateProfilePolicy(
		profile: ModelCapabilityProfile,
		request: InferenceRequest,
		isFallback: boolean,
		nowMs: number,
	): CostEvaluationDecision {
		return this.costPolicy.evaluate(
			{
				action: 'inference',
				providerId: profile.providerId,
				modelId: profile.modelId,
				classification: profile.classification,
				estimatedOutOfPocketUsd: profile.freeEligible ? 0 : 0.01,
				isFallback,
				requiresPaidUpgrade: false,
				isPrototypingOnly: profile.prototypingOnly,
				region: request.dataGovernance?.region,
				confidentialRepo:
					request.dataGovernance?.confidentialRepo === true ||
					request.dataGovernance?.containsPiiOrSecrets === true,
				userId: request.userId,
				projectId: request.projectId,
				taskId: request.taskId,
			},
			{
				isEeaOrUkOrCh: request.dataGovernance?.isEeaOrUkOrCh,
				trainsOnFreeInputs: profile.dataRetentionPolicy === 'trains_on_free_inputs',
				verifiedZeroCostEndpoint:
					profile.providerId === 'ollama' ||
					(profile.providerId === 'openai_compatible' && profile.freeEligible),
				nowMs,
			},
		);
	}

	private selectCandidates(
		request: InferenceRequest,
		policy: RoutingPolicy,
		estimatedPromptTokens: number,
		stream: boolean,
	): ModelCapabilityProfile[] {
		const costPolicyConfig = this.costPolicy.getPolicy();
		const hasTools = Boolean(request.tools && request.tools.length > 0);
		const needsStructured = Boolean(
			request.responseFormat && request.responseFormat.type !== 'text',
		);
		const needsVision = request.messages.some(
			(m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'),
		);

		const availableProviders = new Set<InferenceProviderId>(this.adapters.keys());
		const excludedProviders = [...(request.excludedProviders ?? [])];
		if (!policy.allowLocalOllamaFallback && !excludedProviders.includes('ollama')) {
			excludedProviders.push('ollama');
		}

		const offset =
			policy.strategy === 'round_robin_free' ? this.roundRobinCounter++ : undefined;

		const ranked = this.registry.selectCandidates({
			requestedModel: request.model,
			taskCategory: request.taskCategory,
			strategy: policy.strategy,
			providerOrder: policy.providerOrder,
			preferredProviders: request.preferredProviders,
			excludedProviders,
			availableProviders,
			requireToolCalls: policy.requireToolCalls || hasTools,
			requireStructuredOutput: policy.requireStructuredOutput || needsStructured,
			requireStreaming: stream,
			requireVision: needsVision,
			estimatedPromptTokens,
			desiredMaxOutputTokens: request.maxTokens,
			minContextWindow: policy.minContextWindow,
			freeOnly: policy.enforceFreeOnly || costPolicyConfig.FREE_ONLY,
			allowPrototypingProviders: costPolicyConfig.allowPrototypingProviders,
			allowEeaGeminiFree: costPolicyConfig.allowEeaGeminiFree,
			dataGovernance: request.dataGovernance,
			roundRobinOffset: offset,
		});

		return ranked.map((r) => r.profile);
	}

	private recordFallback(event: FallbackEvent, requestHistory: FallbackEvent[]): void {
		requestHistory.push(event);
		this.fallbackHistory.push(event);
		if (this.fallbackHistory.length > this.maxFallbackHistoryEntries) {
			this.fallbackHistory.splice(
				0,
				this.fallbackHistory.length - this.maxFallbackHistoryEntries,
			);
		}
		this.onFallbackEvent?.(event);
	}

	private computeBackoffDelayMs(attempt: number, retryAfterMs?: number): number {
		if (retryAfterMs !== undefined && retryAfterMs > 0) {
			return retryAfterMs;
		}
		const expDelay = Math.min(this.maxRetryDelayMs, this.baseRetryDelayMs * 2 ** attempt);
		const jitter = expDelay * 0.25 * this.random();
		return Math.round(expDelay + jitter);
	}

	private shouldBlockReplayAfterDispatch(
		request: InferenceRequest,
		policy: RoutingPolicy,
		error: ProviderAdapterError,
		chunksYielded: number,
	): boolean {
		if (chunksYielded > 0) {
			return true;
		}
		if (!policy.blockReplayOnSideEffects) {
			return false;
		}
		// Explicit side-effectful request flag: once dispatched to a provider, NEVER replay on fallback.
		if (request.nonReplayableSideEffects) {
			return true;
		}
		// Non-replayable tool definitions: block replay on ambiguous/post-dispatch errors where tool invocation may have started.
		const hasNonReplayableTool = Boolean(request.tools?.some((t) => t.replaySafe === false));
		if (hasNonReplayableTool) {
			const ambiguousError =
				error.code === 'provider_error' ||
				error.code === 'timeout' ||
				error.fallbackReason === 'network_error';
			if (ambiguousError) {
				return true;
			}
		}
		return false;
	}

	private recordCostPolicyUsage(
		profile: ModelCapabilityProfile,
		request: InferenceRequest,
		usage: InferenceResponse['usage'],
		rawHeaders: Record<string, string> | undefined,
		nowMs: number,
	): void {
		const iso = new Date(nowMs).toISOString();
		const snapshot: UsageSnapshot = {
			id: `usnap-${crypto.randomUUID()}`,
			providerId: profile.providerId,
			modelId: profile.modelId,
			userId: request.userId,
			projectId: request.projectId,
			source: usage.source,
			window: 'day',
			windowStart: iso,
			windowEnd: iso,
			requestsUsed: 1,
			inputTokensUsed: usage.promptTokens,
			outputTokensUsed: usage.completionTokens,
			neuronsUsed: usage.neuronsUsed,
			estimatedOutOfPocketUsd: 0,
			rawHeaders,
			capturedAt: iso,
		};
		this.costPolicy.recordUsageSnapshot(snapshot);
	}

	// ========================================
	// NON-STREAMING COMPLETION
	// ========================================

	async complete(
		rawRequest: InferenceRequest,
		options: RouteCallOptions = {},
	): Promise<InferenceResponse> {
		const request = InferenceRequestSchema.parse(rawRequest);
		const policy = RoutingPolicySchema.parse({
			...this.defaultPolicy,
			...options.routingPolicy,
		});

		const estimatedPromptTokens = estimatePromptTokens(request.messages, request.tools);
		this.checkExplicitModelBeforeSelection(request, policy, estimatedPromptTokens);

		const candidates = this.selectCandidates(request, policy, estimatedPromptTokens, false);
		const requestFallbacks: FallbackEvent[] = [];
		const exhaustedProviders: ExhaustedProviderInfo[] = [];
		const blockedDecisions: CostEvaluationDecision[] = [];
		let lastError: Error | undefined;

		if (candidates.length === 0) {
			throw new IntelligenceRouterError({
				code: 'NO_ELIGIBLE_MODEL',
				message: `No eligible free-tier model matched request '${request.requestId}' (model=${request.model ?? 'auto'}, promptTokens=${estimatedPromptTokens}).`,
				httpStatus: 503,
			});
		}

		const skippedProviders = new Set<InferenceProviderId>();
		const maxFallbackSteps = policy.maxFallbackAttempts + 1;
		let attemptIndex = 0;

		for (let i = 0; i < candidates.length && attemptIndex < maxFallbackSteps; i += 1) {
			const profile = candidates[i];
			if (skippedProviders.has(profile.providerId)) {
				continue;
			}
			const nextDifferentProviderProfile = candidates
				.slice(i + 1)
				.find(
					(c) =>
						c.providerId !== profile.providerId &&
						!skippedProviders.has(c.providerId),
				);
			const nextAnyProfile = candidates
				.slice(i + 1)
				.find((c) => !skippedProviders.has(c.providerId));
			const adapter = this.adapters.get(profile.providerId);
			if (!adapter) continue;

			const isFallback = attemptIndex > 0;
			const nowMs = this.now();

			// 1. Server-side CostPolicyEngine evaluation (hard gate on every candidate)
			const policyDecision = this.evaluateProfilePolicy(profile, request, isFallback, nowMs);
			if (!policyDecision.allowed) {
				blockedDecisions.push(policyDecision);
				if (
					policyDecision.reasonCode === 'BLOCKED_PROVIDER_KILL_SWITCH' ||
					policyDecision.reasonCode === 'BLOCKED_GLOBAL_KILL_SWITCH' ||
					policyDecision.reasonCode === 'BLOCKED_REGIONAL_POLICY' ||
					policyDecision.reasonCode === 'BLOCKED_PROTOTYPING_POLICY'
				) {
					skippedProviders.add(profile.providerId);
				}
				const targetNext = skippedProviders.has(profile.providerId)
					? nextDifferentProviderProfile
					: nextAnyProfile;
				this.recordFallback(
					{
						id: `fb-${crypto.randomUUID()}`,
						requestId: request.requestId,
						fromProvider: profile.providerId,
						fromModel: profile.modelId,
						toProvider: targetNext?.providerId,
						toModel: targetNext?.modelId,
						reason: 'policy_blocked',
						errorMessage: policyDecision.explanation,
						latencyMs: 0,
						occurredAt: new Date(nowMs).toISOString(),
					},
					requestFallbacks,
				);
				continue;
			}

			// 2. Context-window & max output token clamping
			const availableOutputBudget = profile.contextWindow - estimatedPromptTokens;
			if (availableOutputBudget <= 0) {
				this.recordFallback(
					{
						id: `fb-${crypto.randomUUID()}`,
						requestId: request.requestId,
						fromProvider: profile.providerId,
						fromModel: profile.modelId,
						toProvider: nextAnyProfile?.providerId,
						toModel: nextAnyProfile?.modelId,
						reason: 'payload_too_large_413',
						errorMessage: `Prompt (${estimatedPromptTokens} tokens) exceeds ${profile.modelId} context (${profile.contextWindow})`,
						latencyMs: 0,
						occurredAt: new Date(nowMs).toISOString(),
					},
					requestFallbacks,
				);
				continue;
			}

			const clampedMaxTokens = Math.min(
				request.maxTokens ?? Math.min(2_048, profile.maxOutputTokens),
				profile.maxOutputTokens,
				availableOutputBudget,
			);

			// 3. Circuit breaker check
			const circuit = this.evaluateCircuit(profile.providerId, nowMs);
			if (!circuit.allowed) {
				skippedProviders.add(profile.providerId);
				exhaustedProviders.push({
					providerId: profile.providerId,
					modelId: profile.modelId,
					reason: `Circuit breaker OPEN for ${profile.providerId}`,
					retryAfterMs: circuit.retryAfterMs,
					resetAt:
						circuit.retryAfterMs !== undefined
							? new Date(nowMs + circuit.retryAfterMs).toISOString()
							: undefined,
				});
				this.recordFallback(
					{
						id: `fb-${crypto.randomUUID()}`,
						requestId: request.requestId,
						fromProvider: profile.providerId,
						fromModel: profile.modelId,
						toProvider: nextDifferentProviderProfile?.providerId,
						toModel: nextDifferentProviderProfile?.modelId,
						reason: 'circuit_open',
						errorMessage: `Circuit breaker open for ${profile.providerId}`,
						latencyMs: 0,
						occurredAt: new Date(nowMs).toISOString(),
					},
					requestFallbacks,
				);
				continue;
			}

			// 4. Atomic quota reservation
			const estimatedNeurons =
				profile.providerId === 'workers_ai'
					? estimateNeuronsForModel(profile, estimatedPromptTokens, clampedMaxTokens)
					: 0;
			const reservationResult = await this.quota.reserveQuota({
				userId: request.userId ?? 'anonymous',
				projectId: request.projectId,
				taskId: request.taskId,
				providerId: profile.providerId,
				modelId: profile.modelId,
				estimatedInputTokens: estimatedPromptTokens,
				estimatedOutputTokens: clampedMaxTokens,
				estimatedNeurons,
				nowMs,
			});

			if (!reservationResult.granted || !reservationResult.reservation) {
				skippedProviders.add(profile.providerId);
				if (reservationResult.deniedDimension === 'kill_switch') {
					blockedDecisions.push(
						this.costPolicy.evaluate(
							{
								action: 'inference',
								providerId: profile.providerId,
								modelId: profile.modelId,
								classification: profile.classification,
								estimatedOutOfPocketUsd: 0,
								isFallback,
								requiresPaidUpgrade: false,
								isPrototypingOnly: profile.prototypingOnly,
								confidentialRepo: request.dataGovernance?.confidentialRepo ?? false,
							},
							{ nowMs, quotaExhausted: false },
						),
					);
				} else {
					exhaustedProviders.push({
						providerId: profile.providerId,
						modelId: profile.modelId,
						reason: reservationResult.reason ?? 'Quota exhausted',
						retryAfterMs: reservationResult.retryAfterMs,
						resetAt: reservationResult.resetAt,
					});
				}
				this.recordFallback(
					{
						id: `fb-${crypto.randomUUID()}`,
						requestId: request.requestId,
						fromProvider: profile.providerId,
						fromModel: profile.modelId,
						toProvider: nextDifferentProviderProfile?.providerId,
						toModel: nextDifferentProviderProfile?.modelId,
						reason:
							reservationResult.deniedDimension === 'prompt_too_large'
								? 'payload_too_large_413'
								: reservationResult.deniedDimension === 'kill_switch'
									? 'policy_blocked'
									: 'quota_exhausted',
						errorMessage: reservationResult.reason ?? 'Quota reservation denied',
						latencyMs: 0,
						occurredAt: new Date(nowMs).toISOString(),
					},
					requestFallbacks,
				);
				continue;
			}

			attemptIndex += 1;
			let activeReservationId: string | undefined = reservationResult.reservation.id;
			const effectiveRequest: InferenceRequest = {
				...request,
				maxTokens: clampedMaxTokens,
				stream: false,
			};

			// 5. Bounded retry loop on this candidate
			const maxRetries =
				policy.blockReplayOnSideEffects && request.nonReplayableSideEffects
					? 0
					: this.maxRetriesPerCandidate;

			for (let retry = 0; retry <= maxRetries; retry += 1) {
				if (options.signal?.aborted) {
					if (activeReservationId) {
						await this.quota.releaseReservation(activeReservationId);
						activeReservationId = undefined;
					}
					throw new IntelligenceRouterError({
						code: 'CANCELLED',
						message: `Request '${request.requestId}' was cancelled`,
						httpStatus: 499,
						fallbackHistory: requestFallbacks,
					});
				}

				const attemptStartMs = this.now();
				const adapterCtx: AdapterCallContext = {
					signal: options.signal,
					aiGateway: this.aiGateway,
					timeoutMs: options.timeoutMs ?? this.requestTimeoutMs,
					freeOnly: policy.enforceFreeOnly || this.costPolicy.getPolicy().FREE_ONLY,
				};

				try {
					const completion = await adapter.complete(effectiveRequest, profile, adapterCtx);
					const finishedMs = this.now();
					const latencyMs = Math.max(
						completion.response.latencyMs,
						finishedMs - attemptStartMs,
					);

					this.recordCircuitSuccess(profile.providerId, latencyMs);
					this.registry.recordInvocationMetric(profile.providerId, profile.modelId, {
						latencyMs,
						success: true,
						timestampMs: finishedMs,
					});

					const usage = completion.response.usage;
					const usageMissing =
						usage.source === 'local_estimate' &&
						usage.promptTokens === 0 &&
						usage.completionTokens === 0;

					if (activeReservationId) {
						await this.quota.reconcileUsage({
							reservationId: activeReservationId,
							actualInputTokens: usageMissing ? undefined : usage.promptTokens,
							actualOutputTokens: usageMissing ? undefined : usage.completionTokens,
							actualNeurons: usageMissing ? undefined : usage.neuronsUsed,
							source: usage.source,
							usageMissing,
							nowMs: finishedMs,
						});
						activeReservationId = undefined;
					}

					this.recordCostPolicyUsage(
						profile,
						request,
						usage,
						completion.rawHeaders,
						finishedMs,
					);

					return {
						...completion.response,
						latencyMs,
						fallbackCount: requestFallbacks.length,
						fallbackChain: requestFallbacks.length > 0 ? requestFallbacks : undefined,
					};
				} catch (rawErr) {
					const failMs = this.now();
					const latencyMs = Math.max(0, failMs - attemptStartMs);
					const adapterErr =
						rawErr instanceof ProviderAdapterError
							? rawErr
							: new ProviderAdapterError({
									code: 'provider_error',
									providerId: profile.providerId,
									modelId: profile.modelId,
									message: rawErr instanceof Error ? rawErr.message : String(rawErr),
									cause: rawErr,
								});

					lastError = adapterErr;
					this.registry.recordInvocationMetric(profile.providerId, profile.modelId, {
						latencyMs,
						success: false,
						timestampMs: failMs,
					});

					if (adapterErr.code === 'cancelled') {
						if (activeReservationId) {
							await this.quota.releaseReservation(activeReservationId);
							activeReservationId = undefined;
						}
						throw new IntelligenceRouterError({
							code: 'CANCELLED',
							message: adapterErr.message,
							httpStatus: 499,
							fallbackHistory: requestFallbacks,
							cause: adapterErr,
						});
					}

					// STRICT NON-REPLAY GUARD: prevent replaying side-effectful operations across providers!
					if (this.shouldBlockReplayAfterDispatch(request, policy, adapterErr, 0)) {
						if (activeReservationId) {
							await this.quota.reconcileUsage({
								reservationId: activeReservationId,
								ambiguous: true,
								nowMs: failMs,
							});
							activeReservationId = undefined;
						}
						this.recordCircuitFailure(profile.providerId, adapterErr, failMs);
						throw new NonReplayableSideEffectError({
							providerId: profile.providerId,
							modelId: profile.modelId,
							message: `Refused to retry or switch providers after dispatching non-replayable side-effectful operation on ${profile.providerId}/${profile.modelId}: ${adapterErr.message}`,
							originalError: adapterErr,
							fallbackHistory: requestFallbacks,
						});
					}

					// Rate-limit / quota tracking
					if (adapterErr.code === 'rate_limited' || adapterErr.code === 'quota_exhausted') {
						const cooldownMs =
							adapterErr.retryAfterMs ??
							(adapterErr.code === 'quota_exhausted' ? 60_000 : 15_000);
						const canInlineRetry =
							adapterErr.code === 'rate_limited' &&
							retry < maxRetries &&
							cooldownMs <= this.maxInlineRetryAfterMs;

						if (canInlineRetry) {
							const delayMs = this.computeBackoffDelayMs(retry, adapterErr.retryAfterMs);
							await this.sleep(delayMs, options.signal);
							continue;
						}

						skippedProviders.add(profile.providerId);
						await this.quota.setProviderCooldown(
							profile.providerId,
							failMs + cooldownMs,
						);
						exhaustedProviders.push({
							providerId: profile.providerId,
							modelId: profile.modelId,
							reason: adapterErr.message,
							retryAfterMs: cooldownMs,
							resetAt: new Date(failMs + cooldownMs).toISOString(),
						});
					} else if (adapterErr.retryable && retry < maxRetries) {
						const delayMs = this.computeBackoffDelayMs(retry, adapterErr.retryAfterMs);
						await this.sleep(delayMs, options.signal);
						continue;
					} else if (
						adapterErr.code === 'auth_failed' ||
						adapterErr.code === 'payment_required'
					) {
						skippedProviders.add(profile.providerId);
					}

					// Settle reservation: release cleanly for unambiguous pre-execution errors; conservatively charge for ambiguous 5xx/timeout.
					if (activeReservationId) {
						const preExecutionRejection =
							adapterErr.code === 'rate_limited' ||
							adapterErr.code === 'quota_exhausted' ||
							adapterErr.code === 'payment_required' ||
							adapterErr.code === 'auth_failed' ||
							adapterErr.code === 'context_exceeded' ||
							adapterErr.code === 'policy_blocked';
						if (preExecutionRejection) {
							await this.quota.releaseReservation(activeReservationId);
						} else {
							await this.quota.reconcileUsage({
								reservationId: activeReservationId,
								ambiguous: true,
								nowMs: failMs,
							});
						}
						activeReservationId = undefined;
					}

					this.recordCircuitFailure(profile.providerId, adapterErr, failMs);
					const fallbackTarget = skippedProviders.has(profile.providerId)
						? nextDifferentProviderProfile
						: nextAnyProfile;
					this.recordFallback(
						{
							id: `fb-${crypto.randomUUID()}`,
							requestId: request.requestId,
							fromProvider: profile.providerId,
							fromModel: profile.modelId,
							toProvider: fallbackTarget?.providerId,
							toModel: fallbackTarget?.modelId,
							reason: adapterErr.fallbackReason,
							httpStatus: adapterErr.httpStatus,
							errorMessage: adapterErr.message,
							latencyMs,
							occurredAt: new Date(failMs).toISOString(),
						},
						requestFallbacks,
					);
					break;
				}
			}
		}

		// Clean WAITING_FOR_QUOTA result if all eligible providers were exhausted due to quota/rate limits.
		if (exhaustedProviders.length > 0) {
			const retryDelays = exhaustedProviders
				.map((e) => e.retryAfterMs)
				.filter((ms): ms is number => ms !== undefined && ms > 0);
			const minRetryMs = retryDelays.length > 0 ? Math.min(...retryDelays) : 60_000;
			const resumeAt = new Date(this.now() + minRetryMs).toISOString();

			throw new WaitingForQuotaError({
				message: `All eligible free-tier providers are currently exhausted (${exhaustedProviders.map((e) => e.providerId).join(', ')}). Resume after ${resumeAt}.`,
				retryAfterMs: minRetryMs,
				resumeAt,
				exhaustedProviders,
				fallbackHistory: requestFallbacks,
			});
		}

		if (blockedDecisions.length > 0) {
			throw new CostPolicyBlockedError(blockedDecisions[0], requestFallbacks);
		}

		throw new IntelligenceRouterError({
			code: 'ALL_PROVIDERS_FAILED',
			message: lastError?.message ?? 'All eligible inference providers failed',
			httpStatus: 502,
			fallbackHistory: requestFallbacks,
			cause: lastError,
		});
	}

	/**
	 * Non-throwing convenience wrapper that returns a discriminated union
	 * cleanly surfacing `WAITING_FOR_QUOTA` for durable workflow schedulers.
	 */
	async completeOrWait(
		rawRequest: InferenceRequest,
		options: RouteCallOptions = {},
	): Promise<InferenceRouteOutcome> {
		try {
			const response = await this.complete(rawRequest, options);
			return { status: 'completed', response };
		} catch (error) {
			if (error instanceof WaitingForQuotaError) {
				return {
					status: 'WAITING_FOR_QUOTA',
					retryAfterMs: error.retryAfterMs,
					resumeAt: error.resumeAt,
					exhaustedProviders: error.exhaustedProviders,
					fallbackHistory: error.fallbackHistory,
					reason: error.message,
				};
			}
			throw error;
		}
	}

	// ========================================
	// STREAMING COMPLETION (STREAMING-SAFE RECOVERY)
	// ========================================

	async *stream(
		rawRequest: InferenceRequest,
		options: RouteCallOptions = {},
	): AsyncIterable<InferenceStreamChunk> {
		const request = InferenceRequestSchema.parse({ ...rawRequest, stream: true });
		const policy = RoutingPolicySchema.parse({
			...this.defaultPolicy,
			...options.routingPolicy,
		});

		const estimatedPromptTokens = estimatePromptTokens(request.messages, request.tools);
		this.checkExplicitModelBeforeSelection(request, policy, estimatedPromptTokens);

		const candidates = this.selectCandidates(request, policy, estimatedPromptTokens, true);
		const requestFallbacks: FallbackEvent[] = [];
		const exhaustedProviders: ExhaustedProviderInfo[] = [];
		const blockedDecisions: CostEvaluationDecision[] = [];
		let lastError: Error | undefined;

		if (candidates.length === 0) {
			throw new IntelligenceRouterError({
				code: 'NO_ELIGIBLE_MODEL',
				message: `No eligible streaming free-tier model matched request '${request.requestId}'.`,
				httpStatus: 503,
			});
		}

		const skippedProviders = new Set<InferenceProviderId>();
		const maxFallbackSteps = policy.maxFallbackAttempts + 1;
		let attemptIndex = 0;

		for (let i = 0; i < candidates.length && attemptIndex < maxFallbackSteps; i += 1) {
			const profile = candidates[i];
			if (skippedProviders.has(profile.providerId)) {
				continue;
			}
			const nextDifferentProviderProfile = candidates
				.slice(i + 1)
				.find(
					(c) =>
						c.providerId !== profile.providerId &&
						!skippedProviders.has(c.providerId),
				);
			const adapter = this.adapters.get(profile.providerId);
			if (!adapter) continue;

			const isFallback = attemptIndex > 0;
			const nowMs = this.now();

			const policyDecision = this.evaluateProfilePolicy(profile, request, isFallback, nowMs);
			if (!policyDecision.allowed) {
				blockedDecisions.push(policyDecision);
				skippedProviders.add(profile.providerId);
				continue;
			}

			const availableOutputBudget = profile.contextWindow - estimatedPromptTokens;
			if (availableOutputBudget <= 0) continue;

			const clampedMaxTokens = Math.min(
				request.maxTokens ?? Math.min(2_048, profile.maxOutputTokens),
				profile.maxOutputTokens,
				availableOutputBudget,
			);

			const circuit = this.evaluateCircuit(profile.providerId, nowMs);
			if (!circuit.allowed) {
				skippedProviders.add(profile.providerId);
				exhaustedProviders.push({
					providerId: profile.providerId,
					modelId: profile.modelId,
					reason: `Circuit breaker OPEN for ${profile.providerId}`,
					retryAfterMs: circuit.retryAfterMs,
					resetAt:
						circuit.retryAfterMs !== undefined
							? new Date(nowMs + circuit.retryAfterMs).toISOString()
							: undefined,
				});
				continue;
			}

			const estimatedNeurons =
				profile.providerId === 'workers_ai'
					? estimateNeuronsForModel(profile, estimatedPromptTokens, clampedMaxTokens)
					: 0;
			const reservationResult = await this.quota.reserveQuota({
				userId: request.userId ?? 'anonymous',
				projectId: request.projectId,
				taskId: request.taskId,
				providerId: profile.providerId,
				modelId: profile.modelId,
				estimatedInputTokens: estimatedPromptTokens,
				estimatedOutputTokens: clampedMaxTokens,
				estimatedNeurons,
				nowMs,
			});

			if (!reservationResult.granted || !reservationResult.reservation) {
				skippedProviders.add(profile.providerId);
				if (reservationResult.deniedDimension !== 'kill_switch') {
					exhaustedProviders.push({
						providerId: profile.providerId,
						modelId: profile.modelId,
						reason: reservationResult.reason ?? 'Quota exhausted',
						retryAfterMs: reservationResult.retryAfterMs,
						resetAt: reservationResult.resetAt,
					});
				}
				continue;
			}

			attemptIndex += 1;
			const reservationId = reservationResult.reservation.id;
			const attemptStartMs = this.now();
			let chunksYielded = 0;
			let finalUsage: InferenceStreamChunk['usage'];

			const effectiveRequest: InferenceRequest = {
				...request,
				maxTokens: clampedMaxTokens,
				stream: true,
			};

			try {
				for await (const chunk of adapter.stream(effectiveRequest, profile, {
					signal: options.signal,
					aiGateway: this.aiGateway,
					timeoutMs: options.timeoutMs ?? this.requestTimeoutMs,
					freeOnly: policy.enforceFreeOnly || this.costPolicy.getPolicy().FREE_ONLY,
				})) {
					if (chunk.usage) {
						finalUsage = chunk.usage;
					}
					chunksYielded += 1;
					yield chunk;
				}

				const finishedMs = this.now();
				const latencyMs = Math.max(0, finishedMs - attemptStartMs);
				this.recordCircuitSuccess(profile.providerId, latencyMs);
				this.registry.recordInvocationMetric(profile.providerId, profile.modelId, {
					latencyMs,
					success: true,
					timestampMs: finishedMs,
				});

				await this.quota.reconcileUsage({
					reservationId,
					actualInputTokens: finalUsage?.promptTokens,
					actualOutputTokens: finalUsage?.completionTokens,
					actualNeurons: finalUsage?.neuronsUsed,
					source: finalUsage?.source,
					usageMissing: finalUsage === undefined,
					nowMs: finishedMs,
				});

				if (finalUsage) {
					this.recordCostPolicyUsage(profile, request, finalUsage, undefined, finishedMs);
				}
				return;
			} catch (rawErr) {
				const failMs = this.now();
				const latencyMs = Math.max(0, failMs - attemptStartMs);
				const adapterErr =
					rawErr instanceof ProviderAdapterError
						? rawErr
						: new ProviderAdapterError({
								code: 'provider_error',
								providerId: profile.providerId,
								modelId: profile.modelId,
								message: rawErr instanceof Error ? rawErr.message : String(rawErr),
								cause: rawErr,
							});

				lastError = adapterErr;
				this.registry.recordInvocationMetric(profile.providerId, profile.modelId, {
					latencyMs,
					success: false,
					timestampMs: failMs,
				});
				this.recordCircuitFailure(profile.providerId, adapterErr, failMs);

				// Once ANY chunk has been yielded to the caller, NEVER silently switch providers mid-stream!
				if (chunksYielded > 0) {
					await this.quota.reconcileUsage({
						reservationId,
						ambiguous: true,
						nowMs: failMs,
					});
					if (
						policy.blockReplayOnSideEffects &&
						(request.nonReplayableSideEffects ||
							request.tools?.some((t) => t.replaySafe === false))
					) {
						throw new NonReplayableSideEffectError({
							providerId: profile.providerId,
							modelId: profile.modelId,
							message: `Stream interrupted after ${chunksYielded} chunk(s) on side-effectful request; refusing replay: ${adapterErr.message}`,
							originalError: adapterErr,
							fallbackHistory: requestFallbacks,
						});
					}
					throw new IntelligenceRouterError({
						code: 'STREAM_INTERRUPTED',
						message: `Stream interrupted mid-response on ${profile.providerId}/${profile.modelId} after ${chunksYielded} chunk(s): ${adapterErr.message}`,
						httpStatus: 502,
						fallbackHistory: requestFallbacks,
						cause: adapterErr,
					});
				}

				// Pre-first-chunk failure: check non-replay guard before falling back
				if (this.shouldBlockReplayAfterDispatch(request, policy, adapterErr, 0)) {
					await this.quota.reconcileUsage({
						reservationId,
						ambiguous: true,
						nowMs: failMs,
					});
					throw new NonReplayableSideEffectError({
						providerId: profile.providerId,
						modelId: profile.modelId,
						message: `Refused to switch streaming providers on non-replayable side-effectful request: ${adapterErr.message}`,
						originalError: adapterErr,
						fallbackHistory: requestFallbacks,
					});
				}

				await this.quota.releaseReservation(reservationId);

				if (adapterErr.code === 'rate_limited' || adapterErr.code === 'quota_exhausted') {
					skippedProviders.add(profile.providerId);
					const cooldownMs = adapterErr.retryAfterMs ?? 60_000;
					await this.quota.setProviderCooldown(profile.providerId, failMs + cooldownMs);
					exhaustedProviders.push({
						providerId: profile.providerId,
						modelId: profile.modelId,
						reason: adapterErr.message,
						retryAfterMs: cooldownMs,
						resetAt: new Date(failMs + cooldownMs).toISOString(),
					});
				}

				this.recordFallback(
					{
						id: `fb-${crypto.randomUUID()}`,
						requestId: request.requestId,
						fromProvider: profile.providerId,
						fromModel: profile.modelId,
						toProvider: nextDifferentProviderProfile?.providerId,
						toModel: nextDifferentProviderProfile?.modelId,
						reason: adapterErr.fallbackReason,
						httpStatus: adapterErr.httpStatus,
						errorMessage: adapterErr.message,
						latencyMs,
						occurredAt: new Date(failMs).toISOString(),
					},
					requestFallbacks,
				);
			}
		}

		if (exhaustedProviders.length > 0) {
			const retryDelays = exhaustedProviders
				.map((e) => e.retryAfterMs)
				.filter((ms): ms is number => ms !== undefined && ms > 0);
			const minRetryMs = retryDelays.length > 0 ? Math.min(...retryDelays) : 60_000;
			const resumeAt = new Date(this.now() + minRetryMs).toISOString();
			throw new WaitingForQuotaError({
				message: `All eligible streaming free-tier providers are exhausted. Resume after ${resumeAt}.`,
				retryAfterMs: minRetryMs,
				resumeAt,
				exhaustedProviders,
				fallbackHistory: requestFallbacks,
			});
		}

		if (blockedDecisions.length > 0) {
			throw new CostPolicyBlockedError(blockedDecisions[0], requestFallbacks);
		}

		throw new IntelligenceRouterError({
			code: 'ALL_PROVIDERS_FAILED',
			message: lastError?.message ?? 'All eligible streaming providers failed',
			httpStatus: 502,
			fallbackHistory: requestFallbacks,
			cause: lastError,
		});
	}
}
