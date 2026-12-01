import { sign as signWebhookPayload } from '@octokit/webhooks-methods';
import { describe, expect, it } from 'vitest';
import {
	GitHubAuthConfigurationError,
	GitHubVersionControlAdapter,
	GitHubWebhookProcessor,
	HeliosGitHubClient,
	InMemoryWebhookDeliveryStore,
	MergeApprovalRequiredError,
	ProtectedBranchError,
	assertWorkersCompatiblePemKey,
	formatTaskBranchName,
	type OctokitRequestClient,
	type SpaceFileTreeSource,
} from '../github';

interface RecordedOctokitCall {
	route: string;
	parameters?: Record<string, unknown>;
}

function createMockOctokit(calls: RecordedOctokitCall[]): OctokitRequestClient {
	const refs = new Map<string, string>([
		['heads/main', 'sha_main_001'],
		['heads/helios/task-42', 'sha_task_001'],
	]);
	const blobs = new Map<string, { content: string; encoding: string }>([
		['blob_readme', { content: btoa('# Hello from GitHub\n'), encoding: 'base64' }],
	]);
	let blobSeq = 1;

	return {
		request: async (route: string, parameters?: Record<string, unknown>) => {
			calls.push({ route, parameters });

			if (route === 'GET /user/repos') {
				return {
					status: 200,
					data: [
						{
							id: 101,
							name: 'helios-demo',
							full_name: 'acme/helios-demo',
							owner: { login: 'acme' },
							default_branch: 'main',
							private: true,
							html_url: 'https://github.com/acme/helios-demo',
							clone_url: 'https://github.com/acme/helios-demo.git',
						},
					],
				};
			}

			if (route === 'GET /repos/{owner}/{repo}') {
				return {
					status: 200,
					data: {
						id: 101,
						name: String(parameters?.repo ?? 'helios-demo'),
						full_name: `${String(parameters?.owner ?? 'acme')}/${String(parameters?.repo ?? 'helios-demo')}`,
						owner: { login: String(parameters?.owner ?? 'acme') },
						default_branch: 'main',
						private: true,
						html_url: 'https://github.com/acme/helios-demo',
					},
				};
			}

			if (route === 'GET /repos/{owner}/{repo}/git/ref/{ref}') {
				const ref = String(parameters?.ref ?? '');
				const sha = refs.get(ref);
				if (!sha) {
					throw new Error(`Ref not found: ${ref}`);
				}
				return { status: 200, data: { object: { sha } } };
			}

			if (route === 'POST /repos/{owner}/{repo}/git/refs') {
				const ref = String(parameters?.ref ?? '').replace(/^refs\//, '');
				const sha = String(parameters?.sha ?? '');
				refs.set(ref, sha);
				return { status: 201, data: { ref: `refs/${ref}`, object: { sha } } };
			}

			if (route === 'PATCH /repos/{owner}/{repo}/git/refs/{ref}') {
				const ref = String(parameters?.ref ?? '');
				const sha = String(parameters?.sha ?? '');
				refs.set(ref, sha);
				return { status: 200, data: { object: { sha } } };
			}

			if (route === 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}') {
				return { status: 200, data: { tree: { sha: 'tree_base_001' } } };
			}

			if (route === 'POST /repos/{owner}/{repo}/git/blobs') {
				const sha = `blob_${blobSeq++}`;
				blobs.set(sha, {
					content: String(parameters?.content ?? ''),
					encoding: String(parameters?.encoding ?? 'utf-8'),
				});
				return { status: 201, data: { sha } };
			}

			if (route === 'POST /repos/{owner}/{repo}/git/trees') {
				return { status: 201, data: { sha: 'tree_new_002' } };
			}

			if (route === 'POST /repos/{owner}/{repo}/git/commits') {
				return {
					status: 201,
					data: {
						sha: 'commit_new_002',
						html_url: 'https://github.com/acme/helios-demo/commit/commit_new_002',
					},
				};
			}

			if (route === 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}') {
				return {
					status: 200,
					data: {
						tree: [
							{ path: 'README.md', type: 'blob', sha: 'blob_readme', size: 20 },
							{ path: '.dev.vars', type: 'blob', sha: 'blob_readme', size: 20 },
						],
					},
				};
			}

			if (route === 'GET /repos/{owner}/{repo}/git/blobs/{file_sha}') {
				const blob = blobs.get(String(parameters?.file_sha ?? '')) ?? {
					content: '',
					encoding: 'utf-8',
				};
				return { status: 200, data: blob };
			}

			if (route === 'POST /repos/{owner}/{repo}/pulls') {
				return {
					status: 201,
					data: {
						number: 17,
						title: String(parameters?.title ?? ''),
						body: String(parameters?.body ?? ''),
						state: 'open',
						head: { ref: String(parameters?.head ?? ''), sha: 'commit_new_002' },
						base: { ref: String(parameters?.base ?? 'main'), sha: 'sha_main_001' },
						html_url: 'https://github.com/acme/helios-demo/pull/17',
						user: { login: 'helios-bot' },
						created_at: '2026-12-01T12:00:00Z',
						updated_at: '2026-12-01T12:00:00Z',
					},
				};
			}

			if (route === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge') {
				return {
					status: 200,
					data: { merged: true, sha: 'merge_sha_999', message: 'Pull Request successfully merged' },
				};
			}

			return { status: 200, data: {} };
		},
	};
}

class InMemorySpaceFs implements SpaceFileTreeSource {
	readonly files = new Map<string, string>();

	constructor(initial: Record<string, string> = {}) {
		for (const [k, v] of Object.entries(initial)) {
			this.files.set(k.startsWith('/') ? k : `/${k}`, v);
		}
	}

	async readdir(path: string): Promise<string[]> {
		const prefix = path === '/' ? '/' : `${path.replace(/\/+$/, '')}/`;
		const children = new Set<string>();
		for (const filePath of this.files.keys()) {
			if (!filePath.startsWith(prefix)) continue;
			const rest = filePath.slice(prefix.length);
			const seg = rest.split('/')[0];
			if (seg) children.add(seg);
		}
		return [...children].sort();
	}

	async stat(path: string): Promise<{ type: 'file' | 'directory' }> {
		const normalized = path.startsWith('/') ? path : `/${path}`;
		if (this.files.has(normalized)) {
			return { type: 'file' };
		}
		return { type: 'directory' };
	}

	async readFile(path: string): Promise<string> {
		const normalized = path.startsWith('/') ? path : `/${path}`;
		const content = this.files.get(normalized);
		if (content === undefined) throw new Error(`ENOENT: ${normalized}`);
		return content;
	}

	async writeFile(path: string, content: string): Promise<void> {
		const normalized = path.startsWith('/') ? path : `/${path}`;
		this.files.set(normalized, content);
	}

	async mkdir(): Promise<void> {}
}

describe('Helios GitHub Plane', () => {
	describe('WebCrypto PKCS#8 PEM validation & branch formatting', () => {
		it('rejects legacy PKCS#1 PEM keys and accepts PKCS#8 PEM keys', () => {
			expect(() =>
				assertWorkersCompatiblePemKey(
					'-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
				),
			).toThrow(GitHubAuthConfigurationError);

			expect(() =>
				assertWorkersCompatiblePemKey(
					'-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
				),
			).not.toThrow();
		});

		it('formats isolated task branch names consistently', () => {
			expect(formatTaskBranchName('Task 42 / Auth')).toBe('helios/task-task-42-auth');
		});
	});

	describe('Strict protected production branch guard & approval-gated merge', () => {
		it('blocks direct commits, force-pushes, and deletions on main/master/production/release/*', async () => {
			const calls: RecordedOctokitCall[] = [];
			const gh = new HeliosGitHubClient({ octokit: createMockOctokit(calls) });

			for (const protectedBranch of [
				'main',
				'master',
				'production',
				'prod',
				'refs/heads/main',
				'release/v1.0',
			]) {
				await expect(
					gh.commitFiles({
						owner: 'acme',
						repo: 'helios-demo',
						branch: protectedBranch,
						message: 'direct commit attempt',
						files: [{ path: 'src/index.ts', content: 'export const x = 1;' }],
					}),
				).rejects.toThrow(ProtectedBranchError);
			}

			// Blocks force-push even on task branch
			await expect(
				gh.commitFiles({
					owner: 'acme',
					repo: 'helios-demo',
					branch: 'helios/task-42',
					message: 'force push attempt',
					force: true,
					files: [{ path: 'src/index.ts', content: 'export const x = 1;' }],
				}),
			).rejects.toThrow(ProtectedBranchError);

			// Blocks deleting protected branch
			await expect(gh.deleteBranch('acme', 'helios-demo', 'main')).rejects.toThrow(
				ProtectedBranchError,
			);

			// Zero mutating GitHub API calls were made during blocked attempts
			expect(calls).toHaveLength(0);
		});

		it('commits cleanly to isolated task branches, opens PRs, and enforces approval-gated merges', async () => {
			const calls: RecordedOctokitCall[] = [];
			const gh = new HeliosGitHubClient({ octokit: createMockOctokit(calls) });

			const taskBranch = await gh.createTaskBranch('acme', 'helios-demo', '99', 'main');
			expect(taskBranch.name).toBe('helios/task-99');

			const commit = await gh.commitFiles({
				owner: 'acme',
				repo: 'helios-demo',
				branch: taskBranch.name,
				message: 'feat: add helios handler',
				files: [{ path: 'src/app.ts', content: 'export const ok = true;\n' }],
			});
			expect(commit.sha).toBe('commit_new_002');
			expect(commit.modifiedFiles).toEqual(['src/app.ts']);

			const pr = await gh.createPullRequest({
				owner: 'acme',
				repo: 'helios-demo',
				title: 'Add Helios handler',
				body: 'Automated task PR',
				headBranch: taskBranch.name,
				baseBranch: 'main',
			});
			expect(pr.number).toBe(17);

			// Merge MUST fail without explicit human approval
			await expect(
				gh.mergePullRequest({ owner: 'acme', repo: 'helios-demo', pullNumber: 17 }),
			).rejects.toThrow(MergeApprovalRequiredError);

			// Merge succeeds with explicit approval
			const merged = await gh.mergePullRequest({
				owner: 'acme',
				repo: 'helios-demo',
				pullNumber: 17,
				approval: {
					approved: true,
					approvalId: 'appr-pr-17',
					approvedBy: 'user-owner',
				},
			});
			expect(merged.merged).toBe(true);
			expect(merged.approvalId).toBe('appr-pr-17');
		});

		it('opens a revert PR instead of force-pushing when rolling back a protected production branch', async () => {
			const calls: RecordedOctokitCall[] = [];
			const gh = new HeliosGitHubClient({ octokit: createMockOctokit(calls) });

			const rollback = await gh.rollbackBranch({
				owner: 'acme',
				repo: 'helios-demo',
				targetBranch: 'main',
				targetCommitSha: 'abc1234567890',
				reason: 'Health check failed after release',
				actorRole: 'agent',
			});

			expect(rollback.strategy).toBe('revert_pull_request');
			expect(rollback.pullRequest?.number).toBe(17);
			expect(calls.some((c) => c.route === 'PATCH /repos/{owner}/{repo}/git/refs/{ref}')).toBe(
				false,
			);
		});
	});

	describe('GitHubVersionControlAdapter (Replaces Paid Cloudflare Artifacts)', () => {
		it('syncs SpaceDO SqlBackend files to task branch, skips secrets/node_modules, and hydrates back', async () => {
			const calls: RecordedOctokitCall[] = [];
			const gh = new HeliosGitHubClient({ octokit: createMockOctokit(calls) });
			const vcs = new GitHubVersionControlAdapter(gh);

			const fs = new InMemorySpaceFs({
				'/src/index.ts': 'export const app = 1;\n',
				'/node_modules/pkg/index.js': 'ignored',
				'/.dev.vars': 'GROQ_API_KEY=secret',
				'/.env.local': 'SECRET=123',
			});

			// Refuses syncing directly to protected `main`
			await expect(
				vcs.syncWorkspaceToBranch(fs, {
					owner: 'acme',
					repo: 'helios-demo',
					taskId: '42',
					branchName: 'main',
					commitMessage: 'bad sync',
				}),
			).rejects.toThrow(ProtectedBranchError);

			// Syncs to isolated task branch skipping secrets and node_modules
			const sync1 = await vcs.syncWorkspaceToBranch(fs, {
				owner: 'acme',
				repo: 'helios-demo',
				taskId: '42',
				commitMessage: 'sync workspace',
			});
			expect(sync1.branchName).toBe('helios/task-42');
			expect(sync1.skippedNoChanges).toBe(false);
			expect(sync1.syncedPaths).toEqual(['src/index.ts']);
			expect(sync1.skippedSecretPaths).toEqual(['.dev.vars', '.env.local']);

			// Identical snapshot skips no-op commit
			const sync2 = await vcs.syncWorkspaceToBranch(fs, {
				owner: 'acme',
				repo: 'helios-demo',
				taskId: '42',
				commitMessage: 'noop sync',
				previousSnapshot: sync1.nextSnapshot,
			});
			expect(sync2.skippedNoChanges).toBe(true);

			// Hydrates from GitHub while skipping secret files
			const emptyFs = new InMemorySpaceFs();
			const hydrated = await vcs.hydrateWorkspaceFromBranch(emptyFs, {
				owner: 'acme',
				repo: 'helios-demo',
				branchOrSha: 'main',
			});
			expect(hydrated.hydratedFiles).toEqual(['README.md']);
			expect(hydrated.skippedFiles).toContain('.dev.vars');
			expect(await emptyFs.readFile('/README.md')).toBe('# Hello from GitHub\n');
		});
	});

	describe('GitHubWebhookProcessor (HMAC-SHA256 verification & replay dedupe)', () => {
		const secret = 'helios-github-webhook-secret-2026';

		it('verifies valid x-hub-signature-256 against raw body and deduplicates replayed deliveries', async () => {
			const handled: string[] = [];
			const store = new InMemoryWebhookDeliveryStore();
			const processor = new GitHubWebhookProcessor({
				webhookSecret: secret,
				deliveryStore: store,
			});
			processor.on('push', (event) => {
				handled.push(`${event.deliveryId}:${event.repositoryFullName}`);
			});

			const rawBody = JSON.stringify({
				ref: 'refs/heads/helios/task-42',
				repository: { full_name: 'acme/helios-demo' },
				sender: { login: 'octocat' },
			});
			const signature = await signWebhookPayload(secret, rawBody);

			const headers = {
				'x-github-delivery': 'deliv-1001',
				'x-github-event': 'push',
				'x-hub-signature-256': signature,
			};

			// First delivery succeeds and fires handler once
			const first = await processor.processWebhook({ rawBody, headers });
			expect(first.accepted).toBe(true);
			expect(first.duplicate).toBe(false);
			expect(first.statusCode).toBe(200);
			expect(first.event?.signatureVerified).toBe(true);
			expect(handled).toEqual(['deliv-1001:acme/helios-demo']);

			// Replayed delivery with same x-github-delivery is ignored without re-running handlers
			const replay = await processor.processWebhook({ rawBody, headers });
			expect(replay.accepted).toBe(true);
			expect(replay.duplicate).toBe(true);
			expect(replay.reasonCode).toBe('REPLAY_DUPLICATE_IGNORED');
			expect(handled).toHaveLength(1);
		});

		it('rejects tampered payloads, invalid signatures, and missing headers', async () => {
			const processor = new GitHubWebhookProcessor({ webhookSecret: secret });
			const rawBody = JSON.stringify({
				action: 'opened',
				repository: { full_name: 'acme/helios-demo' },
			});
			const validSig = await signWebhookPayload(secret, rawBody);

			// Tampered body invalidates HMAC
			const tampered = await processor.processWebhook({
				rawBody: rawBody.replace('opened', 'closed'),
				headers: {
					'x-github-delivery': 'deliv-bad-1',
					'x-github-event': 'pull_request',
					'x-hub-signature-256': validSig,
				},
			});
			expect(tampered.accepted).toBe(false);
			expect(tampered.statusCode).toBe(401);
			expect(tampered.reasonCode).toBe('INVALID_SIGNATURE');

			// Missing signature header returns 400
			const missing = await processor.processWebhook({
				rawBody,
				headers: {
					'x-github-delivery': 'deliv-bad-2',
					'x-github-event': 'pull_request',
				},
			});
			expect(missing.accepted).toBe(false);
			expect(missing.statusCode).toBe(400);
			expect(missing.reasonCode).toBe('MISSING_HEADERS');
		});
	});
});
