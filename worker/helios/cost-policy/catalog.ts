/**
 * Helios Verified Free-Tier Provider Allowance Catalog (Verified: 2026-12-01)
 *
 * Canonical source of truth for zero-cost provider limits, reset windows,
 * overrun protections, regional/terms gates, and the Workers AI paid-only
 * frontier model exclusion list.
 */

import {
	ProviderAllowanceSpecSchema,
	type ProviderAllowanceSpec,
} from '../../../shared/helios/cost-policy';

export const CATALOG_VERIFIED_AT = '2026-12-01';

/**
 * The 9 Workers AI frontier models that require Cloudflare Workers Paid or
 * prepaid AI Gateway credits and MUST be excluded in `FREE_ONLY` mode.
 * Verified against Cloudflare Workers AI pricing docs on 2026-12-01.
 */
export const PAID_ONLY_WORKERS_AI_MODELS = [
	'@cf/moonshotai/kimi-k2.6',
	'@cf/moonshotai/kimi-k2.7-code',
	'@cf/zai-org/glm-5.2',
	'@cf/zai-org/glm-5.3',
	'@cf/zai-org/glm-5.3-flash',
	'@cf/deepseek-ai/deepseek-v4-flash-0731',
	'@cf/deepseek-ai/deepseek-v4.1-flash-1017',
	'@cf/deepseek-ai/deepseek-v4-pro-0813',
	'@cf/thinkingmachines/inkling-2-small',
] as const;

export type PaidOnlyWorkersAiModel = (typeof PAID_ONLY_WORKERS_AI_MODELS)[number];

export const PAID_ONLY_WORKERS_AI_MODEL_SET: ReadonlySet<string> = new Set<string>(
	PAID_ONLY_WORKERS_AI_MODELS,
);

/**
 * Verified free-eligible Workers AI models covered by the 10,000 Neurons/day
 * Workers Free allowance (Verified: 2026-12-01).
 */
export const VERIFIED_FREE_WORKERS_AI_MODELS = [
	'@cf/qwen/qwen3-30b-a3b-fp8',
	'@cf/zai-org/glm-4.7-flash',
	'@cf/google/gemma-4-26b-a4b-it',
	'@cf/openai/gpt-oss-20b',
	'@cf/openai/gpt-oss-120b',
	'@cf/meta/llama-4-scout-17b-16e-instruct',
	'@cf/meta/llama-3.3-70b-instruct-fp8-fast',
	'@cf/nvidia/nemotron-3-120b-a12b',
	'@cf/qwen/qwen2.5-coder-32b-instruct',
	'@cf/google/embeddinggemma-2',
	'@cf/qwen/qwen3-embedding-0.6b',
	'@cf/baai/bge-m3',
] as const;

export type VerifiedFreeWorkersAiModel = (typeof VERIFIED_FREE_WORKERS_AI_MODELS)[number];

export const VERIFIED_FREE_WORKERS_AI_MODEL_SET: ReadonlySet<string> = new Set<string>(
	VERIFIED_FREE_WORKERS_AI_MODELS,
);

/**
 * Region / country codes subject to the Google Gemini API Additional Terms
 * restriction prohibiting Unpaid/Free services for apps serving EEA, UK, or CH users.
 */
export const EEA_UK_CH_REGION_CODES: ReadonlySet<string> = new Set<string>([
	'EU',
	'EEA',
	'UK',
	'GB',
	'CH',
	// EU-27
	'AT',
	'BE',
	'BG',
	'HR',
	'CY',
	'CZ',
	'DK',
	'EE',
	'FI',
	'FR',
	'DE',
	'GR',
	'HU',
	'IE',
	'IT',
	'LV',
	'LT',
	'LU',
	'MT',
	'NL',
	'PL',
	'PT',
	'RO',
	'SK',
	'SI',
	'ES',
	'SE',
	// EEA EFTA
	'IS',
	'LI',
	'NO',
]);

const RAW_PROVIDER_ALLOWANCE_SPECS: readonly ProviderAllowanceSpec[] = [
	{
		providerId: 'cloudflare_workers',
		displayName: 'Cloudflare Workers (Free Plan)',
		category: 'platform',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'daily_utc',
		limits: {
			requestsPerDay: 100_000,
			customLimits: {
				cpuMsPerInvocation: 10,
				isolateRamMb: 128,
				maxUncompressedBundleMiB: 64,
				startupTimeMs: 1_000,
				externalSubrequestsPerReq: 50,
				internalSubrequestsPerReq: 1_000,
				maxWorkers: 100,
				maxCronTriggers: 5,
				staticAssetsRequests: 'unlimited',
			},
		},
		overrunBehavior: 'hard_block',
		zeroSpendControls: [
			'Stay on Cloudflare Workers Free plan (Error 1027 / 1102 hard stop, $0 charges)',
			'Deploy to free *.workers.dev with workers_dev: true',
			'Scope assets.run_worker_first strictly to dynamic paths so static SPA hits cost 0 Worker requests',
		],
		regionalRestrictions: [],
		termsRestrictions: [],
		officialDocsUrl: 'https://developers.cloudflare.com/workers/platform/limits/',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'cloudflare_durable_objects',
		displayName: 'Cloudflare Durable Objects (SQLite-backed Free)',
		category: 'platform',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'daily_utc',
		limits: {
			requestsPerDay: 100_000,
			rowsReadPerDay: 5_000_000,
			rowsWrittenPerDay: 100_000,
			storageBytes: 5 * 1024 * 1024 * 1024,
			customLimits: {
				gbSecondsPerDay: 13_000,
				maxStoragePerDoBytes: 1024 * 1024 * 1024,
				maxClassesPerAccount: 100,
				incomingWsRequestRatio: '20:1',
			},
		},
		overrunBehavior: 'hard_block',
		zeroSpendControls: [
			'Use new_sqlite_classes exclusively (legacy KV new_classes is Paid-only)',
			'Use WebSocket Hibernation / lifecycle sleep so idle DOs consume 0 GB-s',
			'Batch SQLite writes to stay within 100,000 rows written/day',
		],
		regionalRestrictions: [],
		termsRestrictions: ['SQLite-backed Durable Objects only on Workers Free'],
		officialDocsUrl: 'https://developers.cloudflare.com/durable-objects/platform/pricing/',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'cloudflare_d1',
		displayName: 'Cloudflare D1 (Free Plan)',
		category: 'storage',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'daily_utc',
		limits: {
			rowsReadPerDay: 5_000_000,
			rowsWrittenPerDay: 100_000,
			storageBytes: 500 * 1024 * 1024,
			customLimits: {
				maxDatabasesPerAccount: 10,
				totalAccountStorageBytes: 5 * 1024 * 1024 * 1024,
				maxQueriesPerInvocation: 50,
				timeTravelDays: 7,
				maxQueryResultMb: 50,
			},
		},
		overrunBehavior: 'hard_block',
		zeroSpendControls: [
			'Hard-blocked at daily read/write limits on Workers Free ($0 charges)',
			'Run HeliosService.runRetentionCleanup() periodically to stay under 500 MB/DB',
			'Use db.batch() to amortize the 50 queries/invocation cap',
		],
		regionalRestrictions: [],
		termsRestrictions: [],
		officialDocsUrl: 'https://developers.cloudflare.com/d1/platform/pricing/',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'cloudflare_workflows',
		displayName: 'Cloudflare Workflows (Free Plan)',
		category: 'platform',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'daily_utc',
		limits: {
			requestsPerDay: 100_000,
			storageBytes: 1024 * 1024 * 1024,
			customLimits: {
				stepsPerDay: 3_000,
				maxStepsPerWorkflow: 1_024,
				cpuMsPerStep: 10,
				maxStoragePerInstanceMb: 100,
				maxStepPayloadMiB: 1,
				retentionDays: 3,
				maxConcurrentActiveInstances: 100,
			},
		},
		overrunBehavior: 'hard_block',
		zeroSpendControls: [
			'Hard-blocked at daily step/storage limits on Workers Free ($0 charges)',
			'Use step.sleep() / step.waitForEvent() during WAITING_FOR_QUOTA (0 CPU & 0 concurrency)',
		],
		regionalRestrictions: [],
		termsRestrictions: [],
		officialDocsUrl: 'https://developers.cloudflare.com/workflows/reference/pricing/',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'workers_ai',
		displayName: 'Cloudflare Workers AI (Free Allowance)',
		category: 'inference',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'daily_utc',
		limits: {
			rpm: 300,
			neuronsPerDay: 10_000,
		},
		overrunBehavior: 'hard_block',
		zeroSpendControls: [
			'Hard stop at 10,000 Neurons/day on Workers Free ($0 overage)',
			'Strict allowlist excluding all 9 paid-only Workers AI frontier models',
			'Never enable AI Gateway Unified Billing for Workers AI',
		],
		regionalRestrictions: [],
		termsRestrictions: [
			'Local wrangler dev invocations count toward the 10,000 Neurons/day cap',
			'9 paid-only frontier models strictly excluded in FREE_ONLY',
		],
		officialDocsUrl: 'https://developers.cloudflare.com/workers-ai/platform/pricing/',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'cloudflare_ai_gateway',
		displayName: 'Cloudflare AI Gateway (Core Free)',
		category: 'gateway',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'daily_utc',
		limits: {
			customLimits: {
				maxGatewaysPerAccount: 10,
				maxCachedRequestMb: 25,
				sharedObservabilityLogsGbPerDay: 0.5,
				logRetentionDays: 7,
			},
		},
		overrunBehavior: 'hard_block',
		zeroSpendControls: [
			'Enable Require provider credentials (byok_only: true)',
			'Send cf-aig-no-wholesale: true on every gateway request to disable Unified Billing fallback',
			'Keep AI Gateway Guardrails, Unified Billing, Logpush, and paid DLP disabled',
		],
		regionalRestrictions: [],
		termsRestrictions: ['Unified Billing adds a 5% fee and requires a card — forbidden in FREE_ONLY'],
		officialDocsUrl: 'https://developers.cloudflare.com/ai-gateway/reference/pricing/',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'cloudflare_browser_run',
		displayName: 'Cloudflare Browser Run (Free Plan)',
		category: 'browser',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'daily_utc',
		limits: {
			browserMinutesPerDay: 10,
			customLimits: {
				maxConcurrentBrowsers: 3,
				sessionLaunchCooldownSec: 20,
				quickActionCooldownSec: 10,
				defaultIdleTimeoutSec: 60,
				crawlJobsPerDay: 5,
				crawlMaxPages: 100,
			},
		},
		overrunBehavior: 'http_429',
		zeroSpendControls: [
			'Hard HTTP 429 at 10 minutes/day on Workers Free ($0 charges)',
			'Always close browser sessions in finally blocks to prevent 60s idle burn',
			'Track usage via X-Browser-Ms-Used header; offload full Playwright E2E to Modal/CI',
		],
		regionalRestrictions: [],
		termsRestrictions: [],
		officialDocsUrl: 'https://developers.cloudflare.com/browser-run/pricing/',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'groq',
		displayName: 'Groq Cloud API (Free Plan)',
		category: 'inference',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'rolling_24h',
		limits: {
			rpm: 30,
			rpd: 1_000,
			tpm: 8_000,
			tpd: 200_000,
			customLimits: {
				recommendedMaxPromptTokens: 6_000,
			},
		},
		overrunBehavior: 'http_429',
		zeroSpendControls: [
			'No payment method on Free Plan -> hard HTTP 429 (or 413 if single prompt > TPM)',
			'Enforce prompt-size budget (<6,000 tokens) to avoid 8,000 TPM 413/429 spikes',
		],
		regionalRestrictions: [],
		termsRestrictions: ['Org-wide per-model limits; verify live console limits'],
		officialDocsUrl: 'https://console.groq.com/docs/rate-limits',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'openrouter',
		displayName: 'OpenRouter (:free Allowlist)',
		category: 'inference',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'daily_utc',
		limits: {
			rpm: 20,
			rpd: 50,
			customLimits: {
				rpdWithLifetimeCreditsGte10Usd: 1_000,
			},
		},
		overrunBehavior: 'http_402',
		zeroSpendControls: [
			'Maintain $0 credit balance so any accidental paid request fails hard with HTTP 402',
			'Strictly enforce :free suffix on model and every fallback models entry',
			'Send provider: { allow_fallbacks: false } and cap max_tokens',
		],
		regionalRestrictions: [],
		termsRestrictions: ['Upstream free providers may log prompts unless ZDR-filtered'],
		officialDocsUrl: 'https://openrouter.ai/docs/api-reference/limits',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'gemini',
		displayName: 'Google Gemini API (Free Tier — EEA Gated)',
		category: 'inference',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'daily_pacific',
		limits: {
			rpm: 15,
			rpd: 1_500,
			tpm: 250_000,
		},
		overrunBehavior: 'http_429',
		zeroSpendControls: [
			'No billing account linked -> hard HTTP 429, $0 charge',
			'Disabled by default in shared/EEA profiles (GEMINI_FREE_ENABLED=false)',
			'Blocked for confidential repositories or inputs containing PII/secrets',
		],
		regionalRestrictions: [
			'EEA, Switzerland (CH), and United Kingdom (UK/GB) prohibited on Unpaid/Free tier per Gemini API Additional Terms',
		],
		termsRestrictions: [
			'Outside EEA/UK/CH, free prompts and outputs may be used to improve Google products and reviewed by humans',
		],
		officialDocsUrl: 'https://ai.google.dev/gemini-api/terms',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'nvidia_nim',
		displayName: 'NVIDIA NIM Hosted API (Prototyping Only)',
		category: 'inference',
		classification: 'time_limited_trial',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: false,
		resetWindow: 'per_minute',
		limits: {
			rpm: 40,
		},
		overrunBehavior: 'http_429',
		zeroSpendControls: [
			'No payment method required -> hard HTTP 429',
			'Excluded from production/shared FREE_ONLY pools; requires explicit ALLOW_PROTOTYPING_PROVIDERS=true',
		],
		regionalRestrictions: [],
		termsRestrictions: [
			'Governed by NVIDIA API Trial Terms: strictly prototyping/evaluation only; prohibits production or commercial workloads',
		],
		officialDocsUrl: 'https://docs.api.nvidia.com/nim/reference/llm-apis',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'modal_starter',
		displayName: 'Modal Starter Plan ($30/mo Recurring Compute Credit)',
		category: 'execution',
		classification: 'permanent_recurring',
		requiresPaymentMethod: true,
		eligibleForFreeOnly: true,
		resetWindow: 'monthly_billing',
		limits: {
			monthlyCreditUsd: 30,
			customLimits: {
				mandatoryWorkspaceSpendLimitUsd: 0,
				recommendedWorkspaceBudgetUsd: 28,
				freeNetworkEgressTiBPerMonth: 1,
				maxConcurrentContainers: 250,
				maxConcurrentGpus: 10,
			},
		},
		overrunBehavior: 'spend_limit_guard',
		zeroSpendControls: [
			'MANDATORY: Set Modal Workspace Spend Limit = $0 (default is non-zero!)',
			'Set Workspace Budget <= $28 in Modal Dashboard -> Usage & Billing',
			'Require MODAL_VERIFIED_ZERO_SPEND=true before enabling in FREE_ONLY',
			'Enforce per-sandbox timeoutMs, cpuLimit, memoryLimitMiB; never call token-based Modal Model APIs',
		],
		regionalRestrictions: [],
		termsRestrictions: ['Payment method required on Starter; $0 net spend depends on Workspace Spend Limit = $0'],
		officialDocsUrl: 'https://modal.com/docs/guide/billing',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'e2b',
		displayName: 'E2B Hobby Plan (One-Time $100 Promotional Trial)',
		category: 'execution',
		classification: 'promotional_credit',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: false,
		resetWindow: 'one_time',
		limits: {
			customLimits: {
				oneTimeCreditUsd: 100,
				maxConcurrentSandboxes: 20,
				maxSessionMinutes: 60,
				maxVcpu: 8,
				maxRamGiB: 8,
				maxDiskGiB: 10,
			},
		},
		overrunBehavior: 'paid_overage_risk',
		zeroSpendControls: [
			'Disabled in FREE_ONLY because $100 credit is one-time promotional trial, not permanent recurring compute',
			'Supported only as explicit BYOK / allowPromotionalCredits opt-in',
		],
		regionalRestrictions: [],
		termsRestrictions: ['One-time promotional credit with no monthly reset'],
		officialDocsUrl: 'https://e2b.dev/pricing',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'github_actions',
		displayName: 'GitHub Actions (Free Plan)',
		category: 'ci_cd',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'monthly_billing',
		limits: {
			minutesPerMonth: 2_000,
			storageBytes: 500 * 1024 * 1024,
			customLimits: {
				publicReposStandardRunners: 'unlimited',
				privateLinuxMultiplier: 1,
				privateWindowsMultiplier: 2,
				privateMacosMultiplier: 10,
				privateMacosEffectiveWallMinutes: 200,
			},
		},
		overrunBehavior: 'spend_limit_guard',
		zeroSpendControls: [
			'GitHub Free accounts default to $0 spending limit blocking overages automatically',
			'Use standard runners only (larger runners are always billed even on public repos)',
			'Gate macOS XcodeGen/Tuist runs on path changes or manual dispatch (10x multiplier on private repos)',
		],
		regionalRestrictions: [],
		termsRestrictions: ['Standard runners only in FREE_ONLY'],
		officialDocsUrl:
			'https://docs.github.com/en/billing/managing-billing-for-your-products/managing-billing-for-github-actions/about-billing-for-github-actions',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'ollama',
		displayName: 'Local / Self-Hosted Ollama',
		category: 'inference',
		classification: 'permanent_recurring',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: true,
		resetWindow: 'none',
		limits: {},
		overrunBehavior: 'hard_block',
		zeroSpendControls: ['Runs locally on user-owned hardware at $0 API spend'],
		regionalRestrictions: [],
		termsRestrictions: [],
		officialDocsUrl: 'https://ollama.com/',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
	{
		providerId: 'openai_compatible',
		displayName: 'Custom OpenAI-Compatible Endpoint (Unverified by Default)',
		category: 'inference',
		classification: 'unknown',
		requiresPaymentMethod: false,
		eligibleForFreeOnly: false,
		resetWindow: 'none',
		limits: {},
		overrunBehavior: 'paid_overage_risk',
		zeroSpendControls: [
			'Fail-closed in FREE_ONLY unless operator explicitly verifies $0 local/self-hosted billing',
		],
		regionalRestrictions: [],
		termsRestrictions: ['Unknown pricing until verified'],
		officialDocsUrl: 'https://platform.openai.com/docs/api-reference/chat',
		verifiedAt: CATALOG_VERIFIED_AT,
	},
];

// Validate catalog entries against the shared Zod contract at module load time.
export const PROVIDER_ALLOWANCE_CATALOG: readonly ProviderAllowanceSpec[] =
	RAW_PROVIDER_ALLOWANCE_SPECS.map((spec) => ProviderAllowanceSpecSchema.parse(spec));

const PROVIDER_ID_ALIASES: Readonly<Record<string, string>> = {
	modal: 'modal_starter',
	cf_workers: 'cloudflare_workers',
	cf_do: 'cloudflare_durable_objects',
	cf_d1: 'cloudflare_d1',
	cf_workflows: 'cloudflare_workflows',
	cf_ai_gateway: 'cloudflare_ai_gateway',
	cf_browser_run: 'cloudflare_browser_run',
	browser_run: 'cloudflare_browser_run',
	browser_rendering: 'cloudflare_browser_run',
};

export const PROVIDER_ALLOWANCE_BY_ID: ReadonlyMap<string, ProviderAllowanceSpec> = new Map(
	PROVIDER_ALLOWANCE_CATALOG.map((spec) => [spec.providerId, spec]),
);

export function normalizeProviderId(providerId: string): string {
	const lowered = providerId.trim().toLowerCase();
	return PROVIDER_ID_ALIASES[lowered] ?? lowered;
}

export function getProviderAllowanceSpec(providerId: string): ProviderAllowanceSpec | undefined {
	return PROVIDER_ALLOWANCE_BY_ID.get(normalizeProviderId(providerId));
}

export function isPaidOnlyWorkersAiModel(modelId: string): boolean {
	return PAID_ONLY_WORKERS_AI_MODEL_SET.has(modelId.trim());
}

export function isFreeEligibleWorkersAiModel(modelId: string): boolean {
	const normalized = modelId.trim();
	if (PAID_ONLY_WORKERS_AI_MODEL_SET.has(normalized)) {
		return false;
	}
	return VERIFIED_FREE_WORKERS_AI_MODEL_SET.has(normalized);
}

export function isOpenRouterFreeModel(modelId: string): boolean {
	const normalized = modelId.trim();
	return normalized.length > 5 && normalized.endsWith(':free');
}

export function isEeaUkChRegion(region: string | undefined): boolean {
	if (!region) {
		return false;
	}
	return EEA_UK_CH_REGION_CODES.has(region.trim().toUpperCase());
}
