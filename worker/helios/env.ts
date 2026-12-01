/**
 * Helios Typed Environment Extractor & Credential-Presence Helpers
 *
 * Cleanly extracts optional Helios bindings, zero-cost policy flags, and
 * provider configuration from Cloudflare `Env` without modifying upstream
 * `worker-configuration.d.ts` or introducing `any` types.
 */

import type { CostPolicyConfig } from '../../shared/helios/cost-policy';
import { resolveCostPolicyFromEnv } from './cost-policy/engine';
import type { AIGatewayRoutingConfig, WorkersAIBindingLike } from './intelligence/adapters';

export interface HeliosWorkflowInstanceLike {
	readonly id: string;
	status(): Promise<{ status: string; output?: unknown; error?: string }>;
	sendEvent?(options: { type: string; payload?: unknown }): Promise<void>;
}

export interface HeliosWorkflowBinding<TParams = Record<string, unknown>> {
	create(options?: { id?: string; params?: TParams }): Promise<HeliosWorkflowInstanceLike>;
	get(id: string): Promise<HeliosWorkflowInstanceLike>;
}

export interface HeliosEnv {
	// Durable Objects (SQLite-backed free-tier DOs)
	readonly HELIOS_QUOTA_COORDINATOR?: DurableObjectNamespace;
	readonly HELIOS_ORCHESTRATOR?: DurableObjectNamespace;
	readonly HELIOS_PI_AGENT?: DurableObjectNamespace;
	readonly SPACE_DO?: DurableObjectNamespace;
	readonly THINK_DO?: DurableObjectNamespace;

	// Cloudflare Workflows
	readonly HELIOS_TASK_WORKFLOW?: HeliosWorkflowBinding;

	// Platform bindings
	readonly AI?: WorkersAIBindingLike;
	readonly DB?: D1Database;
	readonly ASSETS?: Fetcher;

	// Zero-cost policy & deployment profile variables
	readonly FREE_ONLY?: string;
	readonly ALLOW_PAID_MODELS?: string;
	readonly ALLOW_PAID_FALLBACK?: string;
	readonly ALLOW_AUTOMATIC_UPGRADES?: string;
	readonly MAX_OUT_OF_POCKET_SPEND_USD?: string;
	readonly DEPLOYMENT_PROFILE?: string;
	readonly ENABLE_ARTIFACTS?: string;
	readonly ALLOW_PROMOTIONAL_CREDITS?: string;
	readonly ALLOW_PROTOTYPING_PROVIDERS?: string;
	readonly GEMINI_FREE_ENABLED?: string;
	readonly MODAL_WORKSPACE_SPEND_LIMIT_USD?: string;
	readonly MODAL_WORKSPACE_BUDGET_USD?: string;
	readonly MODAL_VERIFIED_ZERO_SPEND?: string;
	readonly AI_GATEWAY_BYOK_ONLY?: string;
	readonly AI_GATEWAY_UNIFIED_BILLING?: string;
	readonly HELIOS_SHARED_EU_DEPLOYMENT?: string;

	// Cloudflare AI Gateway & Account coordinates
	readonly CLOUDFLARE_AI_GATEWAY?: string;
	readonly CLOUDFLARE_ACCOUNT_ID?: string;
	readonly CLOUDFLARE_API_TOKEN?: string;
	readonly CLOUDFLARE_AI_GATEWAY_TOKEN?: string;

	// Inference provider keys & custom endpoints (never serialized to clients!)
	readonly GROQ_API_KEY?: string;
	readonly GROQ_BASE_URL?: string;
	readonly OPENROUTER_API_KEY?: string;
	readonly OPENROUTER_BASE_URL?: string;
	readonly GEMINI_API_KEY?: string;
	readonly GOOGLE_AI_STUDIO_API_KEY?: string;
	readonly NVIDIA_API_KEY?: string;
	readonly OLLAMA_BASE_URL?: string;
	readonly OPENAI_COMPATIBLE_BASE_URL?: string;
	readonly OPENAI_COMPATIBLE_API_KEY?: string;

	// Execution / Sandbox gateways
	readonly MODAL_GATEWAY_URL?: string;
	readonly MODAL_SANDBOX_GATEWAY_URL?: string;
	readonly MODAL_GATEWAY_SECRET?: string;
	readonly MODAL_SANDBOX_GATEWAY_SECRET?: string;
	readonly E2B_API_KEY?: string;
	readonly LOCAL_WSL_RUNNER_URL?: string;
	readonly LOCAL_WSL_RUNNER_TOKEN?: string;

	// GitHub App & Webhook integration
	readonly GITHUB_APP_ID?: string;
	readonly GITHUB_APP_PRIVATE_KEY?: string;
	readonly GITHUB_APP_INSTALLATION_ID?: string;
	readonly GITHUB_WEBHOOK_SECRET?: string;
	readonly GITHUB_TOKEN?: string;

	// Security & runtime routing
	readonly HELIOS_SANDBOX_TOKEN_SECRET?: string;
	readonly HELIOS_PREVIEW_SIGNING_SECRET?: string;
	readonly JWT_SECRET?: string;
	readonly CUSTOM_DOMAIN?: string;
	readonly PREVIEW_DOMAIN?: string;
	readonly ENVIRONMENT?: string;
}

export interface HeliosProviderCredentialPresence {
	readonly groq: boolean;
	readonly openrouter: boolean;
	readonly workersAi: boolean;
	readonly gemini: boolean;
	readonly nvidiaNim: boolean;
	readonly ollama: boolean;
	readonly openaiCompatible: boolean;
	readonly modalGateway: boolean;
	readonly modalVerifiedZeroSpend: boolean;
	readonly e2b: boolean;
	readonly localWsl: boolean;
	readonly githubApp: boolean;
	readonly githubToken: boolean;
	readonly githubWebhookSecret: boolean;
	readonly sandboxTokenSecret: boolean;
	readonly aiGateway: boolean;
}

function asRecord(env: unknown): Readonly<Record<string, unknown>> {
	if (env !== null && typeof env === 'object') {
		return env as Readonly<Record<string, unknown>>;
	}
	return {};
}

function readOptionalString(
	record: Readonly<Record<string, unknown>>,
	key: string,
): string | undefined {
	const value = record[key];
	if (typeof value === 'string') {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	return undefined;
}

function readOptionalObject<T>(
	record: Readonly<Record<string, unknown>>,
	key: string,
): T | undefined {
	const value = record[key];
	if (value !== null && typeof value === 'object') {
		return value as T;
	}
	return undefined;
}

export function parseHeliosEnvBoolean(value: string | undefined, fallback: boolean): boolean {
	if (value === undefined) return fallback;
	const normalized = value.trim().toLowerCase();
	if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
	if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
	return fallback;
}

/**
 * Extracts a cleanly typed `HeliosEnv` view from Cloudflare's `Env` binding object.
 */
export function extractHeliosEnv(
	env: Env | Partial<HeliosEnv> | Readonly<Record<string, unknown>> | undefined,
): HeliosEnv {
	const record = asRecord(env);
	return {
		HELIOS_QUOTA_COORDINATOR: readOptionalObject<DurableObjectNamespace>(
			record,
			'HELIOS_QUOTA_COORDINATOR',
		),
		HELIOS_ORCHESTRATOR: readOptionalObject<DurableObjectNamespace>(
			record,
			'HELIOS_ORCHESTRATOR',
		),
		HELIOS_PI_AGENT: readOptionalObject<DurableObjectNamespace>(record, 'HELIOS_PI_AGENT'),
		SPACE_DO: readOptionalObject<DurableObjectNamespace>(record, 'SPACE_DO'),
		THINK_DO: readOptionalObject<DurableObjectNamespace>(record, 'THINK_DO'),
		HELIOS_TASK_WORKFLOW: readOptionalObject<HeliosWorkflowBinding>(
			record,
			'HELIOS_TASK_WORKFLOW',
		),
		AI: readOptionalObject<WorkersAIBindingLike>(record, 'AI'),
		DB: readOptionalObject<D1Database>(record, 'DB'),
		ASSETS: readOptionalObject<Fetcher>(record, 'ASSETS'),

		FREE_ONLY: readOptionalString(record, 'FREE_ONLY'),
		ALLOW_PAID_MODELS: readOptionalString(record, 'ALLOW_PAID_MODELS'),
		ALLOW_PAID_FALLBACK: readOptionalString(record, 'ALLOW_PAID_FALLBACK'),
		ALLOW_AUTOMATIC_UPGRADES: readOptionalString(record, 'ALLOW_AUTOMATIC_UPGRADES'),
		MAX_OUT_OF_POCKET_SPEND_USD: readOptionalString(record, 'MAX_OUT_OF_POCKET_SPEND_USD'),
		DEPLOYMENT_PROFILE: readOptionalString(record, 'DEPLOYMENT_PROFILE'),
		ENABLE_ARTIFACTS: readOptionalString(record, 'ENABLE_ARTIFACTS'),
		ALLOW_PROMOTIONAL_CREDITS: readOptionalString(record, 'ALLOW_PROMOTIONAL_CREDITS'),
		ALLOW_PROTOTYPING_PROVIDERS: readOptionalString(record, 'ALLOW_PROTOTYPING_PROVIDERS'),
		GEMINI_FREE_ENABLED: readOptionalString(record, 'GEMINI_FREE_ENABLED'),
		MODAL_WORKSPACE_SPEND_LIMIT_USD: readOptionalString(
			record,
			'MODAL_WORKSPACE_SPEND_LIMIT_USD',
		),
		MODAL_WORKSPACE_BUDGET_USD: readOptionalString(record, 'MODAL_WORKSPACE_BUDGET_USD'),
		MODAL_VERIFIED_ZERO_SPEND: readOptionalString(record, 'MODAL_VERIFIED_ZERO_SPEND'),
		AI_GATEWAY_BYOK_ONLY: readOptionalString(record, 'AI_GATEWAY_BYOK_ONLY'),
		AI_GATEWAY_UNIFIED_BILLING: readOptionalString(record, 'AI_GATEWAY_UNIFIED_BILLING'),
		HELIOS_SHARED_EU_DEPLOYMENT: readOptionalString(record, 'HELIOS_SHARED_EU_DEPLOYMENT'),

		CLOUDFLARE_AI_GATEWAY: readOptionalString(record, 'CLOUDFLARE_AI_GATEWAY'),
		CLOUDFLARE_ACCOUNT_ID: readOptionalString(record, 'CLOUDFLARE_ACCOUNT_ID'),
		CLOUDFLARE_API_TOKEN: readOptionalString(record, 'CLOUDFLARE_API_TOKEN'),
		CLOUDFLARE_AI_GATEWAY_TOKEN: readOptionalString(record, 'CLOUDFLARE_AI_GATEWAY_TOKEN'),

		GROQ_API_KEY: readOptionalString(record, 'GROQ_API_KEY'),
		GROQ_BASE_URL: readOptionalString(record, 'GROQ_BASE_URL'),
		OPENROUTER_API_KEY: readOptionalString(record, 'OPENROUTER_API_KEY'),
		OPENROUTER_BASE_URL: readOptionalString(record, 'OPENROUTER_BASE_URL'),
		GEMINI_API_KEY: readOptionalString(record, 'GEMINI_API_KEY'),
		GOOGLE_AI_STUDIO_API_KEY: readOptionalString(record, 'GOOGLE_AI_STUDIO_API_KEY'),
		NVIDIA_API_KEY: readOptionalString(record, 'NVIDIA_API_KEY'),
		OLLAMA_BASE_URL: readOptionalString(record, 'OLLAMA_BASE_URL'),
		OPENAI_COMPATIBLE_BASE_URL: readOptionalString(record, 'OPENAI_COMPATIBLE_BASE_URL'),
		OPENAI_COMPATIBLE_API_KEY: readOptionalString(record, 'OPENAI_COMPATIBLE_API_KEY'),

		MODAL_GATEWAY_URL: readOptionalString(record, 'MODAL_GATEWAY_URL'),
		MODAL_SANDBOX_GATEWAY_URL: readOptionalString(record, 'MODAL_SANDBOX_GATEWAY_URL'),
		MODAL_GATEWAY_SECRET: readOptionalString(record, 'MODAL_GATEWAY_SECRET'),
		MODAL_SANDBOX_GATEWAY_SECRET: readOptionalString(record, 'MODAL_SANDBOX_GATEWAY_SECRET'),
		E2B_API_KEY: readOptionalString(record, 'E2B_API_KEY'),
		LOCAL_WSL_RUNNER_URL: readOptionalString(record, 'LOCAL_WSL_RUNNER_URL'),
		LOCAL_WSL_RUNNER_TOKEN: readOptionalString(record, 'LOCAL_WSL_RUNNER_TOKEN'),

		GITHUB_APP_ID: readOptionalString(record, 'GITHUB_APP_ID'),
		GITHUB_APP_PRIVATE_KEY: readOptionalString(record, 'GITHUB_APP_PRIVATE_KEY'),
		GITHUB_APP_INSTALLATION_ID: readOptionalString(record, 'GITHUB_APP_INSTALLATION_ID'),
		GITHUB_WEBHOOK_SECRET: readOptionalString(record, 'GITHUB_WEBHOOK_SECRET'),
		GITHUB_TOKEN: readOptionalString(record, 'GITHUB_TOKEN'),

		HELIOS_SANDBOX_TOKEN_SECRET: readOptionalString(record, 'HELIOS_SANDBOX_TOKEN_SECRET'),
		HELIOS_PREVIEW_SIGNING_SECRET: readOptionalString(record, 'HELIOS_PREVIEW_SIGNING_SECRET'),
		JWT_SECRET: readOptionalString(record, 'JWT_SECRET'),
		CUSTOM_DOMAIN: readOptionalString(record, 'CUSTOM_DOMAIN'),
		PREVIEW_DOMAIN: readOptionalString(record, 'PREVIEW_DOMAIN'),
		ENVIRONMENT: readOptionalString(record, 'ENVIRONMENT'),
	};
}

/**
 * Returns true when `FREE_ONLY` is explicitly enabled (`FREE_ONLY === 'true'`).
 * Used by upstream VibeSDK hooks (e.g., ThinkAgent model-config) so non-Helios
 * paid configurations retain upstream defaults unless `FREE_ONLY=true` is set.
 */
export function isExplicitFreeOnlyEnv(
	env: Env | Partial<HeliosEnv> | Readonly<Record<string, unknown>> | undefined,
): boolean {
	const heliosEnv = extractHeliosEnv(env);
	return parseHeliosEnvBoolean(heliosEnv.FREE_ONLY, false);
}

/**
 * Resolves the authoritative server-side `CostPolicyConfig` for Helios.
 * Fails closed to `FREE_ONLY=true` ($0 recurring spend) when vars are absent.
 */
export function resolveHeliosCostPolicy(
	env: Env | Partial<HeliosEnv> | Readonly<Record<string, unknown>> | undefined,
	overrides?: Partial<CostPolicyConfig>,
): CostPolicyConfig {
	return resolveCostPolicyFromEnv(asRecord(env), overrides);
}

export function resolveModalGatewayUrl(env: HeliosEnv): string | undefined {
	return env.MODAL_GATEWAY_URL ?? env.MODAL_SANDBOX_GATEWAY_URL;
}

export function resolveModalGatewaySecret(env: HeliosEnv): string | undefined {
	return env.MODAL_GATEWAY_SECRET ?? env.MODAL_SANDBOX_GATEWAY_SECRET;
}

export function isModalZeroSpendVerified(env: HeliosEnv): boolean {
	return parseHeliosEnvBoolean(env.MODAL_VERIFIED_ZERO_SPEND, false);
}

export function resolveGeminiApiKey(env: HeliosEnv): string | undefined {
	return env.GEMINI_API_KEY ?? env.GOOGLE_AI_STUDIO_API_KEY;
}

export function resolveAIGatewayConfig(env: HeliosEnv): AIGatewayRoutingConfig | undefined {
	if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_AI_GATEWAY) {
		return undefined;
	}
	return {
		accountId: env.CLOUDFLARE_ACCOUNT_ID,
		gatewayId: env.CLOUDFLARE_AI_GATEWAY,
		gatewayToken: env.CLOUDFLARE_AI_GATEWAY_TOKEN ?? env.CLOUDFLARE_API_TOKEN,
	};
}

/**
 * Returns credential presence booleans ONLY — never returns raw secret values!
 */
export function getProviderCredentialPresence(env: HeliosEnv): HeliosProviderCredentialPresence {
	return {
		groq: Boolean(env.GROQ_API_KEY),
		openrouter: Boolean(env.OPENROUTER_API_KEY),
		workersAi: Boolean(env.AI || (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN)),
		gemini: Boolean(resolveGeminiApiKey(env)),
		nvidiaNim: Boolean(env.NVIDIA_API_KEY),
		ollama: Boolean(env.OLLAMA_BASE_URL),
		openaiCompatible: Boolean(env.OPENAI_COMPATIBLE_BASE_URL),
		modalGateway: Boolean(resolveModalGatewayUrl(env) && resolveModalGatewaySecret(env)),
		modalVerifiedZeroSpend: isModalZeroSpendVerified(env),
		e2b: Boolean(env.E2B_API_KEY),
		localWsl: Boolean(env.LOCAL_WSL_RUNNER_URL),
		githubApp: Boolean(env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY),
		githubToken: Boolean(env.GITHUB_TOKEN),
		githubWebhookSecret: Boolean(env.GITHUB_WEBHOOK_SECRET),
		sandboxTokenSecret: Boolean(env.HELIOS_SANDBOX_TOKEN_SECRET || env.JWT_SECRET),
		aiGateway: Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_AI_GATEWAY),
	};
}

/**
 * Resolves the control-plane origin used to enforce separate-origin preview isolation.
 */
export function resolveControlPlaneOrigin(env: HeliosEnv, fallbackOrigin?: string): string {
	if (env.CUSTOM_DOMAIN) {
		const protocol =
			env.CUSTOM_DOMAIN.startsWith('localhost') || env.CUSTOM_DOMAIN.startsWith('127.0.0.1')
				? 'http'
				: 'https';
		return `${protocol}://${env.CUSTOM_DOMAIN}`;
	}
	if (fallbackOrigin) {
		return fallbackOrigin;
	}
	return 'https://helios-free.workers.dev';
}
