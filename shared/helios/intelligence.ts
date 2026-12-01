import { z } from 'zod';
import {
	FreeAllowanceClassificationSchema,
	UsageSourceSchema,
} from './cost-policy';

/**
 * Helios Intelligence Plane Contracts
 *
 * Multi-provider zero-cost inference routing, quota reservation, health tracking,
 * fallback events, data governance, and OpenAI-compatible + native typed messaging.
 */

export const InferenceProviderIdSchema = z.enum([
	'groq',
	'workers_ai',
	'openrouter',
	'gemini',
	'nvidia_nim',
	'ollama',
	'openai_compatible',
]);
export type InferenceProviderId = z.infer<typeof InferenceProviderIdSchema>;

export const ModelTaskCategorySchema = z.enum([
	'planning',
	'architecture',
	'coding',
	'debugging',
	'review',
	'security',
	'documentation',
	'summarization',
	'fast_utility',
	'embeddings',
	'vision',
]);
export type ModelTaskCategory = z.infer<typeof ModelTaskCategorySchema>;

export const ModelQualityTierSchema = z.enum([
	'frontier_free',
	'strong_coding',
	'balanced',
	'fast_utility',
	'embedding',
]);
export type ModelQualityTier = z.infer<typeof ModelQualityTierSchema>;

export const ModelLatencyTierSchema = z.enum([
	'ultra_fast',
	'fast',
	'standard',
	'slow',
]);
export type ModelLatencyTier = z.infer<typeof ModelLatencyTierSchema>;

export const ProviderDataRetentionPolicySchema = z.enum([
	'zero_retention',
	'provider_standard',
	'trains_on_free_inputs',
	'local_private',
	'unknown',
]);
export type ProviderDataRetentionPolicy = z.infer<typeof ProviderDataRetentionPolicySchema>;

export const ModelCapabilityProfileSchema = z.object({
	id: z.string().min(1),
	providerId: InferenceProviderIdSchema,
	modelId: z.string().min(1),
	displayName: z.string().min(1),
	classification: FreeAllowanceClassificationSchema,
	freeEligible: z.boolean(),
	contextWindow: z.number().int().positive(),
	maxOutputTokens: z.number().int().positive(),
	supportsToolCalls: z.boolean(),
	supportsStructuredOutput: z.boolean(),
	supportsStreaming: z.boolean(),
	supportsVision: z.boolean().default(false),
	supportsReasoning: z.boolean().default(false),
	categories: z.array(ModelTaskCategorySchema).min(1),
	qualityTier: ModelQualityTierSchema,
	latencyTier: ModelLatencyTierSchema,
	maxRecommendedPromptTokens: z.number().int().positive().optional(),
	neuronsPerMillionInput: z.number().nonnegative().optional(),
	neuronsPerMillionOutput: z.number().nonnegative().optional(),
	requiresFreeSuffix: z.boolean().default(false),
	requiresNonEeaConsent: z.boolean().default(false),
	prototypingOnly: z.boolean().default(false),
	dataRetentionPolicy: ProviderDataRetentionPolicySchema.default('unknown'),
	enabled: z.boolean().default(true),
});
export type ModelCapabilityProfile = z.infer<typeof ModelCapabilityProfileSchema>;

export const QuotaResetWindowSchema = z.enum([
	'per_minute',
	'daily_utc',
	'daily_pacific',
	'rolling_24h',
	'monthly',
	'none',
]);
export type QuotaResetWindow = z.infer<typeof QuotaResetWindowSchema>;

export const ProviderQuotaPolicySchema = z.object({
	providerId: InferenceProviderIdSchema,
	modelId: z.string().optional(),
	rpm: z.number().int().nonnegative().optional(),
	rpd: z.number().int().nonnegative().optional(),
	tpm: z.number().int().nonnegative().optional(),
	tpd: z.number().int().nonnegative().optional(),
	neuronsPerDay: z.number().int().nonnegative().optional(),
	maxSinglePromptTokens: z.number().int().positive().optional(),
	softThresholdRatio: z.number().min(0).max(1).default(0.85),
	hardThresholdRatio: z.number().min(0).max(1).default(0.98),
	resetWindow: QuotaResetWindowSchema,
	cooldownSecondsOn429: z.number().int().nonnegative().default(60),
	cooldownSecondsOn5xx: z.number().int().nonnegative().default(30),
	maxRetries: z.number().int().nonnegative().default(2),
});
export type ProviderQuotaPolicy = z.infer<typeof ProviderQuotaPolicySchema>;

export const QuotaReservationStatusSchema = z.enum([
	'reserved',
	'committed',
	'released',
	'expired',
]);
export type QuotaReservationStatus = z.infer<typeof QuotaReservationStatusSchema>;

export const QuotaReservationSchema = z.object({
	id: z.string().min(1),
	userId: z.string().min(1),
	projectId: z.string().optional(),
	taskId: z.string().optional(),
	providerId: InferenceProviderIdSchema,
	modelId: z.string().min(1),
	estimatedInputTokens: z.number().int().nonnegative(),
	estimatedOutputTokens: z.number().int().nonnegative(),
	estimatedNeurons: z.number().nonnegative().optional(),
	actualInputTokens: z.number().int().nonnegative().optional(),
	actualOutputTokens: z.number().int().nonnegative().optional(),
	actualNeurons: z.number().nonnegative().optional(),
	status: QuotaReservationStatusSchema,
	reservedAt: z.string().min(1),
	expiresAt: z.string().min(1),
	settledAt: z.string().optional(),
});
export type QuotaReservation = z.infer<typeof QuotaReservationSchema>;

export const InferenceMessageRoleSchema = z.enum([
	'system',
	'user',
	'assistant',
	'tool',
]);
export type InferenceMessageRole = z.infer<typeof InferenceMessageRoleSchema>;

export const InferenceToolFunctionSchema = z.object({
	name: z.string().min(1),
	description: z.string().optional(),
	parameters: z.record(z.string(), z.unknown()),
	strict: z.boolean().optional(),
});
export type InferenceToolFunction = z.infer<typeof InferenceToolFunctionSchema>;

export const InferenceToolDefinitionSchema = z.object({
	type: z.literal('function'),
	function: InferenceToolFunctionSchema,
	replaySafe: z.boolean().default(true),
});
export type InferenceToolDefinition = z.infer<typeof InferenceToolDefinitionSchema>;

export const InferenceToolCallSchema = z.object({
	id: z.string().min(1),
	type: z.literal('function'),
	function: z.object({
		name: z.string().min(1),
		arguments: z.string(),
	}),
});
export type InferenceToolCall = z.infer<typeof InferenceToolCallSchema>;

export const InferenceContentPartSchema = z.discriminatedUnion('type', [
	z.object({
		type: z.literal('text'),
		text: z.string(),
	}),
	z.object({
		type: z.literal('image_url'),
		image_url: z.object({
			url: z.string().min(1),
			detail: z.enum(['auto', 'low', 'high']).optional(),
		}),
	}),
]);
export type InferenceContentPart = z.infer<typeof InferenceContentPartSchema>;

export const InferenceMessageSchema = z.object({
	role: InferenceMessageRoleSchema,
	content: z.union([z.string(), z.array(InferenceContentPartSchema), z.null()]),
	name: z.string().optional(),
	toolCallId: z.string().optional(),
	toolCalls: z.array(InferenceToolCallSchema).optional(),
});
export type InferenceMessage = z.infer<typeof InferenceMessageSchema>;

export const InferenceResponseFormatSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('text') }),
	z.object({ type: z.literal('json_object') }),
	z.object({
		type: z.literal('json_schema'),
		json_schema: z.object({
			name: z.string().min(1),
			description: z.string().optional(),
			schema: z.record(z.string(), z.unknown()),
			strict: z.boolean().optional(),
		}),
	}),
]);
export type InferenceResponseFormat = z.infer<typeof InferenceResponseFormatSchema>;

export const InferenceToolChoiceSchema = z.union([
	z.enum(['auto', 'none', 'required']),
	z.object({
		type: z.literal('function'),
		function: z.object({ name: z.string().min(1) }),
	}),
]);
export type InferenceToolChoice = z.infer<typeof InferenceToolChoiceSchema>;

export const DataGovernanceTagsSchema = z.object({
	region: z.string().optional(),
	isEeaOrUkOrCh: z.boolean().default(false),
	confidentialRepo: z.boolean().default(false),
	containsPiiOrSecrets: z.boolean().default(false),
	allowTrainingOnInputs: z.boolean().default(false),
	allowPrototypingProviders: z.boolean().default(false),
	allowedRegions: z.array(z.string()).optional(),
});
export type DataGovernanceTags = z.infer<typeof DataGovernanceTagsSchema>;

export const InferenceRequestSchema = z.object({
	requestId: z.string().min(1),
	idempotencyKey: z.string().optional(),
	userId: z.string().optional(),
	projectId: z.string().optional(),
	taskId: z.string().optional(),
	agentRole: z.string().optional(),
	messages: z.array(InferenceMessageSchema).min(1),
	model: z.string().optional(),
	preferredProviders: z.array(InferenceProviderIdSchema).optional(),
	excludedProviders: z.array(InferenceProviderIdSchema).optional(),
	taskCategory: ModelTaskCategorySchema.optional(),
	tools: z.array(InferenceToolDefinitionSchema).optional(),
	toolChoice: InferenceToolChoiceSchema.optional(),
	responseFormat: InferenceResponseFormatSchema.optional(),
	temperature: z.number().min(0).max(2).optional(),
	maxTokens: z.number().int().positive().optional(),
	stream: z.boolean().default(false),
	nonReplayableSideEffects: z.boolean().default(false),
	dataGovernance: DataGovernanceTagsSchema.optional(),
	routingPolicyId: z.string().optional(),
	metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});
export type InferenceRequest = z.infer<typeof InferenceRequestSchema>;

export const InferenceUsageSchema = z.object({
	promptTokens: z.number().int().nonnegative(),
	completionTokens: z.number().int().nonnegative(),
	totalTokens: z.number().int().nonnegative(),
	cachedTokens: z.number().int().nonnegative().optional(),
	neuronsUsed: z.number().nonnegative().optional(),
	source: UsageSourceSchema,
});
export type InferenceUsage = z.infer<typeof InferenceUsageSchema>;

export const FallbackReasonSchema = z.enum([
	'rate_limited_429',
	'payload_too_large_413',
	'payment_required_402',
	'server_error_5xx',
	'timeout',
	'circuit_open',
	'quota_exhausted',
	'policy_blocked',
	'capability_mismatch',
	'network_error',
]);
export type FallbackReason = z.infer<typeof FallbackReasonSchema>;

export const FallbackEventSchema = z.object({
	id: z.string().min(1),
	requestId: z.string().min(1),
	fromProvider: InferenceProviderIdSchema,
	fromModel: z.string().min(1),
	toProvider: InferenceProviderIdSchema.optional(),
	toModel: z.string().optional(),
	reason: FallbackReasonSchema,
	httpStatus: z.number().int().optional(),
	errorMessage: z.string(),
	latencyMs: z.number().nonnegative(),
	occurredAt: z.string().min(1),
});
export type FallbackEvent = z.infer<typeof FallbackEventSchema>;

export const InferenceFinishReasonSchema = z.enum([
	'stop',
	'length',
	'tool_calls',
	'content_filter',
	'error',
]);
export type InferenceFinishReason = z.infer<typeof InferenceFinishReasonSchema>;

export const InferenceResponseSchema = z.object({
	id: z.string().min(1),
	requestId: z.string().min(1),
	providerId: InferenceProviderIdSchema,
	modelId: z.string().min(1),
	content: z.string(),
	toolCalls: z.array(InferenceToolCallSchema).optional(),
	structuredOutput: z.record(z.string(), z.unknown()).optional(),
	finishReason: InferenceFinishReasonSchema,
	usage: InferenceUsageSchema,
	latencyMs: z.number().nonnegative(),
	fallbackCount: z.number().int().nonnegative().default(0),
	fallbackChain: z.array(FallbackEventSchema).optional(),
	createdAt: z.string().min(1),
});
export type InferenceResponse = z.infer<typeof InferenceResponseSchema>;

export const InferenceToolCallDeltaSchema = z.object({
	index: z.number().int().nonnegative(),
	id: z.string().optional(),
	type: z.literal('function').optional(),
	function: z.object({
		name: z.string().optional(),
		arguments: z.string().optional(),
	}).optional(),
});
export type InferenceToolCallDelta = z.infer<typeof InferenceToolCallDeltaSchema>;

export const InferenceStreamChunkSchema = z.object({
	id: z.string().min(1),
	requestId: z.string().min(1),
	providerId: InferenceProviderIdSchema,
	modelId: z.string().min(1),
	deltaContent: z.string().optional(),
	deltaToolCalls: z.array(InferenceToolCallDeltaSchema).optional(),
	finishReason: InferenceFinishReasonSchema.optional(),
	usage: InferenceUsageSchema.optional(),
	sequence: z.number().int().nonnegative(),
	createdAt: z.string().min(1),
});
export type InferenceStreamChunk = z.infer<typeof InferenceStreamChunkSchema>;

export const RoutingStrategySchema = z.enum([
	'free_priority',
	'lowest_latency',
	'highest_quality_free',
	'max_context',
	'round_robin_free',
	'pinned',
]);
export type RoutingStrategy = z.infer<typeof RoutingStrategySchema>;

export const RoutingPolicySchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	strategy: RoutingStrategySchema.default('free_priority'),
	providerOrder: z.array(InferenceProviderIdSchema).min(1),
	requireToolCalls: z.boolean().default(false),
	requireStructuredOutput: z.boolean().default(false),
	minContextWindow: z.number().int().positive().optional(),
	maxFallbackAttempts: z.number().int().nonnegative().default(4),
	blockReplayOnSideEffects: z.boolean().default(true),
	enforceFreeOnly: z.boolean().default(true),
	allowLocalOllamaFallback: z.boolean().default(true),
	gatewayByokOnly: z.boolean().default(true),
});
export type RoutingPolicy = z.infer<typeof RoutingPolicySchema>;

export const ProviderCircuitStateSchema = z.enum([
	'closed',
	'half_open',
	'open',
]);
export type ProviderCircuitState = z.infer<typeof ProviderCircuitStateSchema>;

export const ProviderHealthSnapshotSchema = z.object({
	providerId: InferenceProviderIdSchema,
	circuitState: ProviderCircuitStateSchema,
	healthy: z.boolean(),
	consecutiveFailures: z.number().int().nonnegative().default(0),
	lastStatusCode: z.number().int().optional(),
	lastError: z.string().optional(),
	avgLatencyMs: z.number().nonnegative().optional(),
	cooldownUntil: z.string().optional(),
	quotaExhausted: z.boolean().default(false),
	quotaResetAt: z.string().optional(),
	checkedAt: z.string().min(1),
});
export type ProviderHealthSnapshot = z.infer<typeof ProviderHealthSnapshotSchema>;
