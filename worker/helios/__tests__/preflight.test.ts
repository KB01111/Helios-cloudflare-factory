import { describe, expect, it } from 'vitest';
import wranglerFreeRaw from '../../../wrangler.free.jsonc?raw';
import wranglerPaidRaw from '../../../wrangler.jsonc?raw';
import {
	PAID_WORKERS_AI_MODELS,
	parseDotEnv,
	parseJsonc,
	runPreflightValidation,
	type WranglerConfig,
} from '../../../infrastructure/cloudflare/preflight';
import { isOriginAllowed } from '../../config/security';
import { downloadR2Image, ImageType, uploadImageToR2 } from '../../utils/images';
import { createFreeOnlyTieredPreviewResponse } from '../../api/handlers/space-preview';

function makeValidFreeConfig(overrides: Partial<WranglerConfig> = {}): WranglerConfig {
	return {
		name: 'helios-free',
		main: 'worker/index.ts',
		compatibility_date: '2026-05-23',
		compatibility_flags: ['nodejs_compat'],
		workers_dev: true,
		assets: {
			directory: 'dist/client',
			not_found_handling: 'single-page-application',
			run_worker_first: ['/api/*', '/oauth/*', '/auth/*', '/space/*', '/apps/*', '/webhooks/*'],
			binding: 'ASSETS',
		},
		observability: {
			enabled: true,
			head_sampling_rate: 0.1,
		},
		durable_objects: {
			bindings: [
				{ class_name: 'CodeGeneratorAgent', name: 'CodeGenObject' },
				{ class_name: 'DORateLimitStore', name: 'DORateLimitStore' },
				{ class_name: 'SpaceDO', name: 'SPACE_DO' },
			],
		},
		migrations: [
			{
				tag: 'v1',
				new_sqlite_classes: ['CodeGeneratorAgent', 'DORateLimitStore', 'SpaceDO'],
			},
		],
		vars: {
			FREE_ONLY: 'true',
			ALLOW_PAID_MODELS: 'false',
			ALLOW_PAID_FALLBACK: 'false',
			ALLOW_AUTOMATIC_UPGRADES: 'false',
			MAX_OUT_OF_POCKET_SPEND_USD: '0',
			DEPLOYMENT_PROFILE: 'free_only',
			ENABLE_ARTIFACTS: 'false',
			GEMINI_FREE_ENABLED: 'false',
			ALLOW_PROTOTYPING_PROVIDERS: 'false',
			MODAL_VERIFIED_ZERO_SPEND: 'false',
			AI_GATEWAY_BYOK_ONLY: 'true',
			AI_GATEWAY_UNIFIED_BILLING: 'false',
			CUSTOM_DOMAIN: '',
		},
		...overrides,
	};
}

describe('Helios FREE_ONLY Preflight Validator', () => {
	describe('Real repository wrangler configs', () => {
		it('accepts wrangler.free.jsonc with zero errors and zero warnings', () => {
			const parsed = parseJsonc<WranglerConfig>(wranglerFreeRaw);
			const result = runPreflightValidation({
				wranglerConfig: parsed,
				configPath: 'wrangler.free.jsonc',
				strictNoCardR2: true,
			});

			expect(result.ok).toBe(true);
			expect(result.errors).toEqual([]);
			expect(result.warnings).toEqual([]);
			expect(result.profile).toBe('free_only');
			expect(result.checksRun).toBeGreaterThan(10);
		});

		it('rejects upstream paid wrangler.jsonc with paid-only bindings and quota traps', () => {
			const parsed = parseJsonc<WranglerConfig>(wranglerPaidRaw);
			const result = runPreflightValidation({
				wranglerConfig: parsed,
				configPath: 'wrangler.jsonc',
			});

			expect(result.ok).toBe(false);
			const errorCodes = result.errors.map((e) => e.code);
			expect(errorCodes).toContain('BINDING_PAID_WORKER_LOADERS');
			expect(errorCodes).toContain('BINDING_PAID_CONTAINERS');
			expect(errorCodes).toContain('BINDING_PAID_ARTIFACTS');
			expect(errorCodes).toContain('BINDING_PAID_DISPATCH_NAMESPACES');
			expect(errorCodes).toContain('BINDING_PAID_SANDBOX_DO');
			expect(errorCodes).toContain('QUOTA_RUN_WORKER_FIRST_TRUE');
			expect(errorCodes).toContain('ENV_MISSING_FREE_ONLY');

			const warningCodes = result.warnings.map((w) => w.code);
			expect(warningCodes).toContain('BINDING_R2_CARD_ACTIVATION');
			expect(warningCodes).toContain('CONFIG_HARDCODED_CUSTOM_ROUTES');
		});
	});

	describe('JSONC and .dev.vars parsers', () => {
		it('strips line comments, block comments, and trailing commas without corrupting URLs or globs', () => {
			const raw = `{
				// Line comment
				"url": "https://example.workers.dev/api/*?a=1", /* inline block */
				"globs": ["**/*.md", "**/*.md?raw",],
				/* Multi-line
				   comment */
				"nested": { "ok": true, },
			}`;
			const parsed = parseJsonc<{ url: string; globs: string[]; nested: { ok: boolean } }>(raw);
			expect(parsed.url).toBe('https://example.workers.dev/api/*?a=1');
			expect(parsed.globs).toEqual(['**/*.md', '**/*.md?raw']);
			expect(parsed.nested.ok).toBe(true);
		});

		it('parses .dev.vars files ignoring comments and handling quotes', () => {
			const parsed = parseDotEnv(`
				# Comment line
				FREE_ONLY="true"
				MAX_OUT_OF_POCKET_SPEND_USD='0'
				GROQ_API_KEY=gsk_test_123 # inline comment
			`);
			expect(parsed).toEqual({
				FREE_ONLY: 'true',
				MAX_OUT_OF_POCKET_SPEND_USD: '0',
				GROQ_API_KEY: 'gsk_test_123',
			});
		});
	});

	describe('Paid-only Cloudflare binding rejection', () => {
		it('rejects worker_loaders, containers, artifacts, dispatch_namespaces, and tail_consumers', () => {
			const result = runPreflightValidation({
				wranglerConfig: makeValidFreeConfig({
					worker_loaders: [{ binding: 'LOADER' }],
					containers: [{ class_name: 'UserAppSandboxService' }],
					artifacts: [{ binding: 'ARTIFACTS', namespace: 'ns' }],
					dispatch_namespaces: [{ binding: 'DISPATCHER', namespace: 'ns' }],
					tail_consumers: [{ service: 'my-tail-worker' }],
				}),
			});

			expect(result.ok).toBe(false);
			const codes = result.errors.map((e) => e.code);
			expect(codes).toContain('BINDING_PAID_WORKER_LOADERS');
			expect(codes).toContain('BINDING_PAID_CONTAINERS');
			expect(codes).toContain('BINDING_PAID_ARTIFACTS');
			expect(codes).toContain('BINDING_PAID_DISPATCH_NAMESPACES');
			expect(codes).toContain('BINDING_PAID_TAIL_CONSUMERS');
		});

		it('rejects Sandbox DO binding and UserAppSandboxService migration', () => {
			const result = runPreflightValidation({
				wranglerConfig: makeValidFreeConfig({
					durable_objects: {
						bindings: [{ name: 'Sandbox', class_name: 'UserAppSandboxService' }],
					},
					migrations: [
						{ tag: 'v1', new_sqlite_classes: ['UserAppSandboxService'] },
					],
				}),
			});

			expect(result.ok).toBe(false);
			const codes = result.errors.map((e) => e.code);
			expect(codes).toContain('BINDING_PAID_SANDBOX_DO');
			expect(codes).toContain('BINDING_PAID_SANDBOX_MIGRATION');
		});

		it('rejects legacy KV-backed Durable Object new_classes migrations', () => {
			const result = runPreflightValidation({
				wranglerConfig: makeValidFreeConfig({
					migrations: [{ tag: 'v1', new_classes: ['LegacyDO'] }],
				}),
			});

			expect(result.ok).toBe(false);
			expect(result.errors.map((e) => e.code)).toContain('BINDING_PAID_KV_DO_MIGRATION');
		});

		it('warns on r2_buckets by default and errors when strictNoCardR2 is true', () => {
			const cfg = makeValidFreeConfig({
				r2_buckets: [{ binding: 'TEMPLATES_BUCKET', bucket_name: 'test-bucket' }],
			});

			const defaultRes = runPreflightValidation({ wranglerConfig: cfg });
			expect(defaultRes.ok).toBe(true);
			expect(defaultRes.warnings.map((w) => w.code)).toContain('BINDING_R2_CARD_ACTIVATION');

			const strictRes = runPreflightValidation({ wranglerConfig: cfg, strictNoCardR2: true });
			expect(strictRes.ok).toBe(false);
			expect(strictRes.errors.map((e) => e.code)).toContain('BINDING_R2_CARD_ACTIVATION');
		});
	});

	describe('Quota traps & reachability checks', () => {
		it('rejects assets.run_worker_first: true and wildcard catch-alls', () => {
			const resBool = runPreflightValidation({
				wranglerConfig: makeValidFreeConfig({
					assets: { directory: 'dist/client', run_worker_first: true },
				}),
			});
			expect(resBool.ok).toBe(false);
			expect(resBool.errors.map((e) => e.code)).toContain('QUOTA_RUN_WORKER_FIRST_TRUE');

			const resWildcard = runPreflightValidation({
				wranglerConfig: makeValidFreeConfig({
					assets: { directory: 'dist/client', run_worker_first: ['/*'] },
				}),
			});
			expect(resWildcard.ok).toBe(false);
			expect(resWildcard.errors.map((e) => e.code)).toContain('QUOTA_RUN_WORKER_FIRST_WILDCARD');
		});

		it('rejects workers_dev: false without custom routes or CUSTOM_DOMAIN', () => {
			const result = runPreflightValidation({
				wranglerConfig: makeValidFreeConfig({ workers_dev: false }),
			});
			expect(result.ok).toBe(false);
			expect(result.errors.map((e) => e.code)).toContain('CONFIG_WORKERS_DEV_DISABLED');
		});
	});

	describe('Zero-cost env invariants, models, AI Gateway & Modal gates', () => {
		it('rejects missing or violated zero-cost env flags', () => {
			const result = runPreflightValidation({
				wranglerConfig: makeValidFreeConfig({
					vars: {
						FREE_ONLY: 'false',
						ALLOW_PAID_MODELS: 'true',
						ALLOW_PAID_FALLBACK: 'true',
						ALLOW_AUTOMATIC_UPGRADES: 'true',
						MAX_OUT_OF_POCKET_SPEND_USD: '5',
						ENABLE_ARTIFACTS: 'true',
					},
				}),
			});

			expect(result.ok).toBe(false);
			const codes = result.errors.map((e) => e.code);
			expect(codes).toContain('ENV_INVALID_FREE_ONLY');
			expect(codes).toContain('ENV_INVALID_ALLOW_PAID_MODELS');
			expect(codes).toContain('ENV_INVALID_ALLOW_PAID_FALLBACK');
			expect(codes).toContain('ENV_INVALID_ALLOW_AUTOMATIC_UPGRADES');
			expect(codes).toContain('ENV_INVALID_MAX_SPEND');
			expect(codes).toContain('ENV_ARTIFACTS_ENABLED');
		});

		it('rejects every one of the 9 paid-only Workers AI frontier models', () => {
			expect(PAID_WORKERS_AI_MODELS.length).toBe(9);
			for (const paidModel of PAID_WORKERS_AI_MODELS) {
				const result = runPreflightValidation({
					wranglerConfig: makeValidFreeConfig(),
					configuredModels: [paidModel],
				});
				expect(result.ok).toBe(false);
				expect(result.errors.map((e) => e.code)).toContain('MODEL_PAID_WORKERS_AI');
			}
		});

		it('rejects non-:free OpenRouter models and AI Gateway Unified Billing', () => {
			const result = runPreflightValidation({
				wranglerConfig: makeValidFreeConfig(),
				envVars: {
					OPENROUTER_DEFAULT_MODEL: 'anthropic/claude-sonnet-4',
					AI_GATEWAY_UNIFIED_BILLING: 'true',
					AI_GATEWAY_BYOK_ONLY: 'false',
					AI_GATEWAY_GUARDRAILS: 'true',
				},
			});

			expect(result.ok).toBe(false);
			const codes = result.errors.map((e) => e.code);
			expect(codes).toContain('MODEL_OPENROUTER_NON_FREE');
			expect(codes).toContain('AIG_UNIFIED_BILLING_ENABLED');
			expect(codes).toContain('AIG_BYOK_ONLY_DISABLED');
			expect(result.warnings.map((w) => w.code)).toContain('AIG_GUARDRAILS_ENABLED');
		});

		it('enforces MODAL_VERIFIED_ZERO_SPEND=true and budget <= 28 when Modal is enabled', () => {
			const unverified = runPreflightValidation({
				wranglerConfig: makeValidFreeConfig(),
				envVars: {
					MODAL_SANDBOX_GATEWAY_URL: 'https://ws--helios-sandbox-gateway.modal.run',
					MODAL_VERIFIED_ZERO_SPEND: 'false',
					MODAL_WORKSPACE_BUDGET_USD: '35',
				},
			});
			expect(unverified.ok).toBe(false);
			expect(unverified.errors.map((e) => e.code)).toContain('MODAL_ZERO_SPEND_UNVERIFIED');
			expect(unverified.errors.map((e) => e.code)).toContain('MODAL_BUDGET_EXCEEDS_SAFETY_CAP');

			const verified = runPreflightValidation({
				wranglerConfig: makeValidFreeConfig(),
				envVars: {
					MODAL_SANDBOX_GATEWAY_URL: 'https://ws--helios-sandbox-gateway.modal.run',
					MODAL_VERIFIED_ZERO_SPEND: 'true',
					MODAL_WORKSPACE_BUDGET_USD: '28',
				},
			});
			expect(verified.ok).toBe(true);
		});

		it('rejects Workers-incompatible runtime deps and warns on paid CF SDK deps', () => {
			const result = runPreflightValidation({
				wranglerConfig: makeValidFreeConfig(),
				packageJson: {
					dependencies: {
						modal: '^0.12.0',
						playwright: '^1.65.1',
						'@cloudflare/containers': '0.3.5',
					},
				},
			});

			expect(result.ok).toBe(false);
			expect(result.errors.filter((e) => e.code === 'DEP_WORKERS_INCOMPATIBLE')).toHaveLength(2);
			expect(result.warnings.map((w) => w.code)).toContain('DEP_PAID_CLOUDFLARE_SDK');
		});
	});
});

describe('FREE_ONLY Runtime Hardening Guards', () => {
	it('allows HTTPS *.workers.dev origins when CUSTOM_DOMAIN is unset', () => {
		const env = { CUSTOM_DOMAIN: '', ENVIRONMENT: 'prod' } as unknown as Env;
		expect(isOriginAllowed(env, 'https://helios-free.example-account.workers.dev')).toBe(true);
		expect(isOriginAllowed(env, 'http://helios-free.example-account.workers.dev')).toBe(false);
		expect(isOriginAllowed(env, 'https://evil.example.com')).toBe(false);
	});

	it('gracefully falls back when TEMPLATES_BUCKET R2 binding is omitted', async () => {
		const env = { CUSTOM_DOMAIN: '' } as unknown as Env;
		const downloaded = await downloadR2Image(env, 'screenshots/app1/shot.png');
		expect(downloaded).toBeNull();

		const uploaded = await uploadImageToR2(
			env,
			{
				id: 'img-1',
				filename: 'test.png',
				mimeType: 'image/png',
				base64Data: 'iVBORw0KGgo=',
			},
			ImageType.UPLOADS,
		);
		expect(uploaded.r2Key).toBe('');
		expect(uploaded.url).toBe('data:image/png;base64,iVBORw0KGgo=');
	});

	it('returns structured 501 response directing to Helios Tiered Previews when LOADER is absent in FREE_ONLY', async () => {
		const req = new Request('https://helios-free.acct.workers.dev/space/app-1/preview/main/', {
			headers: { Accept: 'application/json' },
		});
		const res = createFreeOnlyTieredPreviewResponse(req, 'app-1', 'main');
		expect(res.status).toBe(501);
		expect(res.headers.get('X-Helios-Preview-Mode')).toBe('tiered-free-only');
		const body = (await res.json()) as { code: string; tieredPreviews: unknown[] };
		expect(body.code).toBe('DYNAMIC_WORKERS_UNAVAILABLE_IN_FREE_ONLY');
		expect(body.tieredPreviews).toHaveLength(4);
	});
});
