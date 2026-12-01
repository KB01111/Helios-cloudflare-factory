/**
 * Helios <-> VibeSDK ThinkAgent Bridge
 *
 * Connects VibeSDK's ThinkAgent model selection & inference pipeline to
 * Helios's centralized `IntelligenceRouter` and `CostPolicyEngine`,
 * guaranteeing strict zero-cost enforcement whenever `FREE_ONLY=true`.
 */

import type {
	InferenceProviderId,
	InferenceRequest,
	InferenceResponse,
	InferenceStreamChunk,
	RoutingPolicy,
} from '../../shared/helios/intelligence';
import { ModelSize, type AIModelConfig } from '../agents/inferutils/config.types';
import {
	isFreeEligibleWorkersAiModel,
	isOpenRouterFreeModel,
	isPaidOnlyWorkersAiModel,
} from './cost-policy/catalog';
import { CostPolicyEngine } from './cost-policy/engine';
import {
	extractHeliosEnv,
	isModalZeroSpendVerified,
	parseHeliosEnvBoolean,
	resolveAIGatewayConfig,
	resolveGeminiApiKey,
	resolveHeliosCostPolicy,
	type HeliosEnv,
} from './env';
import { HarnessQuotaExhaustedError, type InferenceDelegate } from './harnesses/types';
import {
	GeminiAdapter,
	GroqAdapter,
	NvidiaNimAdapter,
	OpenAICompatibleAdapter,
	OpenRouterAdapter,
	WorkersAIAdapter,
	type InferenceProviderAdapter,
} from './intelligence/adapters';
import {
	InMemoryQuotaStore,
	QuotaLedger,
	type KillSwitchUpdate,
	type ProviderQuotaStatus,
	type ReconcileUsageInput,
	type ReconcileUsageResult,
	type ReserveQuotaInput,
	type ReserveQuotaResult,
} from './intelligence/quota-do';
import { ModelRegistry } from './intelligence/registry';
import {
	IntelligenceRouter,
	WaitingForQuotaError,
	createQuotaClientFromLedger,
	type QuotaCoordinatorClient,
} from './intelligence/router';
import type { KillSwitchState } from '../../shared/helios/cost-policy';

/**
 * Upstream paid VibeSDK default models that MUST NEVER be selected when `FREE_ONLY=true`.
 */
export const FORBIDDEN_PAID_THINK_MODELS: ReadonlySet<string> = new Set([
	'google-ai-studio/gemini-3.6-flash',
	'gemini-3.6-flash',
	'grok/grok-4-1-fast-reasoning',
	'grok/grok-4-1-fast-non-reasoning',
	'grok-4.1',
	'openai/gpt-5-mini',
	'openai-5-mini',
	'openai/gpt-5',
	'anthropic/claude-sonnet-4-5',
	'anthropic/claude-opus-4-5',
]);

export const DEFAULT_FREE_THINK_MODELS = {
	groq: 'groq:openai/gpt-oss-120b',
	openrouter: 'openrouter:qwen/qwen3-coder:free',
	workers_ai: 'workers_ai:@cf/qwen/qwen3-30b-a3b-fp8',
	ollama: 'ollama:qwen2.5-coder:14b',
} as const;

export interface HeliosQuotaCoordinatorRpcStub {
	reserveQuota(input: ReserveQuotaInput): Promise<ReserveQuotaResult>;
	reconcileUsage(input: ReconcileUsageInput): Promise<ReconcileUsageResult>;
	releaseReservation(reservationId: string): Promise<boolean>;
	getQuotaStatus(providerId?: InferenceProviderId): Promise<ProviderQuotaStatus[]>;
	setProviderCooldown(
		providerId: InferenceProviderId,
		cooldownUntilMs: number | undefined,
	): Promise<void>;
	setKillSwitch(update: KillSwitchUpdate): Promise<KillSwitchState>;
	getKillSwitchState(): Promise<KillSwitchState>;
}

/**
 * Creates a `QuotaCoordinatorClient` backed by `HELIOS_QUOTA_COORDINATOR` Durable Object
 * when bound, falling back to an in-memory `QuotaLedger` for local/unit execution.
 */
export function createQuotaCoordinatorClient(
	env: HeliosEnv,
	fallbackLedger?: QuotaLedger,
): {
	client: QuotaCoordinatorClient;
	doStub?: HeliosQuotaCoordinatorRpcStub;
	ledger: QuotaLedger;
} {
	const ledger = fallbackLedger ?? new QuotaLedger({ store: new InMemoryQuotaStore() });

	if (env.HELIOS_QUOTA_COORDINATOR) {
		const id = env.HELIOS_QUOTA_COORDINATOR.idFromName('helios-global-quota');
		const stub = env.HELIOS_QUOTA_COORDINATOR.get(
			id,
		) as unknown as HeliosQuotaCoordinatorRpcStub;
		return {
			ledger,
			doStub: stub,
			client: {
				reserveQuota: (input) => stub.reserveQuota(input),
				reconcileUsage: (input) => stub.reconcileUsage(input),
				releaseReservation: (reservationId) => stub.releaseReservation(reservationId),
				getQuotaStatus: (providerId) => stub.getQuotaStatus(providerId),
				setProviderCooldown: (providerId, cooldownUntilMs) =>
					stub.setProviderCooldown(providerId, cooldownUntilMs),
			},
		};
	}

	return {
		ledger,
		client: createQuotaClientFromLedger(ledger),
	};
}

/**
 * Builds configured inference provider adapters from Cloudflare `Env` bindings/secrets.
 * Strictly honors `FREE_ONLY`, EEA Gemini gating, and prototyping-only restrictions.
 */
export function buildAdaptersFromEnv(
	env: HeliosEnv,
	options: {
		fetchFn?: typeof fetch;
		overrideAdapters?: Partial<Record<InferenceProviderId, InferenceProviderAdapter>>;
	} = {},
): Partial<Record<InferenceProviderId, InferenceProviderAdapter>> {
	const aiGateway = resolveAIGatewayConfig(env);
	const adapters: Partial<Record<InferenceProviderId, InferenceProviderAdapter>> = {};

	if (env.GROQ_API_KEY) {
		adapters.groq = new GroqAdapter({
			apiKey: env.GROQ_API_KEY,
			baseUrl: env.GROQ_BASE_URL,
			aiGateway,
			fetchFn: options.fetchFn,
		});
	}

	if (env.OPENROUTER_API_KEY) {
		adapters.openrouter = new OpenRouterAdapter({
			apiKey: env.OPENROUTER_API_KEY,
			baseUrl: env.OPENROUTER_BASE_URL,
			appTitle: 'Helios Software Factory',
			aiGateway,
			fetchFn: options.fetchFn,
		});
	}

	if (env.AI || (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN)) {
		adapters.workers_ai = new WorkersAIAdapter({
			aiBinding: env.AI,
			accountId: env.CLOUDFLARE_ACCOUNT_ID,
			apiToken: env.CLOUDFLARE_API_TOKEN,
			aiGateway,
			fetchFn: options.fetchFn,
		});
	}

	const geminiKey = resolveGeminiApiKey(env);
	const geminiFreeEnabled = parseHeliosEnvBoolean(env.GEMINI_FREE_ENABLED, false);
	if (geminiKey && geminiFreeEnabled) {
		adapters.gemini = new GeminiAdapter({
			apiKey: geminiKey,
			aiGateway,
			fetchFn: options.fetchFn,
		});
	}

	const allowPrototyping = parseHeliosEnvBoolean(env.ALLOW_PROTOTYPING_PROVIDERS, false);
	if (env.NVIDIA_API_KEY && allowPrototyping) {
		adapters.nvidia_nim = new NvidiaNimAdapter({
			apiKey: env.NVIDIA_API_KEY,
			aiGateway,
			fetchFn: options.fetchFn,
		});
	}

	if (env.OLLAMA_BASE_URL) {
		adapters.ollama = new OpenAICompatibleAdapter({
			providerId: 'ollama',
			baseUrl: env.OLLAMA_BASE_URL,
			fetchFn: options.fetchFn,
		});
	}

	if (options.overrideAdapters) {
		for (const [providerId, adapter] of Object.entries(options.overrideAdapters)) {
			if (adapter) {
				adapters[providerId as InferenceProviderId] = adapter;
			}
		}
	}

	return adapters;
}

/**
 * Validates that a candidate model ID is genuinely free-eligible under Helios's
 * zero-cost catalog (never a paid Think model, never one of the 9 paid Workers AI
 * frontier models, and never a non-`:free` OpenRouter model).
 */
export function isVerifiedFreeThinkModelId(modelId: string): boolean {
	const trimmed = modelId.trim();
	if (!trimmed || FORBIDDEN_PAID_THINK_MODELS.has(trimmed)) {
		return false;
	}
	if (trimmed.startsWith('workers_ai:')) {
		const raw = trimmed.slice('workers_ai:'.length);
		return !isPaidOnlyWorkersAiModel(raw) && isFreeEligibleWorkersAiModel(raw);
	}
	if (trimmed.startsWith('@cf/') || trimmed.startsWith('@hf/')) {
		return !isPaidOnlyWorkersAiModel(trimmed) && isFreeEligibleWorkersAiModel(trimmed);
	}
	if (trimmed.startsWith('openrouter:')) {
		return isOpenRouterFreeModel(trimmed.slice('openrouter:'.length));
	}
	if (trimmed.startsWith('groq:')) {
		return trimmed.length > 'groq:'.length;
	}
	if (trimmed.startsWith('ollama:')) {
		return trimmed.length > 'ollama:'.length;
	}
	return false;
}

/**
 * Resolves a verified free-eligible model ID for VibeSDK's `ThinkAgent` flow.
 *
 * Guarantees that when `FREE_ONLY=true`, paid upstream models such as
 * `google-ai-studio/gemini-3.6-flash`, `grok-4.1`, `openai-5-mini`, and all 9
 * paid Workers AI frontier models are NEVER returned.
 */
export function resolveFreeOnlyThinkModel(
	env?: Env | Partial<HeliosEnv> | Readonly<Record<string, unknown>>,
): string {
	const heliosEnv = extractHeliosEnv(env);
	const policy = resolveHeliosCostPolicy(env);
	const engine = new CostPolicyEngine({
		policy,
		modalVerifiedZeroSpend: isModalZeroSpendVerified(heliosEnv),
	});

	const candidates: Array<{
		providerId: InferenceProviderId;
		modelId: string;
		qualifiedId: string;
		configured: boolean;
	}> = [
		{
			providerId: 'groq',
			modelId: 'openai/gpt-oss-120b',
			qualifiedId: DEFAULT_FREE_THINK_MODELS.groq,
			configured: Boolean(heliosEnv.GROQ_API_KEY),
		},
		{
			providerId: 'openrouter',
			modelId: 'qwen/qwen3-coder:free',
			qualifiedId: DEFAULT_FREE_THINK_MODELS.openrouter,
			configured: Boolean(heliosEnv.OPENROUTER_API_KEY),
		},
		{
			providerId: 'workers_ai',
			modelId: '@cf/qwen/qwen3-30b-a3b-fp8',
			qualifiedId: DEFAULT_FREE_THINK_MODELS.workers_ai,
			configured: Boolean(
				heliosEnv.AI ||
					(heliosEnv.CLOUDFLARE_ACCOUNT_ID && heliosEnv.CLOUDFLARE_API_TOKEN),
			),
		},
		{
			providerId: 'ollama',
			modelId: 'qwen2.5-coder:14b',
			qualifiedId: DEFAULT_FREE_THINK_MODELS.ollama,
			configured: Boolean(heliosEnv.OLLAMA_BASE_URL),
		},
	];

	// Prefer the highest-priority configured & cost-policy-approved free model.
	for (const candidate of candidates) {
		if (!candidate.configured) continue;
		const decision = engine.evaluate(
			{
				action: 'inference',
				providerId: candidate.providerId,
				modelId: candidate.modelId,
				classification: 'permanent_recurring',
				estimatedOutOfPocketUsd: 0,
				isFallback: false,
				requiresPaidUpgrade: false,
				isPrototypingOnly: false,
				confidentialRepo: false,
			},
			{ verifiedZeroCostEndpoint: candidate.providerId === 'ollama' },
		);
		if (decision.allowed && isVerifiedFreeThinkModelId(candidate.qualifiedId)) {
			return candidate.qualifiedId;
		}
	}

	// Deterministic safe free fallback (verified free-eligible Workers AI model).
	return DEFAULT_FREE_THINK_MODELS.workers_ai;
}

export function resolveFreeOnlyThinkModelConfig(
	env?: Env | Partial<HeliosEnv> | Readonly<Record<string, unknown>>,
): { modelId: string; config: AIModelConfig } {
	const modelId = resolveFreeOnlyThinkModel(env);
	if (modelId.startsWith('groq:')) {
		return {
			modelId,
			config: {
				name: 'Groq GPT-OSS 120B (Helios Free)',
				size: ModelSize.REGULAR,
				provider: 'groq',
				creditCost: 0,
				contextSize: 131_072,
			},
		};
	}
	if (modelId.startsWith('openrouter:')) {
		return {
			modelId,
			config: {
				name: 'OpenRouter Qwen3 Coder (:free)',
				size: ModelSize.REGULAR,
				provider: 'openrouter',
				creditCost: 0,
				contextSize: 262_144,
			},
		};
	}
	if (modelId.startsWith('ollama:')) {
		return {
			modelId,
			config: {
				name: 'Ollama Qwen 2.5 Coder 14B (Local)',
				size: ModelSize.REGULAR,
				provider: 'ollama',
				creditCost: 0,
				contextSize: 32_768,
			},
		};
	}
	return {
		modelId,
		config: {
			name: 'Workers AI Qwen3 30B A3B FP8 (Helios Free)',
			size: ModelSize.REGULAR,
			provider: 'workers_ai',
			creditCost: 0,
			contextSize: 32_768,
		},
	};
}

export interface CreateThinkInferenceDelegateOptions {
	router?: IntelligenceRouter;
	costPolicyEngine?: CostPolicyEngine;
	registry?: ModelRegistry;
	quotaCoordinator?: QuotaCoordinatorClient;
	adapters?: Partial<Record<InferenceProviderId, InferenceProviderAdapter>>;
	routingPolicy?: Partial<RoutingPolicy>;
	projectId?: string;
	taskId?: string;
	fetchFn?: typeof fetch;
}

/**
 * Creates a Helios-routed `InferenceDelegate` for VibeSDK `ThinkAgent` &
 * `CloudflareThinkHarness` sessions, routing 100% of inference through
 * `IntelligenceRouter` + `CostPolicyEngine`.
 */
export function createThinkInferenceDelegate(
	env: Env | Partial<HeliosEnv> | Readonly<Record<string, unknown>>,
	userId: string,
	options: CreateThinkInferenceDelegateOptions = {},
): InferenceDelegate {
	const heliosEnv = extractHeliosEnv(env);
	const policy = resolveHeliosCostPolicy(env);

	const router =
		options.router ??
		new IntelligenceRouter({
			costPolicyEngine:
				options.costPolicyEngine ??
				new CostPolicyEngine({
					policy,
					modalVerifiedZeroSpend: isModalZeroSpendVerified(heliosEnv),
				}),
			registry: options.registry ?? new ModelRegistry(),
			quotaCoordinator:
				options.quotaCoordinator ?? createQuotaCoordinatorClient(heliosEnv).client,
			adapters: buildAdaptersFromEnv(heliosEnv, {
				fetchFn: options.fetchFn,
				overrideAdapters: options.adapters,
			}),
			defaultRoutingPolicy: options.routingPolicy,
			aiGateway: resolveAIGatewayConfig(heliosEnv),
		});

	const defaultFreeModel = resolveFreeOnlyThinkModel(heliosEnv);

	const normalizeRequest = (request: InferenceRequest): InferenceRequest => {
		const requestedModel = request.model;
		const sanitizedModel =
			policy.FREE_ONLY &&
			requestedModel &&
			FORBIDDEN_PAID_THINK_MODELS.has(requestedModel.trim())
				? defaultFreeModel
				: requestedModel ?? (policy.FREE_ONLY ? 'helios/auto-free' : undefined);

		return {
			...request,
			userId: request.userId ?? userId,
			projectId: request.projectId ?? options.projectId,
			taskId: request.taskId ?? options.taskId,
			model: sanitizedModel,
		};
	};

	return {
		async infer(request: InferenceRequest): Promise<InferenceResponse> {
			try {
				return await router.complete(normalizeRequest(request));
			} catch (error) {
				if (error instanceof WaitingForQuotaError) {
					throw new HarnessQuotaExhaustedError(error.message);
				}
				throw error;
			}
		},

		async *stream(request: InferenceRequest): AsyncIterable<InferenceStreamChunk> {
			try {
				yield* router.stream(normalizeRequest(request));
			} catch (error) {
				if (error instanceof WaitingForQuotaError) {
					throw new HarnessQuotaExhaustedError(error.message);
				}
				throw error;
			}
		},
	};
}
