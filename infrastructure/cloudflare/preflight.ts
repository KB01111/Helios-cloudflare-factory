/**
 * Helios FREE_ONLY Deployment Preflight Validator
 *
 * Verifies that a Cloudflare Workers deployment configuration, package dependencies,
 * and environment variables strictly comply with Helios's $0/month FREE_ONLY profile.
 *
 * Usable both as:
 *   1. CLI tool: `bun run infrastructure/cloudflare/preflight.ts --config wrangler.free.jsonc [--json]`
 *   2. Pure library: `import { runPreflightValidation, parseJsonc } from './preflight'`
 *      (100% Workers/Vitest compatible — zero Node built-ins loaded unless invoked from disk/CLI).
 */

export type PreflightSeverity = 'error' | 'warning';

export type PreflightCategory =
	| 'bindings'
	| 'quota'
	| 'env'
	| 'models'
	| 'dependencies'
	| 'modal'
	| 'ai-gateway'
	| 'config';

export interface PreflightFinding {
	code: string;
	severity: PreflightSeverity;
	category: PreflightCategory;
	message: string;
	remediation: string;
	field?: string;
}

export interface PreflightResult {
	ok: boolean;
	profile: string;
	configPath?: string;
	errors: PreflightFinding[];
	warnings: PreflightFinding[];
	checksRun: number;
	timestamp: string;
}

export interface WranglerDurableObjectBinding {
	name?: string;
	class_name?: string;
	script_name?: string;
}

export interface WranglerMigration {
	tag?: string;
	new_classes?: string[];
	new_sqlite_classes?: string[];
	deleted_classes?: string[];
	renamed_classes?: Array<{ from: string; to: string }>;
}

export interface WranglerAssetsConfig {
	directory?: string;
	binding?: string;
	not_found_handling?: string;
	run_worker_first?: boolean | string[];
}

export interface WranglerObservabilityConfig {
	enabled?: boolean;
	head_sampling_rate?: number;
	logs?: {
		enabled?: boolean;
		invocation_logs?: boolean;
	};
	traces?: {
		enabled?: boolean;
	};
}

export interface WranglerUnsafeConfig {
	bindings?: Array<{
		name?: string;
		type?: string;
		[key: string]: unknown;
	}>;
}

export interface WranglerConfig {
	name?: string;
	main?: string;
	compatibility_date?: string;
	compatibility_flags?: string[];
	workers_dev?: boolean;
	preview_urls?: boolean;
	routes?: unknown[];
	route?: unknown;
	assets?: WranglerAssetsConfig;
	observability?: WranglerObservabilityConfig;
	unsafe?: WranglerUnsafeConfig;
	worker_loaders?: unknown[];
	containers?: unknown[];
	artifacts?: unknown[];
	dispatch_namespaces?: unknown[];
	tail_consumers?: unknown[];
	r2_buckets?: unknown[];
	d1_databases?: unknown[];
	kv_namespaces?: unknown[];
	workflows?: unknown[];
	ai?: Record<string, unknown>;
	browser?: Record<string, unknown>;
	durable_objects?: {
		bindings?: WranglerDurableObjectBinding[];
	};
	migrations?: WranglerMigration[];
	vars?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface PackageJsonManifest {
	name?: string;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
}

export interface PreflightValidationInput {
	wranglerConfig: WranglerConfig;
	packageJson?: PackageJsonManifest;
	envVars?: Record<string, string>;
	configuredModels?: string[];
	configPath?: string;
	/** Treat R2 bindings as hard errors instead of warnings (strict no-card mode). */
	strictNoCardR2?: boolean;
	/** Treat paid-only CF SDKs present in package.json dependencies as hard errors. */
	strictPackageDeps?: boolean;
}

/**
 * Verified 2026-12-01 list of 9 Cloudflare Workers AI frontier models that require
 * Workers Paid or prepaid AI Gateway credits and are NOT eligible on Workers Free.
 */
export const PAID_WORKERS_AI_MODELS: readonly string[] = [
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

export const PAID_ONLY_BINDING_KEYS: readonly {
	key: keyof WranglerConfig;
	code: string;
	label: string;
	remediation: string;
}[] = [
	{
		key: 'worker_loaders',
		code: 'BINDING_PAID_WORKER_LOADERS',
		label: 'Dynamic Workers (`worker_loaders`)',
		remediation:
			'Remove `worker_loaders` from wrangler config and use Helios Tiered Previews (Browser / Modal Sandbox / GitHub Pages / User Deploy).',
	},
	{
		key: 'containers',
		code: 'BINDING_PAID_CONTAINERS',
		label: 'Cloudflare Containers (`containers`)',
		remediation:
			'Remove `containers` from wrangler config and use the Modal Starter $30/mo credit Linux sandbox gateway (`infrastructure/modal/sandbox_gateway.py`).',
	},
	{
		key: 'artifacts',
		code: 'BINDING_PAID_ARTIFACTS',
		label: 'Cloudflare Artifacts (`artifacts`)',
		remediation:
			'Remove `artifacts` and set `ENABLE_ARTIFACTS="false"` so SpaceDO uses free SQLite (`SqlBackend`) + GitHub authoritative repos.',
	},
	{
		key: 'dispatch_namespaces',
		code: 'BINDING_PAID_DISPATCH_NAMESPACES',
		label: 'Workers for Platforms (`dispatch_namespaces`, $25/mo paid add-on)',
		remediation:
			'Remove `dispatch_namespaces` from wrangler config; deploy generated apps to user-owned Cloudflare accounts or GitHub Pages instead.',
	},
	{
		key: 'tail_consumers',
		code: 'BINDING_PAID_TAIL_CONSUMERS',
		label: 'Tail Workers (`tail_consumers`)',
		remediation:
			'Remove `tail_consumers` (Workers Paid/Enterprise only) and rely on free Workers Observability (0.5 GB/day, 7-day retention).',
	},
] as const;

export const PAID_ONLY_DO_CLASSES: ReadonlySet<string> = new Set([
	'UserAppSandboxService',
	'Sandbox',
]);

export const PAID_ONLY_DO_BINDINGS: ReadonlySet<string> = new Set([
	'Sandbox',
]);

/**
 * Packages incompatible with Cloudflare Workers V8 isolates (e.g. Node gRPC / native browser binaries)
 * that must never be added to runtime `dependencies` of the Worker bundle.
 */
export const WORKERS_INCOMPATIBLE_RUNTIME_PACKAGES: readonly {
	name: string;
	reason: string;
}[] = [
	{
		name: 'modal',
		reason: 'Depends on @grpc/grpc-js / nice-grpc (Node HTTP/2 gRPC) and cannot run in Cloudflare Workers. Call the Modal HTTPS FastAPI gateway via fetch() instead.',
	},
	{
		name: '@grpc/grpc-js',
		reason: 'Node-only gRPC transport incompatible with Cloudflare Workers V8 isolates.',
	},
	{
		name: 'nice-grpc',
		reason: 'Node-only gRPC library incompatible with Cloudflare Workers V8 isolates.',
	},
	{
		name: 'computesdk',
		reason: 'Pulls Node-only daemond/@benchsdk/cli; incompatible with Cloudflare Workers.',
	},
	{
		name: '@computesdk/modal',
		reason: 'Transitively depends on Node-only `modal` (@grpc/grpc-js); incompatible with Cloudflare Workers.',
	},
	{
		name: 'playwright',
		reason: 'Spawns native browser binaries; run Playwright only inside Modal Linux sandboxes or GitHub Actions CI.',
	},
	{
		name: '@playwright/test',
		reason: 'Spawns native browser binaries; run Playwright only inside Modal Linux sandboxes or GitHub Actions CI.',
	},
	{
		name: 'e2b',
		reason: 'E2B Hobby is a one-time $100 promotional credit (not permanent recurring $0) and requires Node >= 22.19.',
	},
	{
		name: '@e2b/code-interpreter',
		reason: 'E2B Hobby is a one-time $100 promotional credit (not permanent recurring $0).',
	},
] as const;

/**
 * Upstream paid-only Cloudflare packages. Present in upstream VibeSDK `package.json` for upstream
 * diff compatibility, so reported as warnings by default (errors when `strictPackageDeps: true`).
 */
export const PAID_CF_SDK_PACKAGES: readonly {
	name: string;
	reason: string;
}[] = [
	{
		name: '@cloudflare/containers',
		reason: 'Cloudflare Containers requires Workers Paid; must never be bound or invoked in FREE_ONLY.',
	},
	{
		name: '@cloudflare/sandbox',
		reason: 'Cloudflare Sandboxes requires Workers Paid (Containers + Dynamic Workers); must never be bound or invoked in FREE_ONLY.',
	},
	{
		name: '@computesdk/cloudflare',
		reason: 'Targets paid Cloudflare Sandbox containers; disabled in FREE_ONLY.',
	},
] as const;

export const REQUIRED_ZERO_COST_VARS: Readonly<Record<string, string>> = {
	FREE_ONLY: 'true',
	ALLOW_PAID_MODELS: 'false',
	ALLOW_PAID_FALLBACK: 'false',
	ALLOW_AUTOMATIC_UPGRADES: 'false',
	MAX_OUT_OF_POCKET_SPEND_USD: '0',
};

/**
 * Strip single-line (`//`), multi-line (`/* ... *\/`), and trailing commas from JSONC
 * without corrupting string literals (such as URLs `https://...` or globs `**\/*`).
 */
export function stripJsoncCommentsAndTrailingCommas(input: string): string {
	let withoutComments = '';
	let i = 0;
	let inString = false;
	let escaped = false;

	while (i < input.length) {
		const ch = input[i];
		const next = i + 1 < input.length ? input[i + 1] : '';

		if (inString) {
			withoutComments += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			i++;
			continue;
		}

		if (ch === '"') {
			inString = true;
			withoutComments += ch;
			i++;
			continue;
		}

		if (ch === '/' && next === '/') {
			i += 2;
			while (i < input.length && input[i] !== '\n' && input[i] !== '\r') {
				i++;
			}
			continue;
		}

		if (ch === '/' && next === '*') {
			i += 2;
			while (i + 1 < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
				if (input[i] === '\n') {
					withoutComments += '\n';
				}
				i++;
			}
			i += 2;
			continue;
		}

		withoutComments += ch;
		i++;
	}

	// Remove trailing commas outside of string literals
	let result = '';
	inString = false;
	escaped = false;

	for (let j = 0; j < withoutComments.length; j++) {
		const ch = withoutComments[j];
		if (inString) {
			result += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}

		if (ch === '"') {
			inString = true;
			result += ch;
			continue;
		}

		if (ch === ',') {
			let k = j + 1;
			while (k < withoutComments.length && /\s/.test(withoutComments[k])) {
				k++;
			}
			if (k < withoutComments.length && (withoutComments[k] === '}' || withoutComments[k] === ']')) {
				continue;
			}
		}

		result += ch;
	}

	return result;
}

export function parseJsonc<T = WranglerConfig>(raw: string): T {
	const cleaned = stripJsoncCommentsAndTrailingCommas(raw);
	return JSON.parse(cleaned) as T;
}

/**
 * Parse a `.dev.vars` / `.env` file into key-value pairs.
 */
export function parseDotEnv(raw: string): Record<string, string> {
	const vars: Record<string, string> = {};
	const lines = raw.split(/\r?\n/);

	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) {
			continue;
		}
		const eqIdx = trimmed.indexOf('=');
		if (eqIdx <= 0) {
			continue;
		}
		const key = trimmed.slice(0, eqIdx).trim();
		let value = trimmed.slice(eqIdx + 1).trim();

		if (
			(value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
			(value.startsWith("'") && value.endsWith("'") && value.length >= 2)
		) {
			value = value.slice(1, -1);
		} else {
			// Strip trailing inline comment preceded by whitespace
			const commentIdx = value.search(/\s+#/);
			if (commentIdx !== -1) {
				value = value.slice(0, commentIdx).trim();
			}
		}

		vars[key] = value;
	}

	return vars;
}

function normalizeStringVar(value: unknown): string | undefined {
	if (typeof value === 'string') return value.trim();
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	return undefined;
}

function isNonEmptyArray(value: unknown): value is unknown[] {
	return Array.isArray(value) && value.length > 0;
}

export function runPreflightValidation(input: PreflightValidationInput): PreflightResult {
	const findings: PreflightFinding[] = [];
	let checksRun = 0;

	const config = input.wranglerConfig;
	const strictNoCardR2 = input.strictNoCardR2 ?? false;
	const strictPackageDeps = input.strictPackageDeps ?? false;

	// Build effective env map (wrangler vars overridden by envVars/.dev.vars)
	const effectiveVars: Record<string, string> = {};
	if (config.vars && typeof config.vars === 'object') {
		for (const [k, v] of Object.entries(config.vars)) {
			const normalized = normalizeStringVar(v);
			if (normalized !== undefined) {
				effectiveVars[k] = normalized;
			}
		}
	}
	if (input.envVars) {
		for (const [k, v] of Object.entries(input.envVars)) {
			effectiveVars[k] = v.trim();
		}
	}

	// 1. Paid-only top-level Wrangler bindings
	for (const bindingRule of PAID_ONLY_BINDING_KEYS) {
		checksRun++;
		const val = config[bindingRule.key];
		if (isNonEmptyArray(val) || (val && typeof val === 'object' && !Array.isArray(val))) {
			findings.push({
				code: bindingRule.code,
				severity: 'error',
				category: 'bindings',
				field: String(bindingRule.key),
				message: `Paid-only Cloudflare binding detected: ${bindingRule.label}.`,
				remediation: bindingRule.remediation,
			});
		}
	}

	// 2. Durable Object bindings (no Sandbox / UserAppSandboxService)
	checksRun++;
	const doBindings = config.durable_objects?.bindings ?? [];
	for (const binding of doBindings) {
		if (
			(binding.name && PAID_ONLY_DO_BINDINGS.has(binding.name)) ||
			(binding.class_name && PAID_ONLY_DO_CLASSES.has(binding.class_name))
		) {
			findings.push({
				code: 'BINDING_PAID_SANDBOX_DO',
				severity: 'error',
				category: 'bindings',
				field: 'durable_objects.bindings',
				message: `Paid-only Sandbox Durable Object binding detected (name="${binding.name ?? ''}", class_name="${binding.class_name ?? ''}").`,
				remediation:
					'Remove the Sandbox / UserAppSandboxService Durable Object binding in FREE_ONLY and use the Modal Starter sandbox gateway instead.',
			});
		}
	}

	// 3. Durable Object migrations (SQLite-only; no legacy KV `new_classes` and no Sandbox class)
	checksRun++;
	const migrations = config.migrations ?? [];
	for (const migration of migrations) {
		if (isNonEmptyArray(migration.new_classes)) {
			findings.push({
				code: 'BINDING_PAID_KV_DO_MIGRATION',
				severity: 'error',
				category: 'bindings',
				field: `migrations[${migration.tag ?? '?'}].new_classes`,
				message: `Legacy KV-backed Durable Object migration \`new_classes\` (${migration.new_classes.join(', ')}) is Paid-only and blocks Workers Free.`,
				remediation: 'Use `new_sqlite_classes` for all Durable Objects on Cloudflare Workers Free.',
			});
		}
		if (isNonEmptyArray(migration.new_sqlite_classes)) {
			for (const cls of migration.new_sqlite_classes) {
				if (PAID_ONLY_DO_CLASSES.has(cls)) {
					findings.push({
						code: 'BINDING_PAID_SANDBOX_MIGRATION',
						severity: 'error',
						category: 'bindings',
						field: `migrations[${migration.tag ?? '?'}].new_sqlite_classes`,
						message: `Paid-only Sandbox class \`${cls}\` declared in DO migrations.`,
						remediation: `Remove \`${cls}\` from \`new_sqlite_classes\` in FREE_ONLY.`,
					});
				}
			}
		}
	}

	// 4. R2 card-activation caveat
	checksRun++;
	if (isNonEmptyArray(config.r2_buckets)) {
		findings.push({
			code: 'BINDING_R2_CARD_ACTIVATION',
			severity: strictNoCardR2 ? 'error' : 'warning',
			category: 'bindings',
			field: 'r2_buckets',
			message:
				'R2 bucket binding (`r2_buckets`) detected. Although R2 has a 10 GB free tier, Cloudflare Dashboard requires a credit card on file to activate R2.',
			remediation:
				'Omit `r2_buckets` in strict no-card FREE_ONLY deployments (Helios gracefully falls back when TEMPLATES_BUCKET is absent).',
		});
	}

	// 5. Unsafe rate limiter bindings advisory
	checksRun++;
	const unsafeBindings = config.unsafe?.bindings ?? [];
	const hasUnsafeRateLimiter = unsafeBindings.some((b) => b.type === 'ratelimit');
	if (hasUnsafeRateLimiter) {
		findings.push({
			code: 'BINDING_UNSAFE_RATELIMIT',
			severity: 'warning',
			category: 'bindings',
			field: 'unsafe.bindings',
			message: 'Unsafe `ratelimit` bindings detected (`API_RATE_LIMITER` / `AUTH_RATE_LIMITER`).',
			remediation:
				'Omit unsafe rate-limit bindings in `wrangler.free.jsonc`; Helios automatically falls back to SQLite `DORateLimitStore`.',
		});
	}

	// 6. Static Assets `run_worker_first` quota trap
	checksRun++;
	const runWorkerFirst = config.assets?.run_worker_first;
	if (runWorkerFirst === true) {
		findings.push({
			code: 'QUOTA_RUN_WORKER_FIRST_TRUE',
			severity: 'error',
			category: 'quota',
			field: 'assets.run_worker_first',
			message:
				'`assets.run_worker_first: true` routes EVERY static JS/CSS/font asset through the Worker, burning the 100,000 requests/day Workers Free quota.',
			remediation:
				'Scope `assets.run_worker_first` to dynamic routes only, e.g. `["/api/*", "/oauth/*", "/auth/*", "/space/*", "/apps/*", "/webhooks/*"]`.',
		});
	} else if (Array.isArray(runWorkerFirst)) {
		const hasCatchAll = runWorkerFirst.some((pattern) => pattern === '/*' || pattern === '*');
		if (hasCatchAll) {
			findings.push({
				code: 'QUOTA_RUN_WORKER_FIRST_WILDCARD',
				severity: 'error',
				category: 'quota',
				field: 'assets.run_worker_first',
				message:
					'`assets.run_worker_first` contains a catch-all wildcard (`"/*"` or `"*"`), which routes static assets through the Worker and exhausts daily Worker quota.',
				remediation:
					'Restrict `assets.run_worker_first` strictly to dynamic API/auth/webhook paths.',
			});
		}
	}

	// 7. `workers_dev` reachability & hardcoded custom routes check
	checksRun++;
	const hasRoutes = isNonEmptyArray(config.routes) || Boolean(config.route);
	const customDomain = effectiveVars.CUSTOM_DOMAIN ?? '';
	if (config.workers_dev === false && !hasRoutes && customDomain === '') {
		findings.push({
			code: 'CONFIG_WORKERS_DEV_DISABLED',
			severity: 'error',
			category: 'config',
			field: 'workers_dev',
			message:
				'`workers_dev: false` with no `routes` and no `CUSTOM_DOMAIN` makes the Worker unreachable.',
			remediation: 'Set `"workers_dev": true` in `wrangler.free.jsonc` for $0 deployment on `*.workers.dev`.',
		});
	} else if (hasRoutes) {
		findings.push({
			code: 'CONFIG_HARDCODED_CUSTOM_ROUTES',
			severity: 'warning',
			category: 'config',
			field: 'routes',
			message:
				'Hardcoded `routes` detected. Registering a custom domain is an external paid cost and fails deploy if the zone is not owned.',
			remediation:
				'Remove hardcoded `routes` from `wrangler.free.jsonc` and set `"workers_dev": true` for $0 default deployment.',
		});
	}

	// 8. Observability sampling check (free tier is 0.5 GB/day)
	checksRun++;
	if (
		config.observability?.enabled &&
		typeof config.observability.head_sampling_rate === 'number' &&
		config.observability.head_sampling_rate >= 1
	) {
		findings.push({
			code: 'QUOTA_OBSERVABILITY_FULL_SAMPLING',
			severity: 'warning',
			category: 'quota',
			field: 'observability.head_sampling_rate',
			message:
				'`observability.head_sampling_rate` is set to 1 (100%). Workers Free Observability caps at 0.5 GB/day.',
			remediation: 'Lower `observability.head_sampling_rate` (e.g. `0.1`) to preserve daily free ingestion quota.',
		});
	}

	// 9. Required Zero-Cost Environment Invariants
	for (const [envKey, expectedVal] of Object.entries(REQUIRED_ZERO_COST_VARS)) {
		checksRun++;
		const actual = effectiveVars[envKey];
		if (actual === undefined || actual === '') {
			findings.push({
				code: `ENV_MISSING_${envKey}`,
				severity: 'error',
				category: 'env',
				field: `vars.${envKey}`,
				message: `Missing required FREE_ONLY invariant \`${envKey}\` (expected \`"${expectedVal}"\`).`,
				remediation: `Set \`"${envKey}": "${expectedVal}"\` in \`wrangler.free.jsonc\` \`vars\`.`,
			});
		} else if (envKey === 'MAX_OUT_OF_POCKET_SPEND_USD') {
			const numeric = Number(actual);
			if (!Number.isFinite(numeric) || numeric !== 0) {
				findings.push({
					code: 'ENV_INVALID_MAX_SPEND',
					severity: 'error',
					category: 'env',
					field: 'vars.MAX_OUT_OF_POCKET_SPEND_USD',
					message: `\`MAX_OUT_OF_POCKET_SPEND_USD\` must be \`"0"\` in FREE_ONLY mode (found \`"${actual}"\`).`,
					remediation: 'Set `"MAX_OUT_OF_POCKET_SPEND_USD": "0"` to guarantee zero out-of-pocket spend.',
				});
			}
		} else if (actual.toLowerCase() !== expectedVal) {
			findings.push({
				code: `ENV_INVALID_${envKey}`,
				severity: 'error',
				category: 'env',
				field: `vars.${envKey}`,
				message: `Zero-cost invariant violation: \`${envKey}\` is \`"${actual}"\`, must be \`"${expectedVal}"\`.`,
				remediation: `Set \`"${envKey}": "${expectedVal}"\` in \`wrangler.free.jsonc\` and remove any override in \`.dev.vars\`.`,
			});
		}
	}

	// 10. ENABLE_ARTIFACTS must not be true
	checksRun++;
	if (effectiveVars.ENABLE_ARTIFACTS?.toLowerCase() === 'true') {
		findings.push({
			code: 'ENV_ARTIFACTS_ENABLED',
			severity: 'error',
			category: 'env',
			field: 'vars.ENABLE_ARTIFACTS',
			message: '`ENABLE_ARTIFACTS` is `"true"`, but Cloudflare Artifacts is Paid-only.',
			remediation: 'Set `"ENABLE_ARTIFACTS": "false"` so SpaceDO uses free SQLite `SqlBackend`.',
		});
	}

	// 11. Regional / Terms gates (Gemini Free & NVIDIA NIM prototyping-only)
	checksRun++;
	if (effectiveVars.GEMINI_FREE_ENABLED?.toLowerCase() === 'true') {
		findings.push({
			code: 'ENV_GEMINI_FREE_TERMS_GATE',
			severity: 'warning',
			category: 'env',
			field: 'vars.GEMINI_FREE_ENABLED',
			message:
				'`GEMINI_FREE_ENABLED="true"`: Gemini API Additional Terms prohibit using Free/Unpaid services for apps made available to users in EEA, Switzerland, or UK, and allow Google to train on free inputs.',
			remediation:
				'Keep `GEMINI_FREE_ENABLED="false"` for shared/EU/confidential deployments; enable only for personal non-EEA non-confidential use.',
		});
	}

	checksRun++;
	if (effectiveVars.ALLOW_PROTOTYPING_PROVIDERS?.toLowerCase() === 'true') {
		findings.push({
			code: 'ENV_PROTOTYPING_PROVIDERS_ENABLED',
			severity: 'warning',
			category: 'env',
			field: 'vars.ALLOW_PROTOTYPING_PROVIDERS',
			message:
				'`ALLOW_PROTOTYPING_PROVIDERS="true"`: NVIDIA NIM free tier is governed by Trial Terms prohibiting production/commercial workloads.',
			remediation:
				'Set `ALLOW_PROTOTYPING_PROVIDERS="false"` in production deployments.',
		});
	}

	// 12. AI Gateway Unified Billing & Guardrails checks
	checksRun++;
	if (
		effectiveVars.AI_GATEWAY_UNIFIED_BILLING?.toLowerCase() === 'true' ||
		effectiveVars.USE_UNIFIED_BILLING?.toLowerCase() === 'true'
	) {
		findings.push({
			code: 'AIG_UNIFIED_BILLING_ENABLED',
			severity: 'error',
			category: 'ai-gateway',
			field: 'vars.AI_GATEWAY_UNIFIED_BILLING',
			message:
				'Cloudflare AI Gateway Unified Billing is enabled. Unified Billing adds a 5% fee, requires a card, and can go negative and charge the card on file.',
			remediation:
				'Set `AI_GATEWAY_UNIFIED_BILLING="false"`, `AI_GATEWAY_BYOK_ONLY="true"`, enable `byok_only: true` on the gateway, and send `cf-aig-no-wholesale: true` on requests.',
		});
	}

	checksRun++;
	if (effectiveVars.AI_GATEWAY_BYOK_ONLY?.toLowerCase() === 'false') {
		findings.push({
			code: 'AIG_BYOK_ONLY_DISABLED',
			severity: 'error',
			category: 'ai-gateway',
			field: 'vars.AI_GATEWAY_BYOK_ONLY',
			message: '`AI_GATEWAY_BYOK_ONLY` is `"false"`, risking accidental paid Unified Billing fallback.',
			remediation: 'Set `AI_GATEWAY_BYOK_ONLY="true"` and configure `byok_only: true` in Cloudflare AI Gateway settings.',
		});
	}

	checksRun++;
	if (effectiveVars.AI_GATEWAY_GUARDRAILS?.toLowerCase() === 'true') {
		findings.push({
			code: 'AIG_GUARDRAILS_ENABLED',
			severity: 'warning',
			category: 'ai-gateway',
			field: 'vars.AI_GATEWAY_GUARDRAILS',
			message:
				'AI Gateway Guardrails consumes Workers AI Neurons (`@cf/meta/llama-guard-3-8b`), rapidly depleting the 10,000 Neurons/day free allowance.',
			remediation: 'Disable AI Gateway Guardrails in FREE_ONLY mode.',
		});
	}

	// 13. Paid Workers AI Frontier Models & Non-Free OpenRouter Models check
	checksRun++;
	const candidateModelValues: Array<{ source: string; value: string }> = [];
	for (const [key, val] of Object.entries(effectiveVars)) {
		if (val) {
			candidateModelValues.push({ source: `vars.${key}`, value: val });
		}
	}
	for (const model of input.configuredModels ?? []) {
		candidateModelValues.push({ source: 'configuredModels', value: model });
	}

	const reportedPaidModels = new Set<string>();
	for (const { source, value } of candidateModelValues) {
		for (const paidModel of PAID_WORKERS_AI_MODELS) {
			if (value.includes(paidModel)) {
				const dedupKey = `${source}:${paidModel}`;
				if (!reportedPaidModels.has(dedupKey)) {
					reportedPaidModels.add(dedupKey);
					findings.push({
						code: 'MODEL_PAID_WORKERS_AI',
						severity: 'error',
						category: 'models',
						field: source,
						message: `Paid-only Workers AI frontier model \`${paidModel}\` referenced in ${source}. Requires Workers Paid or prepaid credits.`,
						remediation:
							'Replace with a free-eligible Workers AI model (e.g. `@cf/qwen/qwen3-30b-a3b-fp8`, `@cf/zai-org/glm-4.7-flash`, `@cf/openai/gpt-oss-20b`) or route via Groq / OpenRouter `:free`.',
					});
				}
			}
		}

		// OpenRouter model env vars must strictly end with `:free`
		if (
			source.startsWith('vars.OPENROUTER_') &&
			source.toUpperCase().includes('MODEL') &&
			value.trim() !== ''
		) {
			const models = value.split(',').map((m) => m.trim()).filter(Boolean);
			for (const modelId of models) {
				if (!modelId.endsWith(':free')) {
					findings.push({
						code: 'MODEL_OPENROUTER_NON_FREE',
						severity: 'error',
						category: 'models',
						field: source,
						message: `OpenRouter model \`${modelId}\` in ${source} does not end with \`:free\`.`,
						remediation: 'Allowlist only `:free` OpenRouter model variants and keep your OpenRouter balance at $0.',
					});
				}
			}
		}
	}

	// 14. Modal Zero-Spend Verification Gate
	checksRun++;
	const modalEnabled =
		Boolean(effectiveVars.MODAL_SANDBOX_GATEWAY_URL) ||
		effectiveVars.MODAL_ENABLED?.toLowerCase() === 'true' ||
		effectiveVars.SANDBOX_PROVIDER?.toLowerCase() === 'modal';

	if (modalEnabled) {
		if (effectiveVars.MODAL_VERIFIED_ZERO_SPEND?.toLowerCase() !== 'true') {
			findings.push({
				code: 'MODAL_ZERO_SPEND_UNVERIFIED',
				severity: 'error',
				category: 'modal',
				field: 'vars.MODAL_VERIFIED_ZERO_SPEND',
				message:
					'Modal sandbox provider is enabled, but `MODAL_VERIFIED_ZERO_SPEND` is not `"true"`. Modal Starter defaults to a non-zero spend limit above the $30/mo credit!',
				remediation:
					'In Modal Dashboard -> Usage & Billing, set Workspace Spend Limit = $0 and Workspace Budget <= $28, then set `MODAL_VERIFIED_ZERO_SPEND="true"`.',
			});
		}

		if (effectiveVars.MODAL_WORKSPACE_BUDGET_USD) {
			const budget = Number(effectiveVars.MODAL_WORKSPACE_BUDGET_USD);
			if (!Number.isFinite(budget) || budget > 28 || budget < 0) {
				findings.push({
					code: 'MODAL_BUDGET_EXCEEDS_SAFETY_CAP',
					severity: 'error',
					category: 'modal',
					field: 'vars.MODAL_WORKSPACE_BUDGET_USD',
					message: `\`MODAL_WORKSPACE_BUDGET_USD\` is \`${effectiveVars.MODAL_WORKSPACE_BUDGET_USD}\`; must be <= 28 to stay safely inside the $30/mo recurring Starter credit.`,
					remediation: 'Set Workspace Budget <= $28 and Workspace Spend Limit = $0 in Modal Dashboard.',
				});
			}
		}
	}

	// 15. Package.json dependency checks
	if (input.packageJson) {
		checksRun++;
		const runtimeDeps = input.packageJson.dependencies ?? {};

		for (const pkg of WORKERS_INCOMPATIBLE_RUNTIME_PACKAGES) {
			if (Object.prototype.hasOwnProperty.call(runtimeDeps, pkg.name)) {
				findings.push({
					code: 'DEP_WORKERS_INCOMPATIBLE',
					severity: 'error',
					category: 'dependencies',
					field: `package.json#dependencies.${pkg.name}`,
					message: `Workers-incompatible or non-free runtime dependency \`${pkg.name}\` found in package.json: ${pkg.reason}`,
					remediation: `Remove \`${pkg.name}\` from Worker runtime dependencies.`,
				});
			}
		}

		for (const pkg of PAID_CF_SDK_PACKAGES) {
			if (Object.prototype.hasOwnProperty.call(runtimeDeps, pkg.name)) {
				findings.push({
					code: 'DEP_PAID_CLOUDFLARE_SDK',
					severity: strictPackageDeps ? 'error' : 'warning',
					category: 'dependencies',
					field: `package.json#dependencies.${pkg.name}`,
					message: `Paid-only Cloudflare SDK \`${pkg.name}\` is listed in package.json dependencies: ${pkg.reason}`,
					remediation:
						'Ensure no Wrangler bindings or FREE_ONLY runtime code paths invoke this package (kept in package.json only for upstream VibeSDK compatibility).',
				});
			}
		}
	}

	const errors = findings.filter((f) => f.severity === 'error');
	const warnings = findings.filter((f) => f.severity === 'warning');

	return {
		ok: errors.length === 0,
		profile: effectiveVars.DEPLOYMENT_PROFILE ?? 'free_only',
		configPath: input.configPath,
		errors,
		warnings,
		checksRun,
		timestamp: new Date().toISOString(),
	};
}

export interface DiskPreflightOptions {
	configPath?: string;
	packageJsonPath?: string;
	envPath?: string;
	strictNoCardR2?: boolean;
	strictPackageDeps?: boolean;
}

/**
 * Node/Bun filesystem runner for the preflight validator.
 * Dynamically imports `node:fs` and `node:path` so the pure library stays 100% Workers-safe.
 */
export async function runPreflightFromDisk(options: DiskPreflightOptions = {}): Promise<PreflightResult> {
	const fs = await import('node:fs');
	const path = await import('node:path');

	const configPath = path.resolve(options.configPath ?? 'wrangler.free.jsonc');
	if (!fs.existsSync(configPath)) {
		return {
			ok: false,
			profile: 'free_only',
			configPath,
			errors: [
				{
					code: 'CONFIG_FILE_NOT_FOUND',
					severity: 'error',
					category: 'config',
					field: 'configPath',
					message: `Wrangler config file not found at ${configPath}`,
					remediation: 'Pass `--config wrangler.free.jsonc` or create `wrangler.free.jsonc` at the repository root.',
				},
			],
			warnings: [],
			checksRun: 1,
			timestamp: new Date().toISOString(),
		};
	}

	let wranglerConfig: WranglerConfig;
	try {
		const rawConfig = fs.readFileSync(configPath, 'utf8');
		wranglerConfig = parseJsonc<WranglerConfig>(rawConfig);
	} catch (error) {
		return {
			ok: false,
			profile: 'free_only',
			configPath,
			errors: [
				{
					code: 'CONFIG_PARSE_ERROR',
					severity: 'error',
					category: 'config',
					field: 'configPath',
					message: `Failed to parse JSONC config ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
					remediation: 'Fix syntax errors in the Wrangler JSONC file.',
				},
			],
			warnings: [],
			checksRun: 1,
			timestamp: new Date().toISOString(),
		};
	}

	let packageJson: PackageJsonManifest | undefined;
	const pkgPath = path.resolve(options.packageJsonPath ?? 'package.json');
	if (fs.existsSync(pkgPath)) {
		try {
			packageJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as PackageJsonManifest;
		} catch {
			// Non-fatal; skip malformed package.json if not explicitly valid
		}
	}

	let envVars: Record<string, string> | undefined;
	const envFilePath = options.envPath ? path.resolve(options.envPath) : path.resolve('.dev.vars');
	if (fs.existsSync(envFilePath)) {
		envVars = parseDotEnv(fs.readFileSync(envFilePath, 'utf8'));
	}

	return runPreflightValidation({
		wranglerConfig,
		packageJson,
		envVars,
		configPath,
		strictNoCardR2: options.strictNoCardR2,
		strictPackageDeps: options.strictPackageDeps,
	});
}

function formatHumanReport(result: PreflightResult): string {
	const lines: string[] = [];
	const statusBadge = result.ok ? 'PASS' : 'FAIL';
	lines.push(`[Helios Preflight] ${statusBadge} (profile=${result.profile}, checks=${result.checksRun})`);
	if (result.configPath) {
		lines.push(`Config: ${result.configPath}`);
	}

	if (result.errors.length > 0) {
		lines.push('');
		lines.push(`Errors (${result.errors.length}):`);
		for (const err of result.errors) {
			lines.push(`  [ERROR] ${err.code}${err.field ? ` (${err.field})` : ''}: ${err.message}`);
			lines.push(`          Remediation: ${err.remediation}`);
		}
	}

	if (result.warnings.length > 0) {
		lines.push('');
		lines.push(`Warnings (${result.warnings.length}):`);
		for (const warn of result.warnings) {
			lines.push(`  [WARN]  ${warn.code}${warn.field ? ` (${warn.field})` : ''}: ${warn.message}`);
			lines.push(`          Remediation: ${warn.remediation}`);
		}
	}

	if (result.ok) {
		lines.push('');
		lines.push('All FREE_ONLY zero-cost deployment invariants satisfied.');
	}

	return lines.join('\n');
}

async function runCli(): Promise<void> {
	const args = process.argv.slice(2);
	let configPath = 'wrangler.free.jsonc';
	let envPath: string | undefined;
	let packageJsonPath = 'package.json';
	let jsonOutput = false;
	let strictNoCardR2 = false;
	let strictPackageDeps = false;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--json') {
			jsonOutput = true;
		} else if (arg === '--strict-r2') {
			strictNoCardR2 = true;
		} else if (arg === '--strict-deps') {
			strictPackageDeps = true;
		} else if (arg === '--config' && args[i + 1]) {
			configPath = args[++i];
		} else if (arg === '--env' && args[i + 1]) {
			envPath = args[++i];
		} else if (arg === '--package-json' && args[i + 1]) {
			packageJsonPath = args[++i];
		} else if (arg === '--help' || arg === '-h') {
			console.log(
				'Usage: bun run infrastructure/cloudflare/preflight.ts [--config wrangler.free.jsonc] [--env .dev.vars] [--package-json package.json] [--strict-r2] [--strict-deps] [--json]',
			);
			process.exit(0);
		}
	}

	const result = await runPreflightFromDisk({
		configPath,
		envPath,
		packageJsonPath,
		strictNoCardR2,
		strictPackageDeps,
	});

	if (jsonOutput) {
		console.log(JSON.stringify(result, null, 2));
	} else {
		console.log(formatHumanReport(result));
	}

	process.exit(result.ok ? 0 : 1);
}

// Only execute CLI when run directly under Bun/Node (never when imported in Vitest/Workers)
const isDirectExecution =
	typeof process !== 'undefined' &&
	Array.isArray(process.argv) &&
	typeof process.argv[1] === 'string' &&
	(process.argv[1].endsWith('preflight.ts') || process.argv[1].endsWith('preflight.js'));

if (isDirectExecution) {
	void runCli();
}
