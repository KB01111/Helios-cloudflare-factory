/**
 * Helios Dynamic Model Registry & Capability Catalog
 *
 * Maintains verified `ModelCapabilityProfile` metadata across all supported
 * inference providers (Groq, Cloudflare Workers AI, OpenRouter `:free`,
 * Google Gemini, NVIDIA NIM, Ollama, and custom OpenAI-compatible endpoints),
 * enforces zero-cost safety invariants at registration time, tracks rolling
 * historical latency & success-rate metrics per model, and ranks candidate
 * models by capability, context window, privacy/data governance, and routing strategy.
 */

import {
	ModelCapabilityProfileSchema,
	type DataGovernanceTags,
	type InferenceMessage,
	type InferenceProviderId,
	type InferenceToolDefinition,
	type ModelCapabilityProfile,
	type ModelLatencyTier,
	type ModelQualityTier,
	type ModelTaskCategory,
	type RoutingStrategy,
} from '../../../shared/helios/intelligence';
import {
	isEeaUkChRegion,
	isOpenRouterFreeModel,
	isPaidOnlyWorkersAiModel,
} from '../cost-policy/catalog';

const RAW_DEFAULT_MODEL_PROFILES: readonly ModelCapabilityProfile[] = [
	// ========================================
	// GROQ (Permanent recurring free — 30 RPM / 1K RPD / 8K TPM / 200K TPD)
	// Prompt budget capped at 6,000 tokens to avoid single-request 413/429 TPM spikes.
	// ========================================
	{
		id: 'groq:openai/gpt-oss-120b',
		providerId: 'groq',
		modelId: 'openai/gpt-oss-120b',
		displayName: 'Groq GPT-OSS 120B (Free)',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 131_072,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: true,
		categories: ['planning', 'architecture', 'coding', 'debugging', 'review', 'security'],
		qualityTier: 'frontier_free',
		latencyTier: 'ultra_fast',
		maxRecommendedPromptTokens: 6_000,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'provider_standard',
		enabled: true,
	},
	{
		id: 'groq:openai/gpt-oss-20b',
		providerId: 'groq',
		modelId: 'openai/gpt-oss-20b',
		displayName: 'Groq GPT-OSS 20B (Free)',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 131_072,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['coding', 'debugging', 'documentation', 'summarization', 'fast_utility'],
		qualityTier: 'fast_utility',
		latencyTier: 'ultra_fast',
		maxRecommendedPromptTokens: 6_000,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'provider_standard',
		enabled: true,
	},
	{
		id: 'groq:qwen/qwen3-32b',
		providerId: 'groq',
		modelId: 'qwen/qwen3-32b',
		displayName: 'Groq Qwen3 32B (Free)',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 131_072,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: true,
		categories: ['planning', 'coding', 'debugging', 'review'],
		qualityTier: 'strong_coding',
		latencyTier: 'ultra_fast',
		maxRecommendedPromptTokens: 6_000,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'provider_standard',
		enabled: true,
	},

	// ========================================
	// OPENROUTER (:free allowlist — 20 RPM / 50 RPD at $0 credits, 00:00 UTC reset)
	// ========================================
	{
		id: 'openrouter:qwen/qwen3-coder:free',
		providerId: 'openrouter',
		modelId: 'qwen/qwen3-coder:free',
		displayName: 'OpenRouter Qwen3 Coder (:free)',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 262_144,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['planning', 'architecture', 'coding', 'debugging', 'review', 'security'],
		qualityTier: 'frontier_free',
		latencyTier: 'standard',
		requiresFreeSuffix: true,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'provider_standard',
		enabled: true,
	},
	{
		id: 'openrouter:openai/gpt-oss-120b:free',
		providerId: 'openrouter',
		modelId: 'openai/gpt-oss-120b:free',
		displayName: 'OpenRouter GPT-OSS 120B (:free)',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 131_072,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: true,
		categories: ['planning', 'architecture', 'coding', 'debugging', 'review', 'security'],
		qualityTier: 'frontier_free',
		latencyTier: 'standard',
		requiresFreeSuffix: true,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'provider_standard',
		enabled: true,
	},
	{
		id: 'openrouter:meta-llama/llama-3.3-70b-instruct:free',
		providerId: 'openrouter',
		modelId: 'meta-llama/llama-3.3-70b-instruct:free',
		displayName: 'OpenRouter Llama 3.3 70B (:free)',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 131_072,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['coding', 'debugging', 'review', 'documentation', 'summarization'],
		qualityTier: 'strong_coding',
		latencyTier: 'standard',
		requiresFreeSuffix: true,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'provider_standard',
		enabled: true,
	},
	{
		id: 'openrouter:google/gemma-3-27b-it:free',
		providerId: 'openrouter',
		modelId: 'google/gemma-3-27b-it:free',
		displayName: 'OpenRouter Gemma 3 27B (:free)',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 131_072,
		maxOutputTokens: 8_192,
		supportsToolCalls: false,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: true,
		supportsReasoning: false,
		categories: ['documentation', 'summarization', 'vision', 'fast_utility'],
		qualityTier: 'balanced',
		latencyTier: 'standard',
		requiresFreeSuffix: true,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'provider_standard',
		enabled: true,
	},

	// ========================================
	// CLOUDFLARE WORKERS AI (Verified free-eligible allowlist — 10,000 Neurons/day)
	// Strictly excludes all 9 paid-only frontier models.
	// ========================================
	{
		id: 'workers_ai:@cf/qwen/qwen3-30b-a3b-fp8',
		providerId: 'workers_ai',
		modelId: '@cf/qwen/qwen3-30b-a3b-fp8',
		displayName: 'Workers AI Qwen3 30B A3B FP8',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 32_768,
		maxOutputTokens: 4_096,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: true,
		categories: ['coding', 'debugging', 'review', 'documentation', 'summarization', 'fast_utility'],
		qualityTier: 'balanced',
		latencyTier: 'fast',
		neuronsPerMillionInput: 4_625,
		neuronsPerMillionOutput: 30_475,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'zero_retention',
		enabled: true,
	},
	{
		id: 'workers_ai:@cf/zai-org/glm-4.7-flash',
		providerId: 'workers_ai',
		modelId: '@cf/zai-org/glm-4.7-flash',
		displayName: 'Workers AI GLM-4.7 Flash',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 128_000,
		maxOutputTokens: 4_096,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['coding', 'debugging', 'documentation', 'summarization', 'fast_utility'],
		qualityTier: 'balanced',
		latencyTier: 'fast',
		neuronsPerMillionInput: 5_500,
		neuronsPerMillionOutput: 36_400,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'zero_retention',
		enabled: true,
	},
	{
		id: 'workers_ai:@cf/google/gemma-4-26b-a4b-it',
		providerId: 'workers_ai',
		modelId: '@cf/google/gemma-4-26b-a4b-it',
		displayName: 'Workers AI Gemma 4 26B A4B',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 256_000,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['planning', 'architecture', 'coding', 'review', 'documentation'],
		qualityTier: 'strong_coding',
		latencyTier: 'standard',
		neuronsPerMillionInput: 9_091,
		neuronsPerMillionOutput: 27_273,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'zero_retention',
		enabled: true,
	},
	{
		id: 'workers_ai:@cf/openai/gpt-oss-20b',
		providerId: 'workers_ai',
		modelId: '@cf/openai/gpt-oss-20b',
		displayName: 'Workers AI GPT-OSS 20B',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 128_000,
		maxOutputTokens: 4_096,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['coding', 'debugging', 'documentation', 'summarization', 'fast_utility'],
		qualityTier: 'fast_utility',
		latencyTier: 'fast',
		neuronsPerMillionInput: 18_182,
		neuronsPerMillionOutput: 27_273,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'zero_retention',
		enabled: true,
	},
	{
		id: 'workers_ai:@cf/openai/gpt-oss-120b',
		providerId: 'workers_ai',
		modelId: '@cf/openai/gpt-oss-120b',
		displayName: 'Workers AI GPT-OSS 120B',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 128_000,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: true,
		categories: ['planning', 'architecture', 'coding', 'debugging', 'review', 'security'],
		qualityTier: 'frontier_free',
		latencyTier: 'standard',
		neuronsPerMillionInput: 31_818,
		neuronsPerMillionOutput: 68_182,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'zero_retention',
		enabled: true,
	},
	{
		id: 'workers_ai:@cf/meta/llama-4-scout-17b-16e-instruct',
		providerId: 'workers_ai',
		modelId: '@cf/meta/llama-4-scout-17b-16e-instruct',
		displayName: 'Workers AI Llama 4 Scout 17B',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 131_072,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: true,
		supportsReasoning: false,
		categories: ['coding', 'debugging', 'review', 'vision', 'documentation'],
		qualityTier: 'strong_coding',
		latencyTier: 'fast',
		neuronsPerMillionInput: 24_545,
		neuronsPerMillionOutput: 77_273,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'zero_retention',
		enabled: true,
	},
	{
		id: 'workers_ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast',
		providerId: 'workers_ai',
		modelId: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
		displayName: 'Workers AI Llama 3.3 70B FP8 Fast',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 24_000,
		maxOutputTokens: 4_096,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['coding', 'debugging', 'review'],
		qualityTier: 'strong_coding',
		latencyTier: 'fast',
		neuronsPerMillionInput: 26_668,
		neuronsPerMillionOutput: 204_805,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'zero_retention',
		enabled: true,
	},
	{
		id: 'workers_ai:@cf/nvidia/nemotron-3-120b-a12b',
		providerId: 'workers_ai',
		modelId: '@cf/nvidia/nemotron-3-120b-a12b',
		displayName: 'Workers AI Nemotron 3 120B A12B',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 256_000,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: true,
		categories: ['planning', 'architecture', 'coding', 'review', 'security'],
		qualityTier: 'frontier_free',
		latencyTier: 'standard',
		neuronsPerMillionInput: 45_455,
		neuronsPerMillionOutput: 136_364,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'zero_retention',
		enabled: true,
	},
	{
		id: 'workers_ai:@cf/qwen/qwen2.5-coder-32b-instruct',
		providerId: 'workers_ai',
		modelId: '@cf/qwen/qwen2.5-coder-32b-instruct',
		displayName: 'Workers AI Qwen 2.5 Coder 32B',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 32_768,
		maxOutputTokens: 4_096,
		supportsToolCalls: false,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['coding', 'debugging', 'review'],
		qualityTier: 'strong_coding',
		latencyTier: 'standard',
		neuronsPerMillionInput: 60_000,
		neuronsPerMillionOutput: 90_909,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'zero_retention',
		enabled: true,
	},
	{
		id: 'workers_ai:@cf/google/embeddinggemma-2',
		providerId: 'workers_ai',
		modelId: '@cf/google/embeddinggemma-2',
		displayName: 'Workers AI EmbeddingGemma 2',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 8_192,
		maxOutputTokens: 1,
		supportsToolCalls: false,
		supportsStructuredOutput: false,
		supportsStreaming: false,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['embeddings'],
		qualityTier: 'embedding',
		latencyTier: 'ultra_fast',
		neuronsPerMillionInput: 154,
		neuronsPerMillionOutput: 0,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'zero_retention',
		enabled: true,
	},
	{
		id: 'workers_ai:@cf/baai/bge-m3',
		providerId: 'workers_ai',
		modelId: '@cf/baai/bge-m3',
		displayName: 'Workers AI BGE-M3 Embeddings',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 8_192,
		maxOutputTokens: 1,
		supportsToolCalls: false,
		supportsStructuredOutput: false,
		supportsStreaming: false,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['embeddings'],
		qualityTier: 'embedding',
		latencyTier: 'ultra_fast',
		neuronsPerMillionInput: 1_075,
		neuronsPerMillionOutput: 0,
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'zero_retention',
		enabled: true,
	},

	// ========================================
	// GOOGLE GEMINI FREE (DISABLED BY DEFAULT — EEA/UK/CH gated & trains on free inputs)
	// ========================================
	{
		id: 'gemini:gemini-2.5-flash-lite',
		providerId: 'gemini',
		modelId: 'gemini-2.5-flash-lite',
		displayName: 'Google Gemini 2.5 Flash-Lite (Free — Non-EEA Opt-In)',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 1_048_576,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: true,
		supportsReasoning: false,
		categories: ['planning', 'coding', 'debugging', 'documentation', 'summarization', 'vision'],
		qualityTier: 'balanced',
		latencyTier: 'fast',
		requiresFreeSuffix: false,
		requiresNonEeaConsent: true,
		prototypingOnly: false,
		dataRetentionPolicy: 'trains_on_free_inputs',
		enabled: false,
	},
	{
		id: 'gemini:gemini-3-flash-preview',
		providerId: 'gemini',
		modelId: 'gemini-3-flash-preview',
		displayName: 'Google Gemini 3 Flash Preview (Free — Non-EEA Opt-In)',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 1_048_576,
		maxOutputTokens: 8_192,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: true,
		supportsReasoning: true,
		categories: ['planning', 'architecture', 'coding', 'debugging', 'review', 'vision'],
		qualityTier: 'frontier_free',
		latencyTier: 'fast',
		requiresFreeSuffix: false,
		requiresNonEeaConsent: true,
		prototypingOnly: false,
		dataRetentionPolicy: 'trains_on_free_inputs',
		enabled: false,
	},

	// ========================================
	// NVIDIA NIM (PROTOTYPING / EVALUATION ONLY — Disabled in production/shared FREE_ONLY)
	// ========================================
	{
		id: 'nvidia_nim:meta/llama-3.3-70b-instruct',
		providerId: 'nvidia_nim',
		modelId: 'meta/llama-3.3-70b-instruct',
		displayName: 'NVIDIA NIM Llama 3.3 70B (Prototyping Only)',
		classification: 'time_limited_trial',
		freeEligible: false,
		contextWindow: 131_072,
		maxOutputTokens: 4_096,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['coding', 'debugging', 'review'],
		qualityTier: 'strong_coding',
		latencyTier: 'standard',
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: true,
		dataRetentionPolicy: 'provider_standard',
		enabled: false,
	},
	{
		id: 'nvidia_nim:qwen/qwen2.5-coder-32b-instruct',
		providerId: 'nvidia_nim',
		modelId: 'qwen/qwen2.5-coder-32b-instruct',
		displayName: 'NVIDIA NIM Qwen 2.5 Coder 32B (Prototyping Only)',
		classification: 'time_limited_trial',
		freeEligible: false,
		contextWindow: 32_768,
		maxOutputTokens: 4_096,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['coding', 'debugging'],
		qualityTier: 'strong_coding',
		latencyTier: 'standard',
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: true,
		dataRetentionPolicy: 'provider_standard',
		enabled: false,
	},

	// ========================================
	// OLLAMA (Local / Self-Hosted Private Zero-Cost — Disabled until configured)
	// ========================================
	{
		id: 'ollama:qwen2.5-coder:14b',
		providerId: 'ollama',
		modelId: 'qwen2.5-coder:14b',
		displayName: 'Ollama Qwen 2.5 Coder 14B (Local)',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 32_768,
		maxOutputTokens: 4_096,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['coding', 'debugging', 'review', 'documentation'],
		qualityTier: 'strong_coding',
		latencyTier: 'standard',
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'local_private',
		enabled: false,
	},
	{
		id: 'ollama:llama3.2:latest',
		providerId: 'ollama',
		modelId: 'llama3.2:latest',
		displayName: 'Ollama Llama 3.2 (Local)',
		classification: 'permanent_recurring',
		freeEligible: true,
		contextWindow: 131_072,
		maxOutputTokens: 4_096,
		supportsToolCalls: true,
		supportsStructuredOutput: true,
		supportsStreaming: true,
		supportsVision: false,
		supportsReasoning: false,
		categories: ['coding', 'summarization', 'fast_utility'],
		qualityTier: 'balanced',
		latencyTier: 'fast',
		requiresFreeSuffix: false,
		requiresNonEeaConsent: false,
		prototypingOnly: false,
		dataRetentionPolicy: 'local_private',
		enabled: false,
	},
];

export const DEFAULT_MODEL_PROFILES: readonly ModelCapabilityProfile[] =
	RAW_DEFAULT_MODEL_PROFILES.map((profile) => ModelCapabilityProfileSchema.parse(profile));

export interface ModelRuntimeMetrics {
	providerId: InferenceProviderId;
	modelId: string;
	totalRequests: number;
	totalSuccesses: number;
	totalFailures: number;
	successRate: number;
	avgLatencyMs: number;
	p95LatencyMs: number;
	lastLatencyMs?: number;
	lastSuccessAt?: string;
	lastFailureAt?: string;
}

interface MetricSample {
	latencyMs: number;
	success: boolean;
	timestampMs: number;
}

export interface ModelListFilter {
	providerId?: InferenceProviderId;
	freeOnly?: boolean;
	enabledOnly?: boolean;
	category?: ModelTaskCategory;
	requireToolCalls?: boolean;
	requireStructuredOutput?: boolean;
	requireStreaming?: boolean;
	requireVision?: boolean;
}

export interface ModelSelectionCriteria {
	requestedModel?: string;
	taskCategory?: ModelTaskCategory;
	strategy?: RoutingStrategy;
	providerOrder?: readonly InferenceProviderId[];
	preferredProviders?: readonly InferenceProviderId[];
	excludedProviders?: readonly InferenceProviderId[];
	availableProviders?: ReadonlySet<InferenceProviderId>;
	requireToolCalls?: boolean;
	requireStructuredOutput?: boolean;
	requireStreaming?: boolean;
	requireVision?: boolean;
	estimatedPromptTokens: number;
	desiredMaxOutputTokens?: number;
	minContextWindow?: number;
	freeOnly?: boolean;
	allowPrototypingProviders?: boolean;
	allowEeaGeminiFree?: boolean;
	dataGovernance?: DataGovernanceTags;
	roundRobinOffset?: number;
}

export interface RankedModelCandidate {
	profile: ModelCapabilityProfile;
	score: number;
	metrics: ModelRuntimeMetrics;
	selectionNotes: string[];
}

const QUALITY_SCORE: Readonly<Record<ModelQualityTier, number>> = {
	frontier_free: 100,
	strong_coding: 85,
	balanced: 70,
	fast_utility: 55,
	embedding: 50,
};

const LATENCY_SCORE: Readonly<Record<ModelLatencyTier, number>> = {
	ultra_fast: 100,
	fast: 80,
	standard: 60,
	slow: 30,
};

export function makeModelKey(providerId: InferenceProviderId, modelId: string): string {
	return `${providerId}:${modelId}`;
}

/**
 * Estimates Workers AI Neurons consumed for a given model and token counts.
 */
export function estimateNeuronsForModel(
	profile: Pick<ModelCapabilityProfile, 'neuronsPerMillionInput' | 'neuronsPerMillionOutput'>,
	inputTokens: number,
	outputTokens: number,
): number {
	const inRate = profile.neuronsPerMillionInput ?? 0;
	const outRate = profile.neuronsPerMillionOutput ?? 0;
	if (inRate === 0 && outRate === 0) {
		return 0;
	}
	const neurons =
		(Math.max(0, inputTokens) / 1_000_000) * inRate +
		(Math.max(0, outputTokens) / 1_000_000) * outRate;
	return Math.ceil(neurons * 100) / 100;
}

/**
 * Deterministic token estimator for messages and tool schemas.
 * Uses conservative ~3.7 chars/token + message framing overhead so TPM/context
 * validation fails safely before hitting provider 413/429 limits.
 */
export function estimatePromptTokens(
	messages: readonly InferenceMessage[],
	tools?: readonly InferenceToolDefinition[],
): number {
	let charCount = 0;
	let framingTokens = 8;

	for (const msg of messages) {
		framingTokens += 4;
		if (typeof msg.content === 'string') {
			charCount += msg.content.length;
		} else if (Array.isArray(msg.content)) {
			for (const part of msg.content) {
				if (part.type === 'text') {
					charCount += part.text.length;
				} else if (part.type === 'image_url') {
					// Vision image placeholder token budget.
					framingTokens += 256;
				}
			}
		}
		if (msg.name) {
			charCount += msg.name.length;
		}
		if (msg.toolCalls) {
			for (const tc of msg.toolCalls) {
				charCount += tc.function.name.length + tc.function.arguments.length + 16;
			}
		}
	}

	if (tools && tools.length > 0) {
		for (const tool of tools) {
			charCount += tool.function.name.length;
			charCount += tool.function.description?.length ?? 0;
			charCount += JSON.stringify(tool.function.parameters).length;
			framingTokens += 12;
		}
	}

	return Math.max(1, Math.ceil(charCount / 3.7) + framingTokens);
}

export class ModelRegistry {
	private readonly profiles = new Map<string, ModelCapabilityProfile>();
	private readonly samples = new Map<string, MetricSample[]>();
	private readonly totals = new Map<
		string,
		{ requests: number; successes: number; failures: number; lastSuccessAt?: string; lastFailureAt?: string }
	>();
	private readonly rollingWindowSize: number;

	constructor(
		initialProfiles: readonly ModelCapabilityProfile[] = DEFAULT_MODEL_PROFILES,
		options: { rollingWindowSize?: number } = {},
	) {
		this.rollingWindowSize = Math.max(5, options.rollingWindowSize ?? 50);
		for (const profile of initialProfiles) {
			this.registerModel(profile);
		}
	}

	/**
	 * Registers or updates a model profile, enforcing zero-cost safety guards:
	 * - The 9 paid-only Workers AI frontier models can NEVER be marked `freeEligible: true`.
	 * - OpenRouter models without `:free` can NEVER be marked `freeEligible: true`.
	 */
	registerModel(rawProfile: ModelCapabilityProfile): ModelCapabilityProfile {
		const parsed = ModelCapabilityProfileSchema.parse(rawProfile);
		let safeProfile: ModelCapabilityProfile = parsed;

		if (parsed.providerId === 'workers_ai' && isPaidOnlyWorkersAiModel(parsed.modelId)) {
			safeProfile = {
				...parsed,
				freeEligible: false,
				classification: 'paid_only',
			};
		}

		if (parsed.providerId === 'openrouter' && !isOpenRouterFreeModel(parsed.modelId)) {
			safeProfile = {
				...parsed,
				freeEligible: false,
				classification: 'paid_only',
				requiresFreeSuffix: true,
			};
		}

		if (parsed.providerId === 'nvidia_nim') {
			safeProfile = {
				...safeProfile,
				prototypingOnly: true,
				freeEligible: false,
				classification: 'time_limited_trial',
			};
		}

		const key = makeModelKey(safeProfile.providerId, safeProfile.modelId);
		this.profiles.set(key, safeProfile);
		return safeProfile;
	}

	unregisterModel(providerId: InferenceProviderId, modelId: string): boolean {
		const key = makeModelKey(providerId, modelId);
		this.samples.delete(key);
		this.totals.delete(key);
		return this.profiles.delete(key);
	}

	setModelEnabled(providerId: InferenceProviderId, modelId: string, enabled: boolean): boolean {
		const key = makeModelKey(providerId, modelId);
		const existing = this.profiles.get(key);
		if (!existing) return false;
		this.profiles.set(key, { ...existing, enabled });
		return true;
	}

	setProviderModelsEnabled(providerId: InferenceProviderId, enabled: boolean): number {
		let updated = 0;
		for (const [key, profile] of this.profiles.entries()) {
			if (profile.providerId === providerId) {
				this.profiles.set(key, { ...profile, enabled });
				updated += 1;
			}
		}
		return updated;
	}

	getModel(
		providerId: InferenceProviderId,
		modelId: string,
	): ModelCapabilityProfile | undefined {
		return this.profiles.get(makeModelKey(providerId, modelId));
	}

	/**
	 * Looks up a model by composite key (`provider:model`), profile `id`, or raw `modelId`.
	 */
	findModelsByIdentifier(identifier: string): ModelCapabilityProfile[] {
		const trimmed = identifier.trim();
		const exact = this.profiles.get(trimmed);
		if (exact) {
			return [exact];
		}

		const matches: ModelCapabilityProfile[] = [];
		for (const profile of this.profiles.values()) {
			if (profile.id === trimmed || profile.modelId === trimmed) {
				matches.push(profile);
			}
		}
		return matches;
	}

	listModels(filter: ModelListFilter = {}): ModelCapabilityProfile[] {
		const results: ModelCapabilityProfile[] = [];
		for (const profile of this.profiles.values()) {
			if (filter.providerId && profile.providerId !== filter.providerId) continue;
			if (filter.freeOnly && !profile.freeEligible) continue;
			if (filter.enabledOnly && !profile.enabled) continue;
			if (filter.category && !profile.categories.includes(filter.category)) continue;
			if (filter.requireToolCalls && !profile.supportsToolCalls) continue;
			if (filter.requireStructuredOutput && !profile.supportsStructuredOutput) continue;
			if (filter.requireStreaming && !profile.supportsStreaming) continue;
			if (filter.requireVision && !profile.supportsVision) continue;
			results.push(profile);
		}
		return results;
	}

	// ========================================
	// ROLLING LATENCY & SUCCESS-RATE METRICS
	// ========================================

	recordInvocationMetric(
		providerId: InferenceProviderId,
		modelId: string,
		record: { latencyMs: number; success: boolean; timestampMs?: number },
	): ModelRuntimeMetrics {
		const key = makeModelKey(providerId, modelId);
		const timestampMs = record.timestampMs ?? Date.now();
		const iso = new Date(timestampMs).toISOString();

		const list = this.samples.get(key) ?? [];
		list.push({
			latencyMs: Math.max(0, record.latencyMs),
			success: record.success,
			timestampMs,
		});
		if (list.length > this.rollingWindowSize) {
			list.splice(0, list.length - this.rollingWindowSize);
		}
		this.samples.set(key, list);

		const prev = this.totals.get(key) ?? {
			requests: 0,
			successes: 0,
			failures: 0,
		};
		prev.requests += 1;
		if (record.success) {
			prev.successes += 1;
			prev.lastSuccessAt = iso;
		} else {
			prev.failures += 1;
			prev.lastFailureAt = iso;
		}
		this.totals.set(key, prev);

		return this.getModelMetrics(providerId, modelId);
	}

	getModelMetrics(providerId: InferenceProviderId, modelId: string): ModelRuntimeMetrics {
		const key = makeModelKey(providerId, modelId);
		const windowSamples = this.samples.get(key) ?? [];
		const totals = this.totals.get(key);

		if (windowSamples.length === 0) {
			return {
				providerId,
				modelId,
				totalRequests: totals?.requests ?? 0,
				totalSuccesses: totals?.successes ?? 0,
				totalFailures: totals?.failures ?? 0,
				successRate: 1,
				avgLatencyMs: 0,
				p95LatencyMs: 0,
				lastSuccessAt: totals?.lastSuccessAt,
				lastFailureAt: totals?.lastFailureAt,
			};
		}

		const successesInWindow = windowSamples.filter((s) => s.success).length;
		const latencies = windowSamples.map((s) => s.latencyMs).sort((a, b) => a - b);
		const avgLatencyMs =
			latencies.reduce((sum, v) => sum + v, 0) / latencies.length;
		const p95Index = Math.min(
			latencies.length - 1,
			Math.max(0, Math.ceil(latencies.length * 0.95) - 1),
		);

		return {
			providerId,
			modelId,
			totalRequests: totals?.requests ?? windowSamples.length,
			totalSuccesses: totals?.successes ?? successesInWindow,
			totalFailures: totals?.failures ?? windowSamples.length - successesInWindow,
			successRate: successesInWindow / windowSamples.length,
			avgLatencyMs: Math.round(avgLatencyMs * 100) / 100,
			p95LatencyMs: latencies[p95Index] ?? 0,
			lastLatencyMs: windowSamples[windowSamples.length - 1]?.latencyMs,
			lastSuccessAt: totals?.lastSuccessAt,
			lastFailureAt: totals?.lastFailureAt,
		};
	}

	// ========================================
	// CANDIDATE SELECTION & RANKING
	// ========================================

	selectCandidates(criteria: ModelSelectionCriteria): RankedModelCandidate[] {
		const freeOnly = criteria.freeOnly ?? true;
		const strategy = criteria.strategy ?? 'free_priority';
		const excludedSet = new Set<InferenceProviderId>(criteria.excludedProviders ?? []);
		const providerOrder =
			criteria.preferredProviders && criteria.preferredProviders.length > 0
				? criteria.preferredProviders
				: criteria.providerOrder ?? [
						'groq',
						'openrouter',
						'workers_ai',
						'ollama',
						'gemini',
						'nvidia_nim',
						'openai_compatible',
					];

		const providerRankMap = new Map<InferenceProviderId, number>();
		providerOrder.forEach((p, idx) => {
			if (!providerRankMap.has(p)) {
				providerRankMap.set(p, idx);
			}
		});

		const governance = criteria.dataGovernance;
		const allowPrototyping =
			criteria.allowPrototypingProviders === true ||
			governance?.allowPrototypingProviders === true;
		const allowEeaGemini = criteria.allowEeaGeminiFree === true;
		const isEea =
			governance?.isEeaOrUkOrCh === true || isEeaUkChRegion(governance?.region);
		const isConfidential =
			governance?.confidentialRepo === true ||
			governance?.containsPiiOrSecrets === true;

		const isAutoAlias =
			!criteria.requestedModel ||
			criteria.requestedModel === 'auto' ||
			criteria.requestedModel === 'helios/auto-free' ||
			criteria.requestedModel === 'helios/default';

		const pool: ModelCapabilityProfile[] = isAutoAlias
			? Array.from(this.profiles.values())
			: this.findModelsByIdentifier(criteria.requestedModel ?? '');

		const desiredOutput = criteria.desiredMaxOutputTokens ?? 1_024;
		const requiredContext = Math.max(
			criteria.minContextWindow ?? 0,
			criteria.estimatedPromptTokens + Math.min(desiredOutput, 4_096),
		);

		const ranked: RankedModelCandidate[] = [];

		for (const profile of pool) {
			const notes: string[] = [];

			// Enabled check (explicitly pinned prototyping/opt-in models still respect enabled unless registered enabled)
			if (!profile.enabled) continue;
			if (excludedSet.has(profile.providerId)) continue;
			if (
				criteria.availableProviders &&
				!criteria.availableProviders.has(profile.providerId)
			) {
				continue;
			}

			// Prototyping gate (NVIDIA NIM)
			if (profile.prototypingOnly && !allowPrototyping) {
				continue;
			}

			// Free-only filter (allows prototyping models only when allowPrototyping is explicitly opted in)
			if (freeOnly && !profile.freeEligible) {
				const prototypingOptIn = profile.prototypingOnly && allowPrototyping;
				if (!prototypingOptIn) {
					continue;
				}
			}

			// OpenRouter :free safety invariant
			if (
				freeOnly &&
				profile.providerId === 'openrouter' &&
				!isOpenRouterFreeModel(profile.modelId)
			) {
				continue;
			}

			// Workers AI paid model safety invariant
			if (
				freeOnly &&
				profile.providerId === 'workers_ai' &&
				isPaidOnlyWorkersAiModel(profile.modelId)
			) {
				continue;
			}

			// EEA / UK / CH Gemini gate
			if (profile.requiresNonEeaConsent && isEea && !allowEeaGemini) {
				continue;
			}

			// Confidential repo / PII privacy filter
			if (
				isConfidential &&
				profile.dataRetentionPolicy === 'trains_on_free_inputs' &&
				governance?.allowTrainingOnInputs !== true
			) {
				continue;
			}

			// Capabilities
			if (criteria.requireToolCalls && !profile.supportsToolCalls) continue;
			if (criteria.requireStructuredOutput && !profile.supportsStructuredOutput) continue;
			if (criteria.requireStreaming && !profile.supportsStreaming) continue;
			if (criteria.requireVision && !profile.supportsVision) continue;

			// Context window & Groq 8K TPM prompt-budget guard
			if (profile.contextWindow < requiredContext) continue;
			if (
				profile.maxRecommendedPromptTokens !== undefined &&
				criteria.estimatedPromptTokens > profile.maxRecommendedPromptTokens
			) {
				// Skip models whose per-minute TPM cap would trigger HTTP 413/429 on this prompt size.
				continue;
			}

			const metrics = this.getModelMetrics(profile.providerId, profile.modelId);
			let score = 0;

			// Provider order preference
			const orderIdx = providerRankMap.get(profile.providerId) ?? 50;
			const providerPriorityScore = Math.max(0, 100 - orderIdx * 15);

			const qualityScore = QUALITY_SCORE[profile.qualityTier];
			const latencyBaseScore = LATENCY_SCORE[profile.latencyTier];
			const observedLatencyBonus =
				metrics.totalRequests > 0
					? Math.max(0, 40 - metrics.avgLatencyMs / 250)
					: 15;
			const reliabilityFactor = 0.5 + 0.5 * metrics.successRate;

			if (criteria.taskCategory) {
				if (profile.categories.includes(criteria.taskCategory)) {
					score += 35;
					notes.push(`matches:${criteria.taskCategory}`);
				} else if (criteria.taskCategory === 'embeddings') {
					// Never route embedding requests to non-embedding chat models.
					continue;
				}
			} else if (profile.categories.length === 1 && profile.categories[0] === 'embeddings') {
				// Never select embedding-only models for general chat completions.
				continue;
			}

			switch (strategy) {
				case 'lowest_latency':
					score += latencyBaseScore * 1.4 + observedLatencyBonus * 1.5 + providerPriorityScore * 0.4;
					break;
				case 'highest_quality_free':
					score += qualityScore * 1.5 + providerPriorityScore * 0.5 + latencyBaseScore * 0.3;
					break;
				case 'max_context':
					score += Math.min(150, Math.log2(profile.contextWindow) * 8) + qualityScore * 0.5;
					break;
				case 'pinned':
					score += providerPriorityScore * 2.0 + qualityScore * 0.5;
					break;
				case 'round_robin_free':
				case 'free_priority':
				default:
					score += providerPriorityScore * 1.2 + qualityScore * 0.8 + latencyBaseScore * 0.4;
					break;
			}

			// Prefer neuron-efficient Workers AI models when ranking within Workers AI
			if (
				profile.providerId === 'workers_ai' &&
				profile.neuronsPerMillionOutput !== undefined
			) {
				const efficiencyBonus = Math.max(0, 20 - profile.neuronsPerMillionOutput / 10_000);
				score += efficiencyBonus;
				notes.push(`neuron_eff:+${efficiencyBonus.toFixed(1)}`);
			}

			score = Math.round(score * reliabilityFactor * 100) / 100;
			ranked.push({
				profile,
				score,
				metrics,
				selectionNotes: notes,
			});
		}

		ranked.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			const rankA = providerRankMap.get(a.profile.providerId) ?? 99;
			const rankB = providerRankMap.get(b.profile.providerId) ?? 99;
			if (rankA !== rankB) return rankA - rankB;
			return a.profile.id.localeCompare(b.profile.id);
		});

		if (strategy === 'round_robin_free' && ranked.length > 1 && criteria.roundRobinOffset) {
			const shift = Math.abs(criteria.roundRobinOffset) % ranked.length;
			return [...ranked.slice(shift), ...ranked.slice(0, shift)];
		}

		return ranked;
	}
}
