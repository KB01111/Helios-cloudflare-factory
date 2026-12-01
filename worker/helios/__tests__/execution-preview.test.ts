import { describe, expect, it } from 'vitest';
import {
	DEFAULT_FREE_ONLY_COST_POLICY,
	type CostPolicyConfig,
	type WorkspaceSpec,
} from 'shared/helios';
import {
	ComputeBudgetExhaustedError,
	ComputeSdkCompatibleAdapter,
	E2BSandboxAdapter,
	ExecutionProviderBlockedError,
	ExecutionProviderMisuseError,
	ExecutionRouter,
	GitHubActionsCiAdapter,
	LocalWslRunnerAdapter,
	ModalSandboxAdapter,
	PreviewManager,
	PreviewPolicyError,
	STRICT_BROWSER_PREVIEW_IFRAME_SANDBOX,
	calculateBilledMinutes,
	sanitizePreviewHeaders,
	stripControlPlaneSecrets,
	validatePreviewOrigin,
} from '../execution';

function makeWorkspaceSpec(overrides: Partial<WorkspaceSpec> = {}): WorkspaceSpec {
	return {
		id: 'ws-1',
		projectId: 'proj-1',
		userId: 'user-1',
		projectType: 'node',
		providerId: 'modal',
		branchName: 'helios/task-1',
		workingDirectory: '/workspace',
		cpuLimit: 1,
		memoryLimitMiB: 1024,
		diskLimitMiB: 4096,
		timeoutSeconds: 600,
		envVarKeys: [],
		networkPolicy: 'package_registries_only',
		createdAt: '2026-12-01T12:00:00.000Z',
		...overrides,
	};
}

interface CapturedRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	body?: Record<string, unknown>;
}

function createMockModalFetch(captured: CapturedRequest[]): typeof fetch {
	return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === 'string' ? input : input.toString();
		const method = init?.method ?? 'GET';
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const body =
			typeof init?.body === 'string' && init.body
				? (JSON.parse(init.body) as Record<string, unknown>)
				: undefined;

		captured.push({ url, method, headers, body });

		if (url.endsWith('/health')) {
			return new Response(JSON.stringify({ ok: true, service: 'helios-modal-sandbox-gateway' }), {
				status: 200,
			});
		}
		if (url.endsWith('/v1/sandboxes') && method === 'POST') {
			return new Response(
				JSON.stringify({
					sandbox_id: 'sb_modal_123',
					status: 'running',
					workspace_dir: '/workspace',
					created_at: 1796126400,
					expires_at: 1796127000,
					idle_timeout_sec: 180,
					cpu: body?.cpu ?? 1,
					memory_mib: body?.memory_mib ?? 1024,
					tunnels: { '5173': 'https://sb-modal-123-5173.modal.host' },
				}),
				{ status: 200 },
			);
		}
		if (url.endsWith('/exec') && method === 'POST') {
			return new Response(
				JSON.stringify({
					sandbox_id: 'sb_modal_123',
					exit_code: 0,
					stdout: 'tests passed',
					stderr: '',
					stdout_truncated: false,
					stderr_truncated: false,
					timed_out: false,
					duration_ms: 420,
				}),
				{ status: 200 },
			);
		}
		if (url.endsWith('/files/read') && method === 'POST') {
			return new Response(
				JSON.stringify({
					path: '/workspace/index.ts',
					encoding: 'utf-8',
					size_bytes: 12,
					content: 'export {};\n',
				}),
				{ status: 200 },
			);
		}
		if (url.endsWith('/files/write') && method === 'POST') {
			return new Response(
				JSON.stringify({ path: '/workspace/index.ts', size_bytes: 12, written: true }),
				{ status: 200 },
			);
		}
		if (url.endsWith('/files/list') && method === 'POST') {
			return new Response(
				JSON.stringify({
					root: '/workspace',
					count: 1,
					entries: [{ path: '/workspace/index.ts', type: 'file', size_bytes: 12 }],
				}),
				{ status: 200 },
			);
		}
		if (url.endsWith('/tunnels') && method === 'GET') {
			return new Response(
				JSON.stringify({
					sandbox_id: 'sb_modal_123',
					tunnels: { '5173': 'https://sb-modal-123-5173.modal.host' },
				}),
				{ status: 200 },
			);
		}
		if (method === 'DELETE') {
			return new Response(JSON.stringify({ sandbox_id: 'sb_modal_123', terminated: true }), {
				status: 200,
			});
		}

		return new Response(JSON.stringify({ ok: true }), { status: 200 });
	};
}

describe('Helios Execution Plane', () => {
	describe('Control-plane secret stripping', () => {
		it('strips control-plane secrets while preserving safe env and scoped HELIOS_SANDBOX_TOKEN', () => {
			const { sanitized, strippedKeys } = stripControlPlaneSecrets({
				NODE_ENV: 'development',
				HELIOS_SANDBOX_TOKEN: 'scoped_ephemeral_jwt_123',
				GROQ_API_KEY: 'gsk_secret',
				OPENROUTER_API_KEY: 'or_secret',
				GITHUB_APP_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----',
				HELIOS_MODAL_GATEWAY_SECRET: 'super_secret_gateway_token_1234',
				CUSTOM_SERVICE_PASSWORD: 'pw',
			});

			expect(sanitized).toEqual({
				NODE_ENV: 'development',
				HELIOS_SANDBOX_TOKEN: 'scoped_ephemeral_jwt_123',
			});
			expect(strippedKeys).toContain('GROQ_API_KEY');
			expect(strippedKeys).toContain('OPENROUTER_API_KEY');
			expect(strippedKeys).toContain('GITHUB_APP_PRIVATE_KEY');
			expect(strippedKeys).toContain('HELIOS_MODAL_GATEWAY_SECRET');
			expect(strippedKeys).toContain('CUSTOM_SERVICE_PASSWORD');
		});
	});

	describe('ModalSandboxAdapter zero-spend gating, reservations & idle cleanup', () => {
		it('blocks Modal in FREE_ONLY when MODAL_VERIFIED_ZERO_SPEND is false', async () => {
			const adapter = new ModalSandboxAdapter({
				gatewayUrl: 'https://ws--helios-sandbox-gateway.modal.run',
				gatewaySecret: '0123456789abcdef0123456789abcdef',
				verifiedZeroSpend: false,
			});

			const eligibility = adapter.isEligible(DEFAULT_FREE_ONLY_COST_POLICY);
			expect(eligibility.eligible).toBe(false);
			expect(eligibility.reasonCode).toBe('MODAL_ZERO_SPEND_UNVERIFIED');

			await expect(
				adapter.createWorkspace({ spec: makeWorkspaceSpec() }),
			).rejects.toThrow(ExecutionProviderBlockedError);
		});

		it('blocks Modal when spend limit > $0 or monthly credit cap > $28 in FREE_ONLY', () => {
			const nonZeroSpend = new ModalSandboxAdapter({
				gatewayUrl: 'https://ws--helios-sandbox-gateway.modal.run',
				gatewaySecret: '0123456789abcdef0123456789abcdef',
				verifiedZeroSpend: true,
				workspaceSpendLimitUsd: 5,
			});
			expect(nonZeroSpend.isEligible(DEFAULT_FREE_ONLY_COST_POLICY).reasonCode).toBe(
				'MODAL_SPEND_LIMIT_NON_ZERO',
			);

			const overCap = new ModalSandboxAdapter({
				gatewayUrl: 'https://ws--helios-sandbox-gateway.modal.run',
				gatewaySecret: '0123456789abcdef0123456789abcdef',
				verifiedZeroSpend: true,
				monthlyCreditCapUsd: 30,
			});
			expect(overCap.isEligible(DEFAULT_FREE_ONLY_COST_POLICY).reasonCode).toBe(
				'MODAL_BUDGET_EXCEEDS_SAFETY_CAP',
			);
		});

		it('creates workspace, strips secrets, clamps timeouts, reserves credit, and terminates idle sandboxes', async () => {
			let currentMs = Date.parse('2026-12-01T12:00:00.000Z');
			const captured: CapturedRequest[] = [];
			const adapter = new ModalSandboxAdapter({
				gatewayUrl: 'https://ws--helios-sandbox-gateway.modal.run',
				gatewaySecret: '0123456789abcdef0123456789abcdef',
				verifiedZeroSpend: true,
				monthlyCreditCapUsd: 28,
				fetchImpl: createMockModalFetch(captured),
				now: () => new Date(currentMs),
			});

			const session = await adapter.createWorkspace({
				spec: makeWorkspaceSpec({ cpuLimit: 8, memoryLimitMiB: 16384, timeoutSeconds: 3600 }),
				previewPorts: [5173],
				idleTimeoutSeconds: 120,
				env: {
					APP_MODE: 'test',
					GROQ_API_KEY: 'must-be-stripped',
					HELIOS_SANDBOX_TOKEN: 'scoped-ok',
				},
			});

			expect(session.id).toBe('sb_modal_123');
			expect(session.previewUrl).toBe('https://sb-modal-123-5173.modal.host');

			// Verify Bearer auth, secret stripping, and hard CPU/RAM/timeout clamps
			const createReq = captured[0];
			expect(createReq.headers.Authorization).toBe(
				'Bearer 0123456789abcdef0123456789abcdef',
			);
			expect(createReq.body?.cpu).toBe(2);
			expect(createReq.body?.memory_mib).toBe(2048);
			expect(createReq.body?.timeout_sec).toBe(1800);
			expect(createReq.body?.env).toEqual({
				APP_MODE: 'test',
				HELIOS_SANDBOX_TOKEN: 'scoped-ok',
			});
			expect(adapter.getActiveReservedCreditUsd()).toBeGreaterThan(0);

			// Advance time past idle threshold (120s) and verify idle termination + settlement
			currentMs += 130_000;
			const terminated = await adapter.terminateIdleWorkspaces();
			expect(terminated).toEqual(['sb_modal_123']);
			expect(adapter.getActiveReservedCreditUsd()).toBe(0);
			expect(adapter.getSpentCreditUsd()).toBeGreaterThan(0);
		});

		it('throws ComputeBudgetExhaustedError when conservative $28 cap is exhausted', async () => {
			const adapter = new ModalSandboxAdapter({
				gatewayUrl: 'https://ws--helios-sandbox-gateway.modal.run',
				gatewaySecret: '0123456789abcdef0123456789abcdef',
				verifiedZeroSpend: true,
				monthlyCreditCapUsd: 28,
				initialSpentCreditUsd: 27.999,
				fetchImpl: createMockModalFetch([]),
			});

			await expect(
				adapter.createWorkspace({ spec: makeWorkspaceSpec({ timeoutSeconds: 1800 }) }),
			).rejects.toThrow(ComputeBudgetExhaustedError);
		});

		it('exposes a Workers-safe ComputeSDK-compatible adapter facade', async () => {
			const captured: CapturedRequest[] = [];
			const modal = new ModalSandboxAdapter({
				gatewayUrl: 'https://ws--helios-sandbox-gateway.modal.run',
				gatewaySecret: '0123456789abcdef0123456789abcdef',
				verifiedZeroSpend: true,
				fetchImpl: createMockModalFetch(captured),
			});
			const computeSdk = new ComputeSdkCompatibleAdapter(modal);
			const handle = await computeSdk.create({
				spec: makeWorkspaceSpec(),
				previewPorts: [5173],
			});

			const cmdRes = await handle.runCommand('bun test');
			expect(cmdRes.exitCode).toBe(0);
			expect(cmdRes.stdout).toBe('tests passed');
			expect(await handle.filesystem.readFile('/workspace/index.ts')).toBe('export {};\n');
			expect(await handle.getUrl(5173)).toBe('https://sb-modal-123-5173.modal.host');
			await handle.destroy();
		});
	});

	describe('E2B trial exclusion, LocalWslRunner, and GitHubActionsCiAdapter', () => {
		it('excludes E2B promotional_credit adapter by default in FREE_ONLY', async () => {
			const e2b = new E2BSandboxAdapter({ apiKey: 'e2b_test_key' });
			expect(e2b.capabilities.classification).toBe('promotional_credit');

			const freeEligibility = e2b.isEligible(DEFAULT_FREE_ONLY_COST_POLICY);
			expect(freeEligibility.eligible).toBe(false);
			expect(freeEligibility.reasonCode).toBe('BLOCKED_NON_PERMANENT_ALLOWANCE');

			await expect(
				e2b.createWorkspace({ spec: makeWorkspaceSpec({ providerId: 'e2b' }) }),
			).rejects.toThrow(ExecutionProviderBlockedError);

			// Explicitly opting into promotional credits unlocks eligibility
			const promoPolicy: CostPolicyConfig = {
				...DEFAULT_FREE_ONLY_COST_POLICY,
				allowPromotionalCredits: true,
			};
			expect(e2b.isEligible(promoPolicy).eligible).toBe(true);
		});

		it('keeps LocalWslRunnerAdapter disabled by default and restricts to loopback', () => {
			const disabled = new LocalWslRunnerAdapter();
			expect(disabled.isEligible().eligible).toBe(false);

			const nonLoopback = new LocalWslRunnerAdapter({
				enabled: true,
				runnerUrl: 'https://remote.example.com',
			});
			expect(nonLoopback.isEligible().reasonCode).toBe('LOCAL_WSL_NON_LOOPBACK');

			const local = new LocalWslRunnerAdapter({
				enabled: true,
				runnerUrl: 'http://127.0.0.1:4190',
			});
			expect(local.isEligible().eligible).toBe(true);
		});

		it('enforces 10x private macOS multiplier, blocks paid runners, and rejects interactive misuse on GitHubActionsCiAdapter', async () => {
			const calls: string[] = [];
			const ghCi = new GitHubActionsCiAdapter({
				token: 'ghp_test_token',
				initialUsedPrivateMinutes: 1900,
				fetchImpl: async (input) => {
					calls.push(typeof input === 'string' ? input : input.toString());
					return new Response(null, { status: 204 });
				},
			});

			// Interactive misuse must be explicitly rejected
			await expect(
				ghCi.exec({
					commandId: 'c1',
					sandboxSessionId: 's1',
					command: 'bash',
					timeoutSeconds: 30,
				}),
			).rejects.toThrow(ExecutionProviderMisuseError);
			await expect(ghCi.createWorkspace({ spec: makeWorkspaceSpec() })).rejects.toThrow(
				ExecutionProviderMisuseError,
			);

			// Verify 10x private macOS multiplier vs 0x public
			expect(calculateBilledMinutes('macos', 10, true)).toEqual({
				multiplier: 10,
				billedMinutes: 100,
			});
			expect(calculateBilledMinutes('macos', 10, false)).toEqual({
				multiplier: 0,
				billedMinutes: 0,
			});

			// Paid larger runners must be rejected in FREE_ONLY
			await expect(
				ghCi.dispatchWorkflow({
					owner: 'acme',
					repo: 'app',
					workflowId: 'ci.yml',
					ref: 'main',
					purpose: 'ci_build_test',
					runnerLabel: 'ubuntu-latest-8-cores',
					isPrivateRepo: false,
					estimatedWallMinutes: 5,
				}),
			).rejects.toThrow(ExecutionProviderBlockedError);

			// 12 wall-min macOS on private repo = 120 billed min, exceeding 100 remaining -> exhausted
			await expect(
				ghCi.dispatchIosXcodeGenWorkflow({
					owner: 'acme',
					repo: 'ios-app',
					ref: 'helios/task-9',
					generator: 'xcodegen',
					isPrivateRepo: true,
					estimatedWallMinutes: 12,
				}),
			).rejects.toThrow(ComputeBudgetExhaustedError);

			// 8 wall-min macOS on private repo = 80 billed min <= 100 remaining -> succeeds with 10x warning
			const dispatched = await ghCi.dispatchIosXcodeGenWorkflow({
				owner: 'acme',
				repo: 'ios-app',
				ref: 'helios/task-9',
				generator: 'xcodegen',
				isPrivateRepo: true,
				estimatedWallMinutes: 8,
			});
			expect(dispatched.dispatched).toBe(true);
			expect(dispatched.billedMinutesMultiplier).toBe(10);
			expect(dispatched.estimatedBilledMinutes).toBe(80);
			expect(dispatched.remainingPrivateMinutes).toBe(20);
			expect(dispatched.warnings[0]).toContain('10x');
			expect(calls).toHaveLength(1);
		});
	});

	describe('ExecutionRouter: platform honesty & WAITING_FOR_COMPUTE', () => {
		it('refuses to run Swift/iOS native builds on Linux sandboxes and routes to GitHub Actions macOS CI', () => {
			const modal = new ModalSandboxAdapter({
				gatewayUrl: 'https://ws--helios-sandbox-gateway.modal.run',
				gatewaySecret: '0123456789abcdef0123456789abcdef',
				verifiedZeroSpend: true,
			});
			const ghCi = new GitHubActionsCiAdapter({ token: 'ghp_test_token' });

			// Router with ONLY Modal (Linux) must refuse Swift/iOS native build
			const linuxOnlyRouter = new ExecutionRouter({ providers: [modal] });
			const refused = linuxOnlyRouter.route({
				projectId: 'p-ios',
				userId: 'u1',
				projectType: 'swift_ios',
				workloadKind: 'native_build',
			});
			expect(refused.outcome).toBe('blocked');
			expect(refused.reasonCode).toBe('NATIVE_PLATFORM_UNAVAILABLE');
			expect(refused.rejectedProviders[0]).toMatchObject({
				providerId: 'modal',
				reasonCode: 'UNSUPPORTED_NATIVE_PLATFORM',
			});

			// Router with Modal + GitHub Actions selects GitHub Actions for Swift/iOS
			const fullRouter = new ExecutionRouter({ providers: [modal, ghCi] });
			const routed = fullRouter.route({
				projectId: 'p-ios',
				userId: 'u1',
				projectType: 'swift_ios',
				workloadKind: 'native_build',
				isPrivateRepo: false,
			});
			expect(routed.outcome).toBe('selected');
			expect(routed.providerId).toBe('github_actions');
			expect(routed.taskState).toBe('RUNNING');
		});

		it('transitions cleanly to WAITING_FOR_COMPUTE when Modal credit cap is exhausted', () => {
			const exhaustedModal = new ModalSandboxAdapter({
				gatewayUrl: 'https://ws--helios-sandbox-gateway.modal.run',
				gatewaySecret: '0123456789abcdef0123456789abcdef',
				verifiedZeroSpend: true,
				monthlyCreditCapUsd: 28,
				initialSpentCreditUsd: 28,
			});
			const e2b = new E2BSandboxAdapter({ apiKey: 'e2b_trial_key' });

			const router = new ExecutionRouter({ providers: [exhaustedModal, e2b] });
			const decision = router.route({
				projectId: 'p-node',
				userId: 'u1',
				projectType: 'node',
				workloadKind: 'interactive_dev',
			});

			expect(decision.outcome).toBe('waiting_for_compute');
			expect(decision.taskState).toBe('WAITING_FOR_COMPUTE');
			expect(decision.reasonCode).toBe('COMPUTE_ALLOWANCE_EXHAUSTED');
			expect(decision.rejectedProviders.some((r) => r.providerId === 'e2b')).toBe(true);
		});
	});
});

describe('Helios 4-Tier Preview System', () => {
	const signingSecret = 'helios-preview-hmac-signing-secret-2026';
	const controlOrigin = 'https://helios-control.acct.workers.dev';

	it('Tier 1 generates strict CSP + allow-scripts iframe sandbox and REFUSES backend preview claims', async () => {
		const manager = new PreviewManager({
			signingSecret,
			controlPlaneOrigin: controlOrigin,
		});

		const tier1 = await manager.startPreview({
			projectId: 'proj-web',
			userId: 'user-1',
			projectType: 'react_vite',
			tier: 'tier1_browser',
			htmlBundle: '<!doctype html><html><body>Hello</body></html>',
		});

		expect(tier1.session.tier).toBe('tier1_browser');
		expect(tier1.session.status).toBe('live');
		expect(tier1.isolation?.iframeSandbox).toBe(STRICT_BROWSER_PREVIEW_IFRAME_SANDBOX);
		expect(tier1.isolation?.iframeSandbox).not.toContain('allow-same-origin');
		expect(tier1.isolation?.allowSameOrigin).toBe(false);
		expect(tier1.isolation?.allowsBackendExecution).toBe(false);
		expect(tier1.isolation?.contentSecurityPolicy).toContain("default-src 'none'");
		expect(tier1.isolation?.contentSecurityPolicy).toContain("connect-src 'none'");

		// Refuses backend project types AND frontend projects claiming requiresBackend=true
		await expect(
			manager.startPreview({
				projectId: 'proj-api',
				userId: 'user-1',
				projectType: 'node',
				tier: 'tier1_browser',
			}),
		).rejects.toThrow(PreviewPolicyError);

		await expect(
			manager.startPreview({
				projectId: 'proj-web',
				userId: 'user-1',
				projectType: 'react_vite',
				tier: 'tier1_browser',
				requiresBackend: true,
			}),
		).rejects.toMatchObject({ code: 'BACKEND_NOT_SUPPORTED_IN_BROWSER_PREVIEW' });
	});

	it('supports Tiers 2, 3, and approval-gated Tier 4 with separate origin isolation', async () => {
		const manager = new PreviewManager({
			signingSecret,
			controlPlaneOrigin: controlOrigin,
		});

		// Tier 2: Modal dev server preview
		const tier2 = await manager.startPreview({
			projectId: 'proj-node',
			userId: 'user-1',
			projectType: 'node',
			tier: 'tier2_modal_dev',
			sandboxSessionId: 'sb_modal_123',
			previewUrl: 'https://sb-modal-123-3000.modal.host',
			port: 3000,
		});
		expect(tier2.session.tier).toBe('tier2_modal_dev');
		expect(tier2.session.url).toBe('https://sb-modal-123-3000.modal.host');

		// Tier 3: CI static / GitHub Pages preview
		const tier3 = await manager.startPreview({
			projectId: 'proj-site',
			userId: 'user-1',
			projectType: 'static',
			tier: 'tier3_ci_static',
			previewUrl: 'https://acme.github.io/proj-site/',
		});
		expect(tier3.session.tier).toBe('tier3_ci_static');

		// Tier 4: Must block without approval, succeed with approval
		await expect(
			manager.startPreview({
				projectId: 'proj-worker',
				userId: 'user-1',
				projectType: 'cloudflare_worker',
				tier: 'tier4_free_worker',
				previewUrl: 'https://proj-worker-preview.acct.workers.dev',
			}),
		).rejects.toMatchObject({ code: 'TIER4_APPROVAL_REQUIRED' });

		const tier4 = await manager.startPreview({
			projectId: 'proj-worker',
			userId: 'user-1',
			projectType: 'cloudflare_worker',
			tier: 'tier4_free_worker',
			previewUrl: 'https://proj-worker-preview.acct.workers.dev',
			approvalId: 'appr-1',
			approvedBy: 'user-1',
		});
		expect(tier4.session.tier).toBe('tier4_free_worker');

		// Rejects preview URL sharing control-plane origin (anti cookie/token leakage)
		expect(
			validatePreviewOrigin('https://helios-control.acct.workers.dev/preview/1', controlOrigin)
				.valid,
		).toBe(false);
		await expect(
			manager.startPreview({
				projectId: 'proj-node',
				userId: 'user-1',
				projectType: 'node',
				tier: 'tier2_modal_dev',
				previewUrl: 'https://helios-control.acct.workers.dev/evil',
			}),
		).rejects.toMatchObject({ code: 'PREVIEW_ORIGIN_ISOLATION_VIOLATION' });
	});

	it('verifies HMAC-SHA256 tokens, enforces expiry/cancellation, and strips control-plane headers', async () => {
		let nowMs = Date.parse('2026-12-01T12:00:00.000Z');
		const manager = new PreviewManager({
			signingSecret,
			controlPlaneOrigin: controlOrigin,
			now: () => new Date(nowMs),
		});

		const rec = await manager.startPreview({
			projectId: 'proj-1',
			userId: 'user-1',
			projectType: 'static',
			tier: 'tier1_browser',
			ttlSeconds: 60,
		});

		// Valid token verifies cleanly
		const ok = await manager.verifyPreviewToken(rec.authToken, rec.session.id);
		expect(ok.valid).toBe(true);
		expect(ok.payload?.sid).toBe(rec.session.id);

		// Tampered signature is rejected
		const tampered = `${rec.authToken.slice(0, -4)}AAAA`;
		expect((await manager.verifyPreviewToken(tampered, rec.session.id)).valid).toBe(false);

		// Wrong session ID is rejected
		expect((await manager.verifyPreviewToken(rec.authToken, 'prev_other')).valid).toBe(false);

		// Control-plane headers are stripped
		const cleaned = sanitizePreviewHeaders({
			'Content-Type': 'text/html',
			Cookie: 'session=secret',
			Authorization: 'Bearer secret',
			'X-CSRF-Token': 'csrf123',
			'X-Helios-Control-Token': 'ctrl123',
		});
		expect(cleaned).toEqual({ 'Content-Type': 'text/html' });

		// Expiry + cleanup revokes session and invalidates token
		nowMs += 65_000;
		const cleanedIds = await manager.cleanupExpiredPreviews();
		expect(cleanedIds).toEqual([rec.session.id]);
		expect((await manager.verifyPreviewToken(rec.authToken)).valid).toBe(false);

		// Explicit cancellation immediately revokes live session
		const rec2 = await manager.startPreview({
			projectId: 'proj-1',
			userId: 'user-1',
			projectType: 'static',
			tier: 'tier1_browser',
			ttlSeconds: 300,
		});
		const cancelled = await manager.cancelPreview(rec2.session.id);
		expect(cancelled.status).toBe('stopped');
		expect((await manager.verifyPreviewToken(rec2.authToken)).valid).toBe(false);
	});
});
