import { z } from 'zod';

/**
 * Helios Cost Policy & Zero-Cost Enforcement Contracts
 *
 * Enforces strict $0 recurring out-of-pocket operation by default (`FREE_ONLY`)
 * and cleanly distinguishes permanent recurring free allowances from one-time
 * promotional credits, time-limited trials, and paid-only services.
 */

export const FreeAllowanceClassificationSchema = z.enum([
	'permanent_recurring',
	'promotional_credit',
	'time_limited_trial',
	'paid_only',
	'unknown',
]);
export type FreeAllowanceClassification = z.infer<typeof FreeAllowanceClassificationSchema>;

export const CostPolicyProfileSchema = z.enum([
	'free_only',
	'capped_budget',
	'unrestricted',
]);
export type CostPolicyProfile = z.infer<typeof CostPolicyProfileSchema>;

export const CostPolicyConfigSchema = z.object({
	FREE_ONLY: z.boolean().default(true),
	ALLOW_PAID_MODELS: z.boolean().default(false),
	ALLOW_PAID_FALLBACK: z.boolean().default(false),
	ALLOW_AUTOMATIC_UPGRADES: z.boolean().default(false),
	MAX_OUT_OF_POCKET_SPEND_USD: z.number().min(0).default(0),
	profileName: CostPolicyProfileSchema.default('free_only'),
	enforceHardBlocks: z.boolean().default(true),
	allowPromotionalCredits: z.boolean().default(false),
	allowPrototypingProviders: z.boolean().default(false),
	allowEeaGeminiFree: z.boolean().default(false),
	modalWorkspaceSpendLimitUsd: z.number().min(0).default(0),
	modalWorkspaceBudgetUsd: z.number().min(0).default(28),
	updatedAt: z.string().optional(),
});
export type CostPolicyConfig = z.infer<typeof CostPolicyConfigSchema>;

export const DEFAULT_FREE_ONLY_COST_POLICY: CostPolicyConfig = {
	FREE_ONLY: true,
	ALLOW_PAID_MODELS: false,
	ALLOW_PAID_FALLBACK: false,
	ALLOW_AUTOMATIC_UPGRADES: false,
	MAX_OUT_OF_POCKET_SPEND_USD: 0,
	profileName: 'free_only',
	enforceHardBlocks: true,
	allowPromotionalCredits: false,
	allowPrototypingProviders: false,
	allowEeaGeminiFree: false,
	modalWorkspaceSpendLimitUsd: 0,
	modalWorkspaceBudgetUsd: 28,
};

export const ProviderCategorySchema = z.enum([
	'platform',
	'inference',
	'execution',
	'ci_cd',
	'storage',
	'browser',
	'gateway',
	'deployment',
	'observability',
]);
export type ProviderCategory = z.infer<typeof ProviderCategorySchema>;

export const AllowanceResetWindowSchema = z.enum([
	'per_minute',
	'daily_utc',
	'daily_pacific',
	'rolling_24h',
	'monthly_billing',
	'one_time',
	'none',
]);
export type AllowanceResetWindow = z.infer<typeof AllowanceResetWindowSchema>;

export const OverrunBehaviorSchema = z.enum([
	'hard_block',
	'http_429',
	'http_402',
	'spend_limit_guard',
	'paid_overage_risk',
]);
export type OverrunBehavior = z.infer<typeof OverrunBehaviorSchema>;

export const ProviderAllowanceLimitsSchema = z.object({
	rpm: z.number().nonnegative().optional(),
	rpd: z.number().nonnegative().optional(),
	tpm: z.number().nonnegative().optional(),
	tpd: z.number().nonnegative().optional(),
	neuronsPerDay: z.number().nonnegative().optional(),
	requestsPerDay: z.number().nonnegative().optional(),
	rowsReadPerDay: z.number().nonnegative().optional(),
	rowsWrittenPerDay: z.number().nonnegative().optional(),
	storageBytes: z.number().nonnegative().optional(),
	monthlyCreditUsd: z.number().nonnegative().optional(),
	minutesPerMonth: z.number().nonnegative().optional(),
	browserMinutesPerDay: z.number().nonnegative().optional(),
	customLimits: z.record(z.string(), z.union([z.number(), z.string()])).optional(),
});
export type ProviderAllowanceLimits = z.infer<typeof ProviderAllowanceLimitsSchema>;

export const ProviderAllowanceSpecSchema = z.object({
	providerId: z.string().min(1),
	displayName: z.string().min(1),
	category: ProviderCategorySchema,
	classification: FreeAllowanceClassificationSchema,
	requiresPaymentMethod: z.boolean(),
	eligibleForFreeOnly: z.boolean(),
	resetWindow: AllowanceResetWindowSchema,
	limits: ProviderAllowanceLimitsSchema,
	overrunBehavior: OverrunBehaviorSchema,
	zeroSpendControls: z.array(z.string()),
	regionalRestrictions: z.array(z.string()).default([]),
	termsRestrictions: z.array(z.string()).default([]),
	officialDocsUrl: z.string().url(),
	verifiedAt: z.string().min(1),
});
export type ProviderAllowanceSpec = z.infer<typeof ProviderAllowanceSpecSchema>;

export const UsageSourceSchema = z.enum([
	'live_provider_reported',
	'local_estimate',
]);
export type UsageSource = z.infer<typeof UsageSourceSchema>;

export const UsageWindowSchema = z.enum([
	'minute',
	'day',
	'month',
	'lifetime',
]);
export type UsageWindow = z.infer<typeof UsageWindowSchema>;

export const UsageSnapshotSchema = z.object({
	id: z.string().min(1),
	providerId: z.string().min(1),
	modelId: z.string().optional(),
	userId: z.string().optional(),
	projectId: z.string().optional(),
	source: UsageSourceSchema,
	window: UsageWindowSchema,
	windowStart: z.string().min(1),
	windowEnd: z.string().min(1),
	requestsUsed: z.number().nonnegative().default(0),
	requestsLimit: z.number().nonnegative().optional(),
	inputTokensUsed: z.number().nonnegative().default(0),
	outputTokensUsed: z.number().nonnegative().default(0),
	tokensLimit: z.number().nonnegative().optional(),
	neuronsUsed: z.number().nonnegative().optional(),
	neuronsLimit: z.number().nonnegative().optional(),
	computeSecondsUsed: z.number().nonnegative().optional(),
	computeCreditUsdUsed: z.number().nonnegative().optional(),
	computeCreditUsdLimit: z.number().nonnegative().optional(),
	estimatedOutOfPocketUsd: z.number().nonnegative().default(0),
	remainingRatio: z.number().min(0).max(1).optional(),
	rawHeaders: z.record(z.string(), z.string()).optional(),
	capturedAt: z.string().min(1),
});
export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;

export const ProviderKillSwitchSchema = z.object({
	providerId: z.string().min(1),
	disabled: z.boolean(),
	reason: z.string().optional(),
	triggeredBy: z.string().optional(),
	triggeredAt: z.string().optional(),
	autoResumeAt: z.string().optional(),
});
export type ProviderKillSwitch = z.infer<typeof ProviderKillSwitchSchema>;

export const KillSwitchStateSchema = z.object({
	globalHalted: z.boolean().default(false),
	globalReason: z.string().optional(),
	globalTriggeredBy: z.string().optional(),
	globalTriggeredAt: z.string().optional(),
	providers: z.record(z.string(), ProviderKillSwitchSchema).default({}),
	updatedAt: z.string().min(1),
});
export type KillSwitchState = z.infer<typeof KillSwitchStateSchema>;

export const CostEvaluationActionSchema = z.enum([
	'inference',
	'sandbox_exec',
	'deploy',
	'ci_run',
	'browser_run',
	'storage_write',
	'binding_check',
]);
export type CostEvaluationAction = z.infer<typeof CostEvaluationActionSchema>;

export const CostEvaluationRequestSchema = z.object({
	action: CostEvaluationActionSchema,
	providerId: z.string().min(1),
	modelId: z.string().optional(),
	classification: FreeAllowanceClassificationSchema,
	estimatedOutOfPocketUsd: z.number().nonnegative().default(0),
	estimatedTokens: z.number().nonnegative().optional(),
	estimatedNeurons: z.number().nonnegative().optional(),
	estimatedComputeSeconds: z.number().nonnegative().optional(),
	isFallback: z.boolean().default(false),
	requiresPaidUpgrade: z.boolean().default(false),
	isPrototypingOnly: z.boolean().default(false),
	region: z.string().optional(),
	confidentialRepo: z.boolean().default(false),
	userId: z.string().optional(),
	projectId: z.string().optional(),
	taskId: z.string().optional(),
});
export type CostEvaluationRequest = z.infer<typeof CostEvaluationRequestSchema>;

export const CostDecisionReasonCodeSchema = z.enum([
	'ALLOWED_FREE',
	'ALLOWED_WITHIN_BUDGET',
	'BLOCKED_GLOBAL_KILL_SWITCH',
	'BLOCKED_PROVIDER_KILL_SWITCH',
	'BLOCKED_PAID_MODEL',
	'BLOCKED_PAID_FALLBACK',
	'BLOCKED_AUTOMATIC_UPGRADE',
	'BLOCKED_SPEND_CAP_EXCEEDED',
	'BLOCKED_NON_PERMANENT_ALLOWANCE',
	'BLOCKED_PROTOTYPING_POLICY',
	'BLOCKED_REGIONAL_POLICY',
	'BLOCKED_CONFIDENTIAL_POLICY',
	'BLOCKED_QUOTA_EXHAUSTED',
	'BLOCKED_UNKNOWN_ALLOWANCE',
]);
export type CostDecisionReasonCode = z.infer<typeof CostDecisionReasonCodeSchema>;

export const CostEvaluationDecisionSchema = z.object({
	allowed: z.boolean(),
	reasonCode: CostDecisionReasonCodeSchema,
	explanation: z.string().min(1),
	policyApplied: CostPolicyConfigSchema,
	estimatedOutOfPocketUsd: z.number().nonnegative(),
	alternativeHint: z.string().optional(),
	evaluatedAt: z.string().min(1),
});
export type CostEvaluationDecision = z.infer<typeof CostEvaluationDecisionSchema>;
