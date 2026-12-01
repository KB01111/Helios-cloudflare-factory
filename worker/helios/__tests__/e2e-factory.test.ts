import { Hono } from 'hono';
import { sign as signGitHubWebhook } from '@octokit/webhooks-methods';
import { describe, expect, it } from 'vitest';
import wranglerFreeRaw from '../../../wrangler.free.jsonc?raw';
import {
	parseJsonc,
	runPreflightValidation,
	type WranglerConfig,
} from '../../../infrastructure/cloudflare/preflight';
import { getThinkModelConfig, getThinkModelId } from '../../agents/think/model-config';
import type { AppEnv } from '../../types/appenv';
import type { AuthUser } from '../../types/auth-types';
import { setupHeliosRoutes } from '../api/routes';
import {
	HeliosControlPlaneRuntime,
	InMemoryHeliosDataStore,
} from '../api/runtime';
import { PAID_ONLY_WORKERS_AI_MODELS } from '../cost-policy/catalog';
import { HeliosGitHubClient, type OctokitRequestClient } from '../github/client';
import {
	GitHubVersionControlAdapter,
	type SpaceFileTreeSource,
} from '../github/vcs-adapter';
import {
	GitHubWebhookProcessor,
	InMemoryWebhookDeliveryStore,
} from '../github/webhooks';
import { InMemoryPiStorage, PiSessionEngine } from '../harnesses/pi-durable';
import { DeterministicFakeAdapter } from '../intelligence/adapters';
import { InMemoryQuotaStore, QuotaLedger } from '../intelligence/quota-do';
import { BUILT_IN_AGENT_MAP } from '../org/roles';
import { assertIndependentReviewer } from '../org/teams';
import {
	FORBIDDEN_PAID_THINK_MODELS,
	createThinkInferenceDelegate,
	resolveFreeOnlyThinkModel,
} from '../think-bridge';

// ========================================
// DETERMINISTIC TEST HARNESS HELPERS
// ========================================

const USER_A: AuthUser = {
	id: 'user-alice-001',
	email: 'alice@helios.test',
	displayName: 'Alice Engineer',
};

const USER_B: AuthUser = {
	id: 'user-bob-002',
	email: 'bob@helios.test',
	displayName: 'Bob Intruder',
};

const WEBHOOK_SECRET = 'helios-test-webhook-secret-987654321';
const SANDBOX_SECRET = 'helios-test-sandbox-signing-secret-123456';

function createFakeEnv(overrides: Record<string, unknown> = {}): Env {
	return {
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
		GROQ_API_KEY: 'gsk_test_supersecret_groq_key_1234567890abcdef',
		OPENROUTER_API_KEY: 'sk-or-v1-test_supersecret_openrouter_1234567890',
		GITHUB_TOKEN: 'ghp_test_supersecret_github_token_1234567890',
		GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
		HELIOS_SANDBOX_TOKEN_SECRET: SANDBOX_SECRET,
		...overrides,
	} as unknown as Env;
}

class InMemorySpaceFs implements SpaceFileTreeSource {
	readonly files = new Map<string, string>();

	async readdir(path: string): Promise<string[]> {
		const norm = path === '/' ? '' : path.replace(/^\/+|\/+$/g, '');
		const entries = new Set<string>();
		for (const filePath of this.files.keys()) {
			const rel = norm ? (filePath.startsWith(`${norm}/`) ? filePath.slice(norm.length + 1) : null) : filePath;
			if (!rel) continue;
			const seg = rel.split('/')[0];
			if (seg) entries.add(seg);
		}
		return [...entries];
	}

	async stat(path: string): Promise<{ type: string }> {
		const norm = path.replace(/^\/+/, '');
		if (this.files.has(norm)) return { type: 'file' };
		return { type: 'directory' };
	}

	async readFile(path: string): Promise<string> {
		const norm = path.replace(/^\/+/, '');
		const content = this.files.get(norm);
		if (content === undefined) throw new Error(`ENOENT: ${path}`);
		return content;
	}

	async writeFile(path: string, content: string): Promise<void> {
		const norm = path.replace(/^\/+/, '');
		this.files.set(norm, content);
	}
}

function createFakeOctokit(): {
	client: OctokitRequestClient;
	branches: Map<string, string>;
	commits: Array<{ branch: string; message: string; files: string[] }>;
	prs: Array<{ number: number; head: string; base: string; title: string }>;
} {
	const branches = new Map<string, string>([['main', 'sha-main-0001']]);
	const commits: Array<{ branch: string; message: string; files: string[] }> = [];
	const prs: Array<{ number: number; head: string; base: string; title: string }> = [];
	let seq = 1;

	const client: OctokitRequestClient = {
		async request(route, params = {}) {
			if (route === 'GET /repos/{owner}/{repo}/git/ref/{ref}') {
				const ref = String(params.ref ?? '').replace(/^heads\//, '');
				const sha = branches.get(ref);
				if (!sha) {
					const err = new Error('Not Found') as Error & { status?: number };
					err.status = 404;
					throw err;
				}
				return { status: 200, data: { ref: `refs/heads/${ref}`, object: { sha } } };
			}
			if (route === 'POST /repos/{owner}/{repo}/git/refs') {
				const refName = String(params.ref ?? '').replace(/^refs\/heads\//, '');
				const sha = String(params.sha ?? 'sha-main-0001');
				branches.set(refName, sha);
				return { status: 201, data: { ref: `refs/heads/${refName}`, object: { sha } } };
			}
			if (route === 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}') {
				return {
					status: 200,
					data: { sha: String(params.commit_sha), tree: { sha: 'tree-base-0001' } },
				};
			}
			if (route === 'POST /repos/{owner}/{repo}/git/blobs') {
				return { status: 201, data: { sha: `blob-${seq++}` } };
			}
			if (route === 'POST /repos/{owner}/{repo}/git/trees') {
				return { status: 201, data: { sha: `tree-${seq++}` } };
			}
			if (route === 'POST /repos/{owner}/{repo}/git/commits') {
				const commitSha = `commit-${seq++}`;
				commits.push({
					branch: 'pending',
					message: String(params.message ?? ''),
					files: [],
				});
				return {
					status: 201,
					data: {
						sha: commitSha,
						message: String(params.message ?? ''),
						author: {
							name: 'Helios Bot',
							email: 'helios@example.com',
							date: new Date().toISOString(),
						},
						html_url: `https://github.com/acme/demo/commit/${commitSha}`,
					},
				};
			}
			if (route === 'PATCH /repos/{owner}/{repo}/git/refs/{ref}') {
				const refName = String(params.ref ?? '').replace(/^heads\//, '');
				const sha = String(params.sha ?? '');
				branches.set(refName, sha);
				if (commits.length > 0) {
					commits[commits.length - 1].branch = refName;
				}
				return { status: 200, data: { ref: `refs/heads/${refName}`, object: { sha } } };
			}
			if (route === 'POST /repos/{owner}/{repo}/pulls') {
				const num = prs.length + 1;
				const head = String(params.head ?? '');
				const base = String(params.base ?? 'main');
				const title = String(params.title ?? 'PR');
				prs.push({ number: num, head, base, title });
				const nowIso = new Date().toISOString();
				return {
					status: 201,
					data: {
						number: num,
						title,
						body: String(params.body ?? ''),
						state: 'open',
						draft: Boolean(params.draft),
						head: { ref: head, sha: branches.get(head) ?? 'sha-head' },
						base: { ref: base },
						html_url: `https://github.com/${String(params.owner)}/${String(params.repo)}/pull/${num}`,
						user: { login: 'helios-bot' },
						labels: [],
						created_at: nowIso,
						updated_at: nowIso,
					},
				};
			}
			throw new Error(`Unhandled fake Octokit route: ${route}`);
		},
	};

	return { client, branches, commits, prs };
}

function createTestHarness(opts?: {
	groqAdapter?: DeterministicFakeAdapter;
	openrouterAdapter?: DeterministicFakeAdapter;
	quotaLedger?: QuotaLedger;
	envOverrides?: Record<string, unknown>;
}) {
	const env = createFakeEnv(opts?.envOverrides);
	const store = new InMemoryHeliosDataStore();
	const groq =
		opts?.groqAdapter ??
		new DeterministicFakeAdapter('groq', {
			defaultBehavior: {
				content: 'Implemented feature cleanly with zero-cost Cloudflare Workers patterns.',
				finishReason: 'stop',
			},
		});
	const openrouter =
		opts?.openrouterAdapter ??
		new DeterministicFakeAdapter('openrouter', {
			defaultBehavior: {
				content: 'Fallback completion from OpenRouter :free model.',
				finishReason: 'stop',
			},
		});

	const fakeOctokit = createFakeOctokit();
	const githubClient = new HeliosGitHubClient({ octokit: fakeOctokit.client });
	const webhookProcessor = new GitHubWebhookProcessor({
		webhookSecret: WEBHOOK_SECRET,
		deliveryStore: new InMemoryWebhookDeliveryStore(),
	});
	const quotaLedger = opts?.quotaLedger ?? new QuotaLedger({ store: new InMemoryQuotaStore() });

	const runtime = new HeliosControlPlaneRuntime(env, {
		store,
		quotaLedger,
		adapters: {
			groq,
			openrouter,
		},
		githubClient,
		webhookProcessor,
	});

	const app = new Hono<AppEnv>();
	setupHeliosRoutes(app, {
		getRuntime: () => runtime,
		resolveUser: (c) => {
			const headerUser = c.req.header('x-test-user');
			if (headerUser === 'alice') return USER_A;
			if (headerUser === 'bob') return USER_B;
			return null;
		},
	});

	const requestAs = (
		user: 'alice' | 'bob' | null,
		path: string,
		init: RequestInit = {},
	): Promise<Response> => {
		const headers = new Headers(init.headers);
		if (user) {
			headers.set('x-test-user', user);
		}
		if (init.body && !headers.has('content-type')) {
			headers.set('content-type', 'application/json');
		}
		return Promise.resolve(
			app.fetch(
				new Request(`https://helios-free.workers.dev${path}`, {
					...init,
					headers,
				}),
				env,
			),
		);
	};

	return {
		app,
		env,
		runtime,
		store,
		groq,
		openrouter,
		githubClient,
		fakeOctokit,
		requestAs,
	};
}

// ========================================
// SECTION 24 END-TO-END ACCEPTANCE SUITE
// ========================================

describe('Helios E2E Software Factory Acceptance Suite (Zero-Cost)', () => {
	it('1. Full vertical slice: project -> task via free provider -> persist files -> build/test -> independent review -> isolated GitHub branch & PR -> deployment analysis & approval', async () => {
		const h = createTestHarness();

		// 1a. Authenticated user creates project
		const createProjRes = await h.requestAs('alice', '/api/helios/projects', {
			method: 'POST',
			body: JSON.stringify({
				name: 'Helios Todo Edge App',
				description: 'Zero-cost static + React Vite application',
				projectType: 'react_vite',
				defaultHarness: 'pi_durable',
				repoFullName: 'acme/helios-todo',
			}),
		});
		expect(createProjRes.status).toBe(201);
		const { project } = (await createProjRes.json()) as {
			project: { id: string; name: string; projectType: string };
		};
		expect(project.name).toBe('Helios Todo Edge App');

		// 1b. Submit requirement task & execute via eligible free provider (Groq)
		const createTaskRes = await h.requestAs('alice', `/api/helios/projects/${project.id}/tasks`, {
			method: 'POST',
			body: JSON.stringify({
				title: 'Implement Todo List UI and state store',
				description: 'Create clean React + TypeScript Todo component with unit tests.',
				sdlcStage: 'implementation',
				assignedRoleId: 'frontend_engineer',
				executeNow: true,
			}),
		});
		expect(createTaskRes.status).toBe(201);
		const taskPayload = (await createTaskRes.json()) as {
			task: { id: string; state: string; assignedAgentId: string; outputPayload?: { providerId: string } };
			execution: { status: string; providerId: string };
		};
		expect(taskPayload.execution.status).toBe('completed_step');
		expect(taskPayload.execution.providerId).toBe('groq');
		expect(taskPayload.task.state).toBe('VERIFYING');
		expect(h.groq.calls).toHaveLength(1);

		// 1c. Persist generated files & sync to isolated GitHub task branch (NEVER main!)
		const spaceFs = new InMemorySpaceFs();
		await spaceFs.writeFile('index.html', '<!doctype html><html><body><div id="root"></div></body></html>');
		await spaceFs.writeFile('package.json', JSON.stringify({ name: 'todo', dependencies: { react: '^19.0.0', vite: '^8.0.0' } }));
		await spaceFs.writeFile('vite.config.ts', 'export default {};');
		await spaceFs.writeFile('src/App.tsx', 'export function App() { return <h1>Helios Todo</h1>; }');

		const vcs = new GitHubVersionControlAdapter(h.githubClient);
		const syncRes = await vcs.syncWorkspaceToBranch(spaceFs, {
			owner: 'acme',
			repo: 'helios-todo',
			taskId: taskPayload.task.id,
			commitMessage: 'feat: implement Todo UI',
		});
		expect(syncRes.createdBranch).toBe(true);
		expect(syncRes.branchName.startsWith('helios/task-')).toBe(true);
		expect(syncRes.syncedPaths).toContain('src/App.tsx');

		// 1d. Record authentic build, typecheck, lint, test verification + independent code review
		const nowIso = new Date().toISOString();
		await h.store.recordBuild(USER_A.id, {
			id: 'bld-1',
			projectId: project.id,
			userId: USER_A.id,
			taskId: taskPayload.task.id,
			checkType: 'build',
			command: 'bun run build',
			status: 'passed',
			exitCode: 0,
			durationMs: 420,
			summary: 'Vite build succeeded',
			createdAt: nowIso,
		});
		await h.store.recordBuild(USER_A.id, {
			id: 'bld-2',
			projectId: project.id,
			userId: USER_A.id,
			taskId: taskPayload.task.id,
			checkType: 'typecheck',
			command: 'bun run typecheck',
			status: 'passed',
			exitCode: 0,
			durationMs: 310,
			summary: '0 TypeScript errors',
			createdAt: nowIso,
		});
		await h.store.recordBuild(USER_A.id, {
			id: 'bld-3',
			projectId: project.id,
			userId: USER_A.id,
			taskId: taskPayload.task.id,
			checkType: 'lint',
			command: 'bun run lint',
			status: 'passed',
			exitCode: 0,
			durationMs: 205,
			summary: '0 ESLint errors',
			createdAt: nowIso,
		});
		await h.store.recordTest(USER_A.id, {
			id: 'tst-1',
			projectId: project.id,
			userId: USER_A.id,
			taskId: taskPayload.task.id,
			framework: 'vitest',
			command: 'bunx vitest run',
			status: 'passed',
			totalCount: 5,
			passedCount: 5,
			failedCount: 0,
			skippedCount: 0,
			durationMs: 540,
			summary: '5/5 tests passed',
			createdAt: nowIso,
		});

		const reviewerAssignment = h.runtime.agentOrg.selectIndependentReviewer(
			taskPayload.task.assignedAgentId,
		);
		expect(reviewerAssignment.independenceVerified).toBe(true);
		expect(reviewerAssignment.reviewer.id).not.toBe(taskPayload.task.assignedAgentId);
		assertIndependentReviewer(
			taskPayload.task.assignedAgentId,
			reviewerAssignment.reviewer.id,
			reviewerAssignment.reviewer.roleId,
		);

		await h.store.recordFinding(USER_A.id, {
			id: 'rev-1',
			projectId: project.id,
			userId: USER_A.id,
			taskId: taskPayload.task.id,
			reviewerRole: 'code_reviewer',
			reviewerAgentId: reviewerAssignment.reviewer.id,
			implementerAgentId: taskPayload.task.assignedAgentId,
			category: 'code_quality',
			severity: 'info',
			title: 'Independent review approved',
			description: 'Strict typing and clean component architecture verified.',
			status: 'fixed',
			createdAt: nowIso,
		});
		await h.store.recordFinding(USER_A.id, {
			id: 'sec-1',
			projectId: project.id,
			userId: USER_A.id,
			taskId: taskPayload.task.id,
			reviewerRole: 'security_engineer',
			reviewerAgentId: 'builtin:security_engineer',
			category: 'security_audit',
			severity: 'info',
			title: 'Zero-cost & secret hygiene audit passed',
			description: 'No hardcoded secrets or unsafe sinks found.',
			status: 'fixed',
			createdAt: nowIso,
		});

		const qualityRes = await h.requestAs('alice', `/api/helios/quality/summary?projectId=${project.id}`);
		expect(qualityRes.status).toBe(200);
		const quality = (await qualityRes.json()) as {
			builds: unknown[];
			tests: unknown[];
			acceptanceCriteria: Array<{ evidence: { allRequiredPassed: boolean } }>;
		};
		expect(quality.builds).toHaveLength(3);
		expect(quality.tests).toHaveLength(1);
		expect(quality.acceptanceCriteria[0].evidence.allRequiredPassed).toBe(true);

		// 1e. Open PR from isolated task branch (and confirm protected 'main' is blocked!)
		const blockedPrRes = await h.requestAs('alice', '/api/helios/github/pr', {
			method: 'POST',
			body: JSON.stringify({
				projectId: project.id,
				owner: 'acme',
				repo: 'helios-todo',
				title: 'Direct main PR attempt',
				headBranch: 'main',
				baseBranch: 'main',
			}),
		});
		expect(blockedPrRes.status).toBe(403);

		const prRes = await h.requestAs('alice', '/api/helios/github/pr', {
			method: 'POST',
			body: JSON.stringify({
				projectId: project.id,
				owner: 'acme',
				repo: 'helios-todo',
				title: 'feat: implement Todo UI',
				body: 'Automated verified PR from Helios',
				headBranch: syncRes.branchName,
				baseBranch: 'main',
			}),
		});
		expect(prRes.status).toBe(201);
		const { pullRequest } = (await prRes.json()) as {
			pullRequest: { number: number; headBranch: string };
		};
		expect(pullRequest.number).toBe(1);
		expect(pullRequest.headBranch).toBe(syncRes.branchName);

		// 1f. Compatibility analysis & approval-gated production deployment
		const analyzeRes = await h.requestAs('alice', '/api/helios/deployments/analyze', {
			method: 'POST',
			body: JSON.stringify({
				files: ['index.html', 'package.json', 'vite.config.ts', 'src/App.tsx'],
				fileContents: {
					'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', vite: '^8.0.0' } }),
				},
			}),
		});
		expect(analyzeRes.status).toBe(200);
		const analysis = (await analyzeRes.json()) as {
			projectType: string;
			report: { compatible: boolean; freeOnlyEligible: boolean; recommendedTarget: string };
		};
		expect(analysis.projectType).toBe('react_vite');
		expect(analysis.report.compatible).toBe(true);
		expect(analysis.report.freeOnlyEligible).toBe(true);

		const deployReqRes = await h.requestAs('alice', '/api/helios/deployments', {
			method: 'POST',
			body: JSON.stringify({
				projectId: project.id,
				environment: 'production',
				files: ['index.html', 'package.json', 'vite.config.ts', 'src/App.tsx'],
				fileContents: {
					'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', vite: '^8.0.0' } }),
				},
				branchName: syncRes.branchName,
				commitSha: syncRes.commit?.sha,
			}),
		});
		expect(deployReqRes.status).toBe(202);
		const deployReqData = (await deployReqRes.json()) as {
			outcome: { requiresApproval: boolean; reasonCode: string };
			deployment: { id: string; status: string };
			pendingApproval: { id: string; status: string };
		};
		expect(deployReqData.outcome.requiresApproval).toBe(true);
		expect(deployReqData.outcome.reasonCode).toBe('BLOCKED_APPROVAL_REQUIRED');
		expect(deployReqData.pendingApproval.status).toBe('pending');

		const approveDeployRes = await h.requestAs(
			'alice',
			`/api/helios/deployments/${deployReqData.deployment.id}/approve`,
			{
				method: 'POST',
				body: JSON.stringify({
					approvalId: deployReqData.pendingApproval.id,
					comment: 'Verified evidence looks solid',
				}),
			},
		);
		expect(approveDeployRes.status).toBe(200);
		const approvedDeploy = (await approveDeployRes.json()) as {
			deployment: { status: string };
			approval: { status: string };
		};
		expect(approvedDeploy.deployment.status).toBe('live');
		expect(approvedDeploy.approval.status).toBe('approved');

		// 1g. Overview reflects authentic persisted counts (no fabricated data)
		const overviewRes = await h.requestAs('alice', '/api/helios/overview');
		expect(overviewRes.status).toBe(200);
		const overview = (await overviewRes.json()) as {
			freeOnly: boolean;
			counts: { projects: number; agents: number; teams: number; deployments: number };
		};
		expect(overview.freeOnly).toBe(true);
		expect(overview.counts.projects).toBe(1);
		expect(overview.counts.agents).toBe(12);
		expect(overview.counts.teams).toBe(4);
		expect(overview.counts.deployments).toBe(1);
	});

	it('2. Recovery after interrupted Pi Durable agent session without duplicating completed steps', async () => {
		const storage = new InMemoryPiStorage();
		let inferenceCalls = 0;

		const createEngine = () =>
			new PiSessionEngine({
				storage,
				inference: {
					async infer(req) {
						inferenceCalls += 1;
						// Step 1 performs a tool call so the session remains in-progress when interrupted;
						// Step 2 completes cleanly after recovery.
						if (inferenceCalls === 1) {
							return {
								id: `inf-${inferenceCalls}`,
								requestId: req.requestId,
								providerId: 'groq',
								modelId: 'openai/gpt-oss-120b',
								content: 'Inspecting existing schema before writing tables',
								finishReason: 'tool_calls',
								toolCalls: [
									{
										id: 'tc_schema_read_1',
										type: 'function',
										function: {
											name: 'read_file',
											arguments: JSON.stringify({ path: 'worker/database/helios-schema.ts' }),
										},
									},
								],
								usage: {
									promptTokens: 40,
									completionTokens: 20,
									totalTokens: 60,
									source: 'live_provider_reported',
								},
								latencyMs: 15,
								fallbackCount: 0,
								createdAt: new Date().toISOString(),
							};
						}
						return {
							id: `inf-${inferenceCalls}`,
							requestId: req.requestId,
							providerId: 'groq',
							modelId: 'openai/gpt-oss-120b',
							content: `Completed durable step #${inferenceCalls}`,
							finishReason: 'stop',
							usage: {
								promptTokens: 40,
								completionTokens: 20,
								totalTokens: 60,
								source: 'live_provider_reported',
							},
							latencyMs: 15,
							fallbackCount: 0,
							createdAt: new Date().toISOString(),
						};
					},
				},
				toolExecutor: {
					async executeTool(invocation) {
						return {
							toolCallId: invocation.toolCallId,
							toolName: invocation.toolName,
							success: true,
							output: 'Read helios-schema.ts successfully',
						};
					},
				},
			});

		// Isolate #1 starts session and executes step 1
		const engineBeforeCrash = createEngine();
		const session = await engineBeforeCrash.startSession({
			sessionId: 'pi-crash-recovery-01',
			userId: USER_A.id,
			projectId: 'proj-durable',
			agent: BUILT_IN_AGENT_MAP.backend_engineer,
			initialPrompt: 'Design D1 schema',
		});

		const step1 = await engineBeforeCrash.runStep({
			sessionId: session.id,
			operationId: 'op-step-1',
			userPrompt: 'Draft schema tables',
		});
		expect(step1.stepNumber).toBe(1);
		expect(step1.idempotentReplay).toBe(false);
		expect(inferenceCalls).toBe(1);

		// Simulate abrupt Durable Object isolate eviction / restart by creating fresh engine over same SQLite storage
		const engineAfterRestart = createEngine();
		const recovery = await engineAfterRestart.recoverSession(session.id);
		expect(recovery.recovered).toBe(true);
		expect(recovery.restartCount).toBe(1);
		expect(recovery.restoredCheckpointId).toBeDefined();
		expect(recovery.session.currentStep).toBe(1);

		// Replaying op-step-1 MUST return cached result without re-calling inference!
		const replayedStep1 = await engineAfterRestart.runStep({
			sessionId: session.id,
			operationId: 'op-step-1',
			userPrompt: 'Draft schema tables',
		});
		expect(replayedStep1.idempotentReplay).toBe(true);
		expect(inferenceCalls).toBe(1);

		// Continuing to step 2 succeeds seamlessly
		const step2 = await engineAfterRestart.runStep({
			sessionId: session.id,
			operationId: 'op-step-2',
			userPrompt: 'Write indexes',
		});
		expect(step2.stepNumber).toBe(2);
		expect(step2.idempotentReplay).toBe(false);
		expect(inferenceCalls).toBe(2);
	});

	it('3. Automatic fallback on HTTP 429 rate limit AND strict non-replay guard for side-effectful tools', async () => {
		const groq = new DeterministicFakeAdapter('groq', {
			script: [
				{
					error: {
						code: 'rate_limited',
						httpStatus: 429,
						retryAfterMs: 120_000,
						message: 'Groq 429 RPM rate limit hit',
					},
				},
				{
					error: {
						code: 'provider_error',
						httpStatus: 502,
						message: 'Upstream dropped connection mid side-effectful tool dispatch',
					},
				},
			],
		});
		const openrouter = new DeterministicFakeAdapter('openrouter', {
			defaultBehavior: {
				content: 'Recovered cleanly via OpenRouter :free fallback',
				finishReason: 'stop',
			},
		});

		const h = createTestHarness({ groqAdapter: groq, openrouterAdapter: openrouter });

		// Mint short-lived sandbox token to exercise /api/v1/openai/chat/completions
		const minted = await h.runtime.sandboxTokenService.mint({
			userId: USER_A.id,
			projectId: 'proj-fallback',
			scopes: ['workspace:read', 'command:exec'],
			ttlSeconds: 300,
		});

		// 3a. Replay-safe request hits 429 on Groq -> seamlessly falls back to OpenRouter :free!
		const fallbackRes = await h.app.fetch(
			new Request('https://helios-free.workers.dev/api/v1/openai/chat/completions', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${minted.token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					model: 'helios/auto-free',
					messages: [{ role: 'user', content: 'Generate helper function' }],
				}),
			}),
			h.env,
		);
		expect(fallbackRes.status).toBe(200);
		expect(fallbackRes.headers.get('X-Helios-Provider')).toBe('openrouter');
		expect(Number(fallbackRes.headers.get('X-Helios-Fallbacks'))).toBeGreaterThanOrEqual(1);
		expect(openrouter.calls).toHaveLength(1);

		// Verify fallback history is surfaced truthfully by /api/helios/intelligence/status
		const intelRes = await h.requestAs('alice', '/api/helios/intelligence/status');
		expect(intelRes.status).toBe(200);
		const intel = (await intelRes.json()) as {
			fallbackHistory: Array<{ fromProvider: string; reason: string }>;
		};
		expect(intel.fallbackHistory.length).toBeGreaterThanOrEqual(1);
		expect(intel.fallbackHistory[0].fromProvider).toBe('groq');

		// 3b. Non-replayable side-effectful request fails on Groq -> MUST NOT replay on OpenRouter!
		const groq2 = new DeterministicFakeAdapter('groq', {
			script: [
				{
					error: {
						code: 'provider_error',
						httpStatus: 502,
						message: 'Connection reset after side-effectful tool dispatch',
					},
				},
			],
		});
		const openrouter2 = new DeterministicFakeAdapter('openrouter');
		const h2 = createTestHarness({ groqAdapter: groq2, openrouterAdapter: openrouter2 });
		const minted2 = await h2.runtime.sandboxTokenService.mint({
			userId: USER_A.id,
			projectId: 'proj-side-effect',
			scopes: ['command:exec'],
		});

		const sideEffectRes = await h2.app.fetch(
			new Request('https://helios-free.workers.dev/api/v1/openai/chat/completions', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${minted2.token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					model: 'helios/auto-free',
					messages: [{ role: 'user', content: 'Trigger database migration' }],
					helios_non_replayable_side_effects: true,
					tools: [
						{
							type: 'function',
							function: { name: 'run_migration', parameters: { type: 'object' } },
							replay_safe: false,
						},
					],
				}),
			}),
			h2.env,
		);
		expect(sideEffectRes.status).toBe(409);
		const errBody = (await sideEffectRes.json()) as { error: { code: string } };
		expect(errBody.error.code).toBe('NON_REPLAYABLE_SIDE_EFFECT');
		expect(openrouter2.calls).toHaveLength(0);
	});

	it('4. Suspension into WAITING_FOR_QUOTA when all eligible quotas are exhausted & safe resumption', async () => {
		const quotaLedger = new QuotaLedger({ store: new InMemoryQuotaStore() });
		// Set tight 1-request/day caps on both groq & openrouter so quota exhausts deterministically
		quotaLedger.setPolicy({
			providerId: 'groq',
			rpm: 1,
			rpd: 1,
			tpm: 8000,
			tpd: 200000,
			softThresholdRatio: 0.85,
			hardThresholdRatio: 1.0,
			resetWindow: 'daily_utc',
			cooldownSecondsOn429: 60,
			cooldownSecondsOn5xx: 30,
			maxRetries: 0,
		});
		quotaLedger.setPolicy({
			providerId: 'openrouter',
			rpm: 1,
			rpd: 1,
			softThresholdRatio: 0.85,
			hardThresholdRatio: 1.0,
			resetWindow: 'daily_utc',
			cooldownSecondsOn429: 60,
			cooldownSecondsOn5xx: 30,
			maxRetries: 0,
		});

		const h = createTestHarness({ quotaLedger });
		const projRes = await h.requestAs('alice', '/api/helios/projects', {
			method: 'POST',
			body: JSON.stringify({ name: 'Quota Suspension App', projectType: 'cloudflare_worker' }),
		});
		const { project } = (await projRes.json()) as { project: { id: string } };

		// Consume the 1 groq request + 1 openrouter request
		const t1 = await h.requestAs('alice', `/api/helios/projects/${project.id}/tasks`, {
			method: 'POST',
			body: JSON.stringify({ title: 'Task 1 (consumes groq)', executeNow: true }),
		});
		expect(t1.status).toBe(201);

		const t2 = await h.requestAs('alice', `/api/helios/projects/${project.id}/tasks`, {
			method: 'POST',
			body: JSON.stringify({ title: 'Task 2 (consumes openrouter)', executeNow: true }),
		});
		expect(t2.status).toBe(201);

		// 3rd task exhausts all eligible free providers -> MUST cleanly suspend into WAITING_FOR_QUOTA!
		const t3 = await h.requestAs('alice', `/api/helios/projects/${project.id}/tasks`, {
			method: 'POST',
			body: JSON.stringify({ title: 'Task 3 (suspends cleanly)', executeNow: true }),
		});
		expect(t3.status).toBe(202);
		const t3Body = (await t3.json()) as {
			task: { id: string; state: string; resumeAfter?: string; waitingReason?: string };
			execution: { status: string; resumeAt: string };
		};
		expect(t3Body.task.state).toBe('WAITING_FOR_QUOTA');
		expect(t3Body.execution.status).toBe('WAITING_FOR_QUOTA');
		expect(t3Body.task.resumeAfter).toBeTruthy();

		// OpenAI gateway also surfaces HTTP 429 WAITING_FOR_QUOTA with Retry-After header
		const minted = await h.runtime.sandboxTokenService.mint({
			userId: USER_A.id,
			projectId: project.id,
			scopes: ['workspace:read'],
		});
		const oai429 = await h.app.fetch(
			new Request('https://helios-free.workers.dev/api/v1/openai/chat/completions', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${minted.token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					model: 'helios/auto-free',
					messages: [{ role: 'user', content: 'Another prompt while exhausted' }],
				}),
			}),
			h.env,
		);
		expect(oai429.status).toBe(429);
		expect(oai429.headers.get('X-Helios-Status')).toBe('WAITING_FOR_QUOTA');
		expect(Number(oai429.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);

		// Safe resumption back to READY once operator/window resumes
		const resumeRes = await h.requestAs('alice', `/api/helios/tasks/${t3Body.task.id}/resume`, {
			method: 'POST',
			body: JSON.stringify({ reason: 'Quota window replenished' }),
		});
		expect(resumeRes.status).toBe(200);
		const resumed = (await resumeRes.json()) as { task: { state: string } };
		expect(resumed.task.state).toBe('READY');
	});

	it('5. Hard rejection of paid-model selection, ThinkAgent FREE_ONLY bridge, immutable FREE_ONLY settings, and paid infrastructure bindings', async () => {
		const h = createTestHarness();

		// 5a. ThinkAgent FREE_ONLY bridge never returns paid models
		const freeModelId = resolveFreeOnlyThinkModel(h.env);
		expect(FORBIDDEN_PAID_THINK_MODELS.has(freeModelId)).toBe(false);
		expect(getThinkModelId(h.env)).toBe(freeModelId);
		expect(getThinkModelConfig(h.env).creditCost).toBe(0);

		const delegate = createThinkInferenceDelegate(h.env, USER_A.id, {
			router: h.runtime.intelligenceRouter,
		});
		const thinkResp = await delegate.infer({
			requestId: 'think-req-1',
			model: 'google-ai-studio/gemini-3.6-flash', // Paid upstream model gets sanitized/routed free!
			messages: [{ role: 'user', content: 'Build a counter' }],
			stream: false,
			nonReplayableSideEffects: false,
		});
		expect(thinkResp.providerId).toBe('groq');
		expect(FORBIDDEN_PAID_THINK_MODELS.has(thinkResp.modelId)).toBe(false);

		// 5b. OpenAI gateway strictly rejects all 9 paid Workers AI frontier models & non-:free OpenRouter models
		const minted = await h.runtime.sandboxTokenService.mint({
			userId: USER_A.id,
			projectId: 'proj-paid-reject',
			scopes: ['workspace:read'],
		});

		for (const paidWorkersModel of PAID_ONLY_WORKERS_AI_MODELS) {
			const res = await h.app.fetch(
				new Request('https://helios-free.workers.dev/api/v1/openai/chat/completions', {
					method: 'POST',
					headers: {
						Authorization: `Bearer ${minted.token}`,
						'Content-Type': 'application/json',
					},
					body: JSON.stringify({
						model: `workers_ai:${paidWorkersModel}`,
						messages: [{ role: 'user', content: 'Try paid Workers AI frontier model' }],
					}),
				}),
				h.env,
			);
			expect(res.status).toBe(403);
			const body = (await res.json()) as { error: { code: string } };
			expect(body.error.code).toBe('BLOCKED_PAID_MODEL');
		}

		const paidOpenRouterRes = await h.app.fetch(
			new Request('https://helios-free.workers.dev/api/v1/openai/chat/completions', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${minted.token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					model: 'openrouter:anthropic/claude-sonnet-4',
					messages: [{ role: 'user', content: 'Try paid OpenRouter model' }],
				}),
			}),
			h.env,
		);
		expect(paidOpenRouterRes.status).toBe(403);
		const paidOrBody = (await paidOpenRouterRes.json()) as { error: { code: string } };
		expect(paidOrBody.error.code).toBe('BLOCKED_PAID_MODEL');

		// 5c. Attempting to disable FREE_ONLY via settings API is hard-blocked (403)
		const tamperSettingsRes = await h.requestAs('alice', '/api/helios/settings', {
			method: 'PUT',
			body: JSON.stringify({
				costPolicy: {
					FREE_ONLY: false,
					ALLOW_PAID_MODELS: true,
				},
			}),
		});
		expect(tamperSettingsRes.status).toBe(403);

		// 5d. Preflight validates wrangler.free.jsonc cleanly & rejects paid bindings
		const freeConfig = parseJsonc<WranglerConfig>(wranglerFreeRaw);
		const freePreflight = runPreflightValidation({
			wranglerConfig: freeConfig,
			configPath: 'wrangler.free.jsonc',
			strictNoCardR2: true,
		});
		expect(freePreflight.ok).toBe(true);

		const paidBindingPreflight = runPreflightValidation({
			wranglerConfig: {
				...freeConfig,
				worker_loaders: [{ binding: 'LOADER' }],
				containers: [{ class_name: 'UserAppSandboxService' }],
				artifacts: [{ binding: 'ARTIFACTS', namespace: 'ns' }],
				dispatch_namespaces: [{ binding: 'DISPATCHER', namespace: 'ns' }],
			},
		});
		expect(paidBindingPreflight.ok).toBe(false);
		expect(paidBindingPreflight.errors.map((e) => e.code)).toContain('BINDING_PAID_WORKER_LOADERS');
		expect(paidBindingPreflight.errors.map((e) => e.code)).toContain('BINDING_PAID_CONTAINERS');
	});

	it('6. Strict tenant isolation: User B is blocked from User A projects, tasks, and approvals', async () => {
		const h = createTestHarness();

		// Unauthenticated request rejected with 401
		const unauthRes = await h.requestAs(null, '/api/helios/projects');
		expect(unauthRes.status).toBe(401);

		// User A creates a project and a task requiring approval
		const projRes = await h.requestAs('alice', '/api/helios/projects', {
			method: 'POST',
			body: JSON.stringify({ name: 'Alice Private Vault', projectType: 'cloudflare_worker' }),
		});
		const { project } = (await projRes.json()) as { project: { id: string } };

		const taskRes = await h.requestAs('alice', `/api/helios/projects/${project.id}/tasks`, {
			method: 'POST',
			body: JSON.stringify({
				title: 'Deploy confidential worker',
				requireApproval: true,
			}),
		});
		const { task, approval } = (await taskRes.json()) as {
			task: { id: string };
			approval: { id: string };
		};

		// User B lists projects -> sees ZERO of Alice's projects
		const bobListRes = await h.requestAs('bob', '/api/helios/projects');
		expect(bobListRes.status).toBe(200);
		const bobList = (await bobListRes.json()) as { projects: unknown[] };
		expect(bobList.projects).toHaveLength(0);

		// User B blocked (403) from reading or deleting Alice's project
		const bobGetProj = await h.requestAs('bob', `/api/helios/projects/${project.id}`);
		expect(bobGetProj.status).toBe(403);
		const bobDelProj = await h.requestAs('bob', `/api/helios/projects/${project.id}`, {
			method: 'DELETE',
		});
		expect(bobDelProj.status).toBe(403);

		// User B blocked (403) from reading or approving Alice's task
		const bobGetTask = await h.requestAs('bob', `/api/helios/tasks/${task.id}`);
		expect(bobGetTask.status).toBe(403);
		const bobApprove = await h.requestAs('bob', `/api/helios/tasks/${task.id}/approve`, {
			method: 'POST',
			body: JSON.stringify({ approvalId: approval.id }),
		});
		expect(bobApprove.status).toBe(403);

		// Alice can still approve her own task cleanly
		const aliceApprove = await h.requestAs('alice', `/api/helios/tasks/${task.id}/approve`, {
			method: 'POST',
			body: JSON.stringify({ approvalId: approval.id }),
		});
		expect(aliceApprove.status).toBe(200);
	});

	it('7. Global kill switch immediately halts inference, task execution, and deployments until released', async () => {
		const h = createTestHarness();
		const projRes = await h.requestAs('alice', '/api/helios/projects', {
			method: 'POST',
			body: JSON.stringify({ name: 'Kill Switch Target', projectType: 'static' }),
		});
		const { project } = (await projRes.json()) as { project: { id: string } };

		// Engage global kill switch
		const engageRes = await h.requestAs('alice', '/api/helios/free-tier/kill-switch', {
			method: 'POST',
			body: JSON.stringify({
				scope: 'global',
				active: true,
				reason: 'Emergency budget incident drill',
			}),
		});
		expect(engageRes.status).toBe(200);
		const { killSwitch } = (await engageRes.json()) as {
			killSwitch: { globalHalted: boolean };
		};
		expect(killSwitch.globalHalted).toBe(true);

		// OpenAI inference immediately blocked (403 BLOCKED_GLOBAL_KILL_SWITCH) with 0 adapter calls
		const minted = await h.runtime.sandboxTokenService.mint({
			userId: USER_A.id,
			projectId: project.id,
			scopes: ['workspace:read'],
		});
		const blockedInf = await h.app.fetch(
			new Request('https://helios-free.workers.dev/api/v1/openai/chat/completions', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${minted.token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					model: 'helios/auto-free',
					messages: [{ role: 'user', content: 'Should never reach provider' }],
				}),
			}),
			h.env,
		);
		expect(blockedInf.status).toBe(403);
		const blockedInfBody = (await blockedInf.json()) as { error: { code: string } };
		expect(blockedInfBody.error.code).toBe('BLOCKED_GLOBAL_KILL_SWITCH');
		expect(h.groq.calls).toHaveLength(0);

		// Task creation/execution immediately blocked (403)
		const blockedTask = await h.requestAs('alice', `/api/helios/projects/${project.id}/tasks`, {
			method: 'POST',
			body: JSON.stringify({ title: 'Blocked during kill switch', executeNow: true }),
		});
		expect(blockedTask.status).toBe(403);

		// Deployment immediately blocked (403)
		const blockedDeploy = await h.requestAs('alice', '/api/helios/deployments', {
			method: 'POST',
			body: JSON.stringify({
				projectId: project.id,
				environment: 'preview',
				files: ['index.html'],
			}),
		});
		expect(blockedDeploy.status).toBe(403);

		// Release global kill switch -> operations resume cleanly
		const releaseRes = await h.requestAs('alice', '/api/helios/free-tier/kill-switch', {
			method: 'POST',
			body: JSON.stringify({ scope: 'global', active: false }),
		});
		expect(releaseRes.status).toBe(200);

		const resumedInf = await h.app.fetch(
			new Request('https://helios-free.workers.dev/api/v1/openai/chat/completions', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${minted.token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					model: 'helios/auto-free',
					messages: [{ role: 'user', content: 'Resumed after kill switch release' }],
				}),
			}),
			h.env,
		);
		expect(resumedInf.status).toBe(200);
		expect(h.groq.calls).toHaveLength(1);
	});

	it('8. Secret redaction in settings/logs/responses, sandbox token auth, and GitHub webhook HMAC-SHA256 verification + replay dedupe', async () => {
		const leakyGroq = new DeterministicFakeAdapter('groq', {
			defaultBehavior: {
				content:
					'Debug output accidentally echoed gsk_leaked_key_1234567890abcdef123456 and ghp_leakedgithubtoken1234567890abcdef',
				finishReason: 'stop',
			},
		});
		const h = createTestHarness({ groqAdapter: leakyGroq });

		// 8a. Settings endpoint exposes ONLY boolean credential presence, NEVER raw secret strings
		const settingsRes = await h.requestAs('alice', '/api/helios/settings');
		expect(settingsRes.status).toBe(200);
		const settingsText = await settingsRes.text();
		expect(settingsText).not.toContain('gsk_test_supersecret');
		expect(settingsText).not.toContain('sk-or-v1-test_supersecret');
		expect(settingsText).not.toContain('ghp_test_supersecret');
		const settings = JSON.parse(settingsText) as {
			credentials: { groq: boolean; openrouter: boolean; githubToken: boolean };
		};
		expect(settings.credentials.groq).toBe(true);
		expect(settings.credentials.openrouter).toBe(true);
		expect(settings.credentials.githubToken).toBe(true);

		// 8b. Task output & audit records redact secrets automatically
		const projRes = await h.requestAs('alice', '/api/helios/projects', {
			method: 'POST',
			body: JSON.stringify({ name: 'Redaction Check', projectType: 'node' }),
		});
		const { project } = (await projRes.json()) as { project: { id: string } };

		const taskRes = await h.requestAs('alice', `/api/helios/projects/${project.id}/tasks`, {
			method: 'POST',
			body: JSON.stringify({ title: 'Run leaky step', executeNow: true }),
		});
		expect(taskRes.status).toBe(201);
		const taskText = await taskRes.text();
		expect(taskText).not.toContain('gsk_leaked_key_1234567890abcdef123456');
		expect(taskText).not.toContain('ghp_leakedgithubtoken1234567890abcdef');
		expect(taskText).toContain('[REDACTED:GROQ_API_KEY]');
		expect(taskText).toContain('[REDACTED:GITHUB_TOKEN]');

		// 8c. OpenAI gateway rejects unauthenticated & revoked sandbox tokens
		const unauthOai = await h.app.fetch(
			new Request('https://helios-free.workers.dev/api/v1/openai/models'),
			h.env,
		);
		expect(unauthOai.status).toBe(401);

		const minted = await h.runtime.sandboxTokenService.mint({
			userId: USER_A.id,
			projectId: project.id,
			scopes: ['workspace:read'],
		});
		const validModelsRes = await h.app.fetch(
			new Request('https://helios-free.workers.dev/api/v1/openai/models', {
				headers: { Authorization: `Bearer ${minted.token}` },
			}),
			h.env,
		);
		expect(validModelsRes.status).toBe(200);

		h.runtime.sandboxTokenService.revoke(minted.payload.jti);
		const revokedModelsRes = await h.app.fetch(
			new Request('https://helios-free.workers.dev/api/v1/openai/models', {
				headers: { Authorization: `Bearer ${minted.token}` },
			}),
			h.env,
		);
		expect(revokedModelsRes.status).toBe(401);

		// 8d. GitHub webhook HMAC-SHA256 verification & replay-safe dedupe
		const webhookBody = JSON.stringify({
			action: 'opened',
			repository: { full_name: 'acme/helios-todo' },
			sender: { login: 'alice' },
		});

		// Invalid signature rejected with 401
		const badSigRes = await h.app.fetch(
			new Request('https://helios-free.workers.dev/webhooks/github', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-github-delivery': 'deliv-e2e-001',
					'x-github-event': 'pull_request',
					'x-hub-signature-256': 'sha256=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
				},
				body: webhookBody,
			}),
			h.env,
		);
		expect(badSigRes.status).toBe(401);

		// Valid HMAC-SHA256 signature accepted with 200
		const validSig = await signGitHubWebhook(WEBHOOK_SECRET, webhookBody);
		const goodSigRes = await h.app.fetch(
			new Request('https://helios-free.workers.dev/webhooks/github', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-github-delivery': 'deliv-e2e-001',
					'x-github-event': 'pull_request',
					'x-hub-signature-256': validSig,
				},
				body: webhookBody,
			}),
			h.env,
		);
		expect(goodSigRes.status).toBe(200);
		const goodSigBody = (await goodSigRes.json()) as {
			accepted: boolean;
			duplicate: boolean;
			reasonCode: string;
		};
		expect(goodSigBody.accepted).toBe(true);
		expect(goodSigBody.duplicate).toBe(false);
		expect(goodSigBody.reasonCode).toBe('PROCESSED');

		// Replayed delivery ID safely deduplicated
		const replayRes = await h.app.fetch(
			new Request('https://helios-free.workers.dev/webhooks/github', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-github-delivery': 'deliv-e2e-001',
					'x-github-event': 'pull_request',
					'x-hub-signature-256': validSig,
				},
				body: webhookBody,
			}),
			h.env,
		);
		expect(replayRes.status).toBe(200);
		const replayBody = (await replayRes.json()) as {
			accepted: boolean;
			duplicate: boolean;
			reasonCode: string;
		};
		expect(replayBody.accepted).toBe(true);
		expect(replayBody.duplicate).toBe(true);
		expect(replayBody.reasonCode).toBe('REPLAY_DUPLICATE_IGNORED');
	});
});
