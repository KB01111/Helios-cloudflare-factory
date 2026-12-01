import { describe, expect, it } from 'vitest';
import type { ApprovalRequest } from 'shared/helios';
import {
	CloudflarePagesProvider,
	CloudflareWorkersAssetsProvider,
	DeploymentManager,
	GitHubPagesProvider,
	ProjectCompatibilityAnalyzer,
} from '../deployments';

function makeApproval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
	return {
		id: 'appr-prod-1',
		projectId: 'proj-1',
		userId: 'user-1',
		actionType: 'deploy_production',
		title: 'Approve production deployment',
		description: 'Ship verified build to production',
		requestedBy: 'helios-release-agent',
		status: 'approved',
		riskLevel: 'high',
		payload: {},
		decidedBy: 'user-owner',
		decidedAt: '2026-12-01T12:00:00.000Z',
		createdAt: '2026-12-01T11:55:00.000Z',
		...overrides,
	};
}

describe('Helios Deployment Plane', () => {
	describe('ProjectCompatibilityAnalyzer', () => {
		const analyzer = new ProjectCompatibilityAnalyzer();

		it('approves static and React/Vite apps for all free static targets', () => {
			const staticRes = analyzer.analyze({ files: ['index.html', 'styles.css'] });
			expect(staticRes.projectType).toBe('static');
			expect(staticRes.report.compatible).toBe(true);
			expect(staticRes.report.freeOnlyEligible).toBe(true);
			expect(staticRes.report.recommendedTarget).toBe('cloudflare_workers_assets');
			expect(staticRes.report.supportedFreeTargets).toEqual([
				'cloudflare_workers_assets',
				'cloudflare_pages',
				'github_pages',
			]);

			const viteRes = analyzer.analyze({
				files: ['index.html', 'vite.config.ts', 'package.json'],
				fileContents: {
					'package.json': JSON.stringify({
						dependencies: { react: '^19.0.0' },
						devDependencies: { vite: '^8.0.0' },
					}),
				},
			});
			expect(viteRes.projectType).toBe('react_vite');
			expect(viteRes.report.compatible).toBe(true);
			expect(viteRes.report.requiredBuildCommand).toBe('bun run build');
			expect(viteRes.report.outputDirectory).toBe('dist');
		});

		it('approves free Cloudflare Workers and rejects paid bindings in FREE_ONLY', () => {
			const freeWorker = analyzer.analyze({
				files: ['wrangler.free.jsonc', 'src/index.ts'],
				fileContents: {
					'wrangler.free.jsonc': '{ "name": "ok-worker", "workers_dev": true }',
				},
			});
			expect(freeWorker.projectType).toBe('cloudflare_worker');
			expect(freeWorker.report.compatible).toBe(true);
			expect(freeWorker.report.recommendedTarget).toBe('cloudflare_workers_assets');

			const paidWorker = analyzer.analyze({
				files: ['wrangler.jsonc', 'src/index.ts'],
				fileContents: {
					'wrangler.jsonc':
						'{ "name": "paid-worker", "worker_loaders": [{ "binding": "LOADER" }], "containers": [] }',
				},
			});
			expect(paidWorker.projectType).toBe('cloudflare_worker');
			expect(paidWorker.report.compatible).toBe(false);
			expect(paidWorker.report.recommendedTarget).toBe('source_export_blocked');
			expect(paidWorker.report.blockingReasons[0]).toContain('worker_loaders');
		});

		it('blocks arbitrary Node servers, persistent processes, Python, and native Rust with source_export_blocked', () => {
			const nodeRes = analyzer.analyze({
				files: ['package.json', 'server.js'],
				fileContents: {
					'package.json': JSON.stringify({
						dependencies: { express: '^5.0.0' },
						scripts: { start: 'node server.js' },
					}),
				},
				requestedTarget: 'cloudflare_workers_assets',
			});
			expect(nodeRes.projectType).toBe('node');
			expect(nodeRes.report.compatible).toBe(false);
			expect(nodeRes.report.recommendedTarget).toBe('source_export_blocked');
			expect(nodeRes.report.blockingReasons.length).toBeGreaterThanOrEqual(1);

			const rustNative = analyzer.analyze({
				files: ['Cargo.toml', 'src/main.rs'],
				fileContents: {
					'Cargo.toml': '[package]\nname = "api"\n[dependencies]\naxum = "0.8"\n',
				},
			});
			expect(rustNative.projectType).toBe('rust');
			expect(rustNative.report.compatible).toBe(false);
			expect(rustNative.report.recommendedTarget).toBe('source_export_blocked');

			const bgWorker = analyzer.analyze({
				files: ['wrangler.free.jsonc', 'src/index.ts'],
				hasPersistentBackgroundProcess: true,
			});
			expect(bgWorker.report.compatible).toBe(false);
			expect(bgWorker.report.recommendedTarget).toBe('source_export_blocked');
		});

		it('handles Swift/iOS with XcodeGen/Tuist + GitHub macOS CI guidance and raw .pbxproj warning', () => {
			const iosRes = analyzer.analyze({
				files: ['MyApp.xcodeproj/project.pbxproj', 'Sources/App.swift'],
			});
			expect(iosRes.projectType).toBe('swift_ios');
			expect(iosRes.xcodeGenOrTuistRecommended).toBe(true);
			expect(iosRes.report.compatible).toBe(false);
			expect(iosRes.report.recommendedTarget).toBe('source_export_blocked');
			expect(iosRes.ciRecommendations.some((r) => r.includes('XcodeGen'))).toBe(true);
			expect(iosRes.ciRecommendations.some((r) => r.includes('10x'))).toBe(true);
			expect(iosRes.report.warnings.some((w) => w.includes('.pbxproj'))).toBe(true);
		});

		it('distinguishes Next.js static export from SSR Node servers', () => {
			const nextSsr = analyzer.analyze({
				files: ['package.json', 'next.config.mjs'],
				fileContents: {
					'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
					'next.config.mjs': 'export default {};',
				},
			});
			expect(nextSsr.projectType).toBe('nextjs');
			expect(nextSsr.report.recommendedTarget).toBe('source_export_blocked');

			const nextStatic = analyzer.analyze({
				files: ['package.json', 'next.config.mjs'],
				fileContents: {
					'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
					'next.config.mjs': "export default { output: 'export' };",
				},
			});
			expect(nextStatic.projectType).toBe('nextjs');
			expect(nextStatic.report.compatible).toBe(true);
			expect(nextStatic.report.recommendedTarget).toBe('cloudflare_workers_assets');
		});
	});

	describe('DeploymentManager: approval gating, history, rollback & health checks', () => {
		it('blocks production deployment without human approval and succeeds once approved', async () => {
			const mockFetch: typeof fetch = async (input) => {
				const url = typeof input === 'string' ? input : input.toString();
				if (url.includes('/workers/scripts/')) {
					return new Response(JSON.stringify({ success: true, result: { id: 'cf_dep_001' } }), {
						status: 200,
					});
				}
				if (url.includes('/workers/deployments/rollback')) {
					return new Response(JSON.stringify({ success: true }), { status: 200 });
				}
				return new Response('<html><body>Helios Live</body></html>', { status: 200 });
			};

			const cfProvider = new CloudflareWorkersAssetsProvider({
				accountId: 'acct-123',
				apiToken: 'cf-token',
				workersSubdomain: 'helios-user',
				fetchImpl: mockFetch,
			});
			const manager = new DeploymentManager({ providers: [cfProvider] });

			// 1. Production deploy without approval MUST be blocked and emit pending ApprovalRequest
			const blocked = await manager.deploy({
				projectId: 'proj-1',
				userId: 'user-1',
				projectName: 'My Landing',
				environment: 'production',
				files: ['index.html'],
				commitSha: 'sha_001',
			});
			expect(blocked.allowed).toBe(false);
			expect(blocked.requiresApproval).toBe(true);
			expect(blocked.reasonCode).toBe('BLOCKED_APPROVAL_REQUIRED');
			expect(blocked.pendingApprovalRequest?.actionType).toBe('deploy_production');
			expect(blocked.record.status).toBe('blocked');

			// 2. Production deploy with valid approval succeeds and runs health verification
			const deployed = await manager.deploy({
				projectId: 'proj-1',
				userId: 'user-1',
				projectName: 'My Landing',
				environment: 'production',
				files: ['index.html'],
				commitSha: 'sha_001',
				approval: makeApproval(),
			});
			expect(deployed.allowed).toBe(true);
			expect(deployed.reasonCode).toBe('DEPLOYED_LIVE');
			expect(deployed.record.status).toBe('live');
			expect(deployed.record.deploymentUrl).toBe('https://my-landing.helios-user.workers.dev');
			expect(deployed.health?.healthy).toBe(true);

			// 3. Deployment history tracked
			const history = await manager.listDeployments('proj-1');
			expect(history).toHaveLength(2);

			// 4. Production rollback enforces approval gate and marks deployment rolled_back
			await expect(manager.rollback(deployed.record.id)).rejects.toThrow(/approval/i);
			const rolled = await manager.rollback(deployed.record.id, {
				targetCommitSha: 'sha_000',
				approval: makeApproval(),
			});
			expect(rolled.rollback.success).toBe(true);
			expect(rolled.record.status).toBe('rolled_back');
		});

		it('returns source_export_blocked for Node servers without invoking paid hosting', async () => {
			const manager = new DeploymentManager();
			const result = await manager.deploy({
				projectId: 'proj-node',
				userId: 'user-1',
				projectName: 'Express API',
				environment: 'preview',
				files: ['package.json', 'index.js'],
				fileContents: {
					'package.json': JSON.stringify({
						dependencies: { express: '^5.0.0' },
						scripts: { start: 'node index.js' },
					}),
				},
				repoOwner: 'acme',
				repoName: 'express-api',
				branchName: 'helios/task-7',
			});

			expect(result.allowed).toBe(false);
			expect(result.reasonCode).toBe('BLOCKED_INCOMPATIBLE_SOURCE_EXPORT');
			expect(result.record.target).toBe('source_export_blocked');
			expect(result.record.status).toBe('blocked');
		});

		it('detects Cloudflare Error 1027 quota failure during runtime health verification and supports Pages/GitHub Pages', async () => {
			const pagesProvider = new CloudflarePagesProvider({
				accountId: 'acct-1',
				apiToken: 'tok-1',
				fetchImpl: async (input) => {
					const url = typeof input === 'string' ? input : input.toString();
					if (url.includes('/pages/projects/')) {
						return new Response(
							JSON.stringify({
								result: { id: 'pg_1', url: 'https://demo.pages.dev' },
							}),
							{ status: 200 },
						);
					}
					return new Response('Cloudflare Error 1027: Daily request limit exceeded', {
						status: 429,
					});
				},
			});

			const ghPagesProvider = new GitHubPagesProvider({
				token: 'ghp_tok',
				fetchImpl: async (input) => {
					const url = typeof input === 'string' ? input : input.toString();
					if (url.includes('/pages/deployments')) {
						return new Response(
							JSON.stringify({ id: 55, page_url: 'https://acme.github.io/demo/' }),
							{ status: 201 },
						);
					}
					return new Response('<html>OK</html>', { status: 200 });
				},
			});

			const manager = new DeploymentManager({ providers: [pagesProvider, ghPagesProvider] });

			// Cloudflare Pages preview fails health verification on Error 1027
			const pagesOutcome = await manager.deploy({
				projectId: 'proj-pages',
				userId: 'u1',
				projectName: 'demo',
				environment: 'preview',
				files: ['index.html'],
				requestedTarget: 'cloudflare_pages',
			});
			expect(pagesOutcome.allowed).toBe(false);
			expect(pagesOutcome.health?.healthy).toBe(false);
			expect(pagesOutcome.health?.detectedErrorCode).toBe('CF_1027');

			// GitHub Pages preview deploys and passes health verification
			const ghpOutcome = await manager.deploy({
				projectId: 'proj-ghp',
				userId: 'u1',
				projectName: 'demo',
				environment: 'preview',
				files: ['index.html'],
				requestedTarget: 'github_pages',
				repoOwner: 'acme',
				repoName: 'demo',
			});
			expect(ghpOutcome.allowed).toBe(true);
			expect(ghpOutcome.record.deploymentUrl).toBe('https://acme.github.io/demo/');
			expect(ghpOutcome.health?.healthy).toBe(true);
		});
	});
});
