import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/core';
import {
	GitHubBranchRefSchema,
	GitHubCommitSummarySchema,
	GitHubIssueSummarySchema,
	GitHubPullRequestSummarySchema,
	GitHubRepositoryRefSchema,
	GitHubWorkflowRunSummarySchema,
	type GitHubBranchRef,
	type GitHubCommitSummary,
	type GitHubIssueSummary,
	type GitHubPullRequestSummary,
	type GitHubRepositoryRef,
	type GitHubVisibility,
	type GitHubWorkflowRunSummary,
} from 'shared/helios';

/**
 * Helios Workers-Safe GitHub Client
 *
 * Built on `@octokit/core` + `@octokit/auth-app` (WebCrypto RS256 with PKCS#8
 * PEM) or scoped PAT fallback. Zero Node-only dependencies (`@octokit/webhooks`
 * / `setTimeout.unref` avoided).
 *
 * Critical Safety Invariants:
 * - Strict protected production branch guard: blocks agents from direct
 *   commits, force-pushes, or deletions on `main`, `master`, `production`,
 *   `prod`, `release`, `release/*`, or repo default branches.
 * - Isolated task branches (`helios/task-<id>`).
 * - Approval-gated PR merge (requires explicit `approved: true`, `approvalId`,
 *   and `approvedBy`).
 */

export const DEFAULT_PROTECTED_BRANCHES: readonly string[] = [
	'main',
	'master',
	'production',
	'prod',
	'release',
];

const PROTECTED_BRANCH_PREFIXES: readonly string[] = ['release/', 'hotfix/prod'];
const HELIOS_USER_AGENT = 'Helios-ControlPlane/1.0';

export type GitHubAuthConfig =
	| {
			mode: 'app';
			appId: string | number;
			privateKey: string;
			installationId: number;
	  }
	| {
			mode: 'pat';
			token: string;
	  };

export interface OctokitRequestClient {
	request: (
		route: string,
		parameters?: Record<string, unknown>,
	) => Promise<{ status: number; data: unknown }>;
}

export interface HeliosGitHubClientConfig {
	auth?: GitHubAuthConfig;
	octokit?: OctokitRequestClient;
	baseUrl?: string;
	fetchImpl?: typeof fetch;
	additionalProtectedBranches?: string[];
	now?: () => Date;
}

export class ProtectedBranchError extends Error {
	readonly branch: string;
	readonly operation: string;

	constructor(branch: string, operation: string, message?: string) {
		super(
			message ??
				`Protected production branch guard blocked '${operation}' on branch '${branch}'. Agents must commit to isolated task branches (e.g., helios/task-<id>) and open a Pull Request.`,
		);
		this.name = 'ProtectedBranchError';
		this.branch = branch;
		this.operation = operation;
	}
}

export class MergeApprovalRequiredError extends Error {
	readonly pullNumber: number;

	constructor(pullNumber: number, message?: string) {
		super(
			message ??
				`Pull Request #${pullNumber} cannot be merged without explicit human approval (approved=true, approvalId, approvedBy).`,
		);
		this.name = 'MergeApprovalRequiredError';
		this.pullNumber = pullNumber;
	}
}

export class GitHubAuthConfigurationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'GitHubAuthConfigurationError';
	}
}

export function normalizeBranchName(branch: string): string {
	return branch.trim().replace(/^refs\/heads\//i, '');
}

/**
 * Formats an isolated Helios task branch name (`helios/task-<id>`).
 */
export function formatTaskBranchName(taskId: string): string {
	const sanitized = taskId
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, '-')
		.replace(/^-+|-+$/g, '');
	if (!sanitized) {
		throw new Error('Task ID cannot be empty when formatting task branch name.');
	}
	return `helios/task-${sanitized}`;
}

/**
 * Validates that a GitHub App private key uses PKCS#8 PEM format required by
 * WebCrypto RS256 inside Cloudflare Workers.
 */
export function assertWorkersCompatiblePemKey(privateKey: string): void {
	const trimmed = privateKey.trim();
	if (trimmed.includes('BEGIN RSA PRIVATE KEY')) {
		throw new GitHubAuthConfigurationError(
			'GitHub App private key is in legacy PKCS#1 format (BEGIN RSA PRIVATE KEY). Cloudflare Workers WebCrypto RS256 requires PKCS#8 PEM (BEGIN PRIVATE KEY). Convert with: openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in key.pem -out key.pkcs8.pem',
		);
	}
	if (!trimmed.includes('BEGIN PRIVATE KEY')) {
		throw new GitHubAuthConfigurationError(
			'GitHub App private key must be a valid PKCS#8 PEM string (BEGIN PRIVATE KEY).',
		);
	}
}

export interface CommitFileChange {
	path: string;
	content?: string;
	encoding?: 'utf-8' | 'base64';
	delete?: boolean;
}

export interface CommitFilesOptions {
	owner: string;
	repo: string;
	branch: string;
	message: string;
	files: CommitFileChange[];
	authorName?: string;
	authorEmail?: string;
	force?: boolean;
	defaultBranch?: string;
}

export interface CreateRepositoryOptions {
	name: string;
	description?: string;
	private?: boolean;
	org?: string;
	autoInit?: boolean;
}

export interface ImportRepositoryResult {
	repository: GitHubRepositoryRef;
	defaultBranchSha: string;
	treePaths: string[];
}

export interface CreatePullRequestOptions {
	owner: string;
	repo: string;
	title: string;
	body: string;
	headBranch: string;
	baseBranch?: string;
	draft?: boolean;
}

export interface PullRequestDiffFile {
	filename: string;
	status: string;
	additions: number;
	deletions: number;
	changes: number;
	patch?: string;
}

export interface PullRequestDiffSummary {
	pullNumber: number;
	headSha: string;
	baseSha: string;
	totalFiles: number;
	totalAdditions: number;
	totalDeletions: number;
	files: PullRequestDiffFile[];
}

export interface MergePullRequestApproval {
	approved: boolean;
	approvalId?: string;
	approvedBy?: string;
	comment?: string;
}

export interface MergePullRequestOptions {
	owner: string;
	repo: string;
	pullNumber: number;
	mergeMethod?: 'squash' | 'merge' | 'rebase';
	commitTitle?: string;
	commitMessage?: string;
	approval?: MergePullRequestApproval;
}

export interface MergePullRequestResult {
	merged: boolean;
	sha: string;
	message: string;
	approvalId: string;
	approvedBy: string;
}

export interface RollbackBranchOptions {
	owner: string;
	repo: string;
	targetBranch: string;
	targetCommitSha: string;
	reason: string;
	actorRole: 'agent' | 'human_approved';
	approvalId?: string;
}

export interface RollbackBranchResult {
	strategy: 'revert_pull_request' | 'branch_reset';
	targetBranch: string;
	targetCommitSha: string;
	rollbackBranch?: string;
	pullRequest?: GitHubPullRequestSummary;
	updatedSha?: string;
}

// Minimal typed GitHub REST response shapes
interface RawGitHubRepo {
	id: number;
	name: string;
	full_name: string;
	owner: { login: string };
	default_branch?: string;
	private?: boolean;
	visibility?: string;
	html_url: string;
	clone_url?: string;
	archived?: boolean;
}

interface RawGitHubBranch {
	name: string;
	commit: { sha: string };
	protected?: boolean;
}

interface RawGitHubPr {
	number: number;
	title: string;
	body?: string | null;
	state: string;
	draft?: boolean;
	merged_at?: string | null;
	head: { ref: string; sha: string };
	base: { ref: string; sha: string };
	html_url: string;
	user?: { login: string } | null;
	labels?: Array<{ name?: string }>;
	mergeable?: boolean | null;
	created_at: string;
	updated_at: string;
}

interface RawGitHubIssue {
	number: number;
	title: string;
	body?: string | null;
	state: string;
	html_url: string;
	user?: { login: string } | null;
	labels?: Array<string | { name?: string }>;
	assignees?: Array<{ login: string }>;
	created_at: string;
	updated_at: string;
	pull_request?: unknown;
}

interface RawGitHubWorkflowRun {
	id: number;
	name?: string | null;
	workflow_id?: number;
	head_branch?: string | null;
	head_sha: string;
	status?: string | null;
	conclusion?: string | null;
	html_url: string;
	created_at: string;
	updated_at: string;
}

function mapVisibility(raw: RawGitHubRepo): GitHubVisibility {
	if (raw.visibility === 'public' || raw.visibility === 'private' || raw.visibility === 'internal') {
		return raw.visibility;
	}
	return raw.private ? 'private' : 'public';
}

function mapRepo(raw: RawGitHubRepo, installationId?: number): GitHubRepositoryRef {
	return GitHubRepositoryRefSchema.parse({
		owner: raw.owner.login,
		name: raw.name,
		fullName: raw.full_name,
		defaultBranch: raw.default_branch ?? 'main',
		visibility: mapVisibility(raw),
		htmlUrl: raw.html_url,
		cloneUrl: raw.clone_url,
		installationId,
		externalRepoId: raw.id,
		isArchived: Boolean(raw.archived),
	});
}

function mapPullRequest(raw: RawGitHubPr): GitHubPullRequestSummary {
	const state = raw.merged_at
		? 'merged'
		: raw.draft
			? 'draft'
			: raw.state === 'closed'
				? 'closed'
				: 'open';

	return GitHubPullRequestSummarySchema.parse({
		number: raw.number,
		title: raw.title,
		body: raw.body ?? '',
		state,
		headBranch: raw.head.ref,
		baseBranch: raw.base.ref,
		headSha: raw.head.sha,
		htmlUrl: raw.html_url,
		authorLogin: raw.user?.login ?? 'unknown',
		labels: (raw.labels ?? [])
			.map((l) => l.name)
			.filter((name): name is string => Boolean(name)),
		mergeable: raw.mergeable ?? undefined,
		createdAt: raw.created_at,
		updatedAt: raw.updated_at,
		mergedAt: raw.merged_at ?? undefined,
	});
}

function mapIssue(raw: RawGitHubIssue): GitHubIssueSummary {
	return GitHubIssueSummarySchema.parse({
		number: raw.number,
		title: raw.title,
		body: raw.body ?? '',
		state: raw.state === 'closed' ? 'closed' : 'open',
		htmlUrl: raw.html_url,
		authorLogin: raw.user?.login ?? 'unknown',
		labels: (raw.labels ?? [])
			.map((l) => (typeof l === 'string' ? l : l.name))
			.filter((name): name is string => Boolean(name)),
		assignees: (raw.assignees ?? []).map((a) => a.login),
		createdAt: raw.created_at,
		updatedAt: raw.updated_at,
	});
}

function mapWorkflowRun(raw: RawGitHubWorkflowRun): GitHubWorkflowRunSummary {
	const validStatuses = new Set([
		'queued',
		'in_progress',
		'completed',
		'waiting',
		'requested',
		'pending',
	]);
	const status =
		raw.status && validStatuses.has(raw.status) ? raw.status : 'queued';

	return GitHubWorkflowRunSummarySchema.parse({
		id: raw.id,
		name: raw.name ?? `workflow-${raw.id}`,
		workflowId: raw.workflow_id,
		headBranch: raw.head_branch ?? 'main',
		headSha: raw.head_sha,
		status,
		conclusion: raw.conclusion ?? null,
		htmlUrl: raw.html_url,
		createdAt: raw.created_at,
		updatedAt: raw.updated_at,
	});
}

export class HeliosGitHubClient {
	private readonly client: OctokitRequestClient;
	private readonly protectedBranches: Set<string>;
	private readonly installationId?: number;
	private readonly now: () => Date;

	constructor(config: HeliosGitHubClientConfig) {
		this.now = config.now ?? (() => new Date());
		this.protectedBranches = new Set(
			[...DEFAULT_PROTECTED_BRANCHES, ...(config.additionalProtectedBranches ?? [])].map((b) =>
				normalizeBranchName(b).toLowerCase(),
			),
		);

		if (config.octokit) {
			this.client = config.octokit;
			if (config.auth?.mode === 'app') {
				this.installationId = config.auth.installationId;
			}
			return;
		}

		if (!config.auth) {
			throw new GitHubAuthConfigurationError(
				'HeliosGitHubClient requires either `auth` (GitHub App or scoped PAT) or an injected `octokit` client.',
			);
		}

		const requestOptions: { fetch?: typeof fetch } = {};
		if (config.fetchImpl) {
			requestOptions.fetch = config.fetchImpl;
		}

		if (config.auth.mode === 'app') {
			assertWorkersCompatiblePemKey(config.auth.privateKey);
			this.installationId = config.auth.installationId;
			this.client = new Octokit({
				authStrategy: createAppAuth,
				auth: {
					appId: config.auth.appId,
					privateKey: config.auth.privateKey,
					installationId: config.auth.installationId,
				},
				baseUrl: config.baseUrl,
				userAgent: HELIOS_USER_AGENT,
				request: requestOptions,
			}) as unknown as OctokitRequestClient;
		} else {
			if (!config.auth.token.trim()) {
				throw new GitHubAuthConfigurationError('GitHub PAT token cannot be empty.');
			}
			this.client = new Octokit({
				auth: config.auth.token.trim(),
				baseUrl: config.baseUrl,
				userAgent: HELIOS_USER_AGENT,
				request: requestOptions,
			}) as unknown as OctokitRequestClient;
		}
	}

	/**
	 * Determines if a branch name is protected against direct agent writes/force-pushes.
	 */
	isProtectedBranch(branch: string, defaultBranch?: string): boolean {
		const normalized = normalizeBranchName(branch).toLowerCase();
		if (this.protectedBranches.has(normalized)) {
			return true;
		}
		if (defaultBranch && normalized === normalizeBranchName(defaultBranch).toLowerCase()) {
			return true;
		}
		return PROTECTED_BRANCH_PREFIXES.some((prefix) => normalized.startsWith(prefix));
	}

	/**
	 * Strict guard blocking agents from direct commits, force-pushes, or deletions
	 * on protected production branches.
	 */
	assertBranchWritableByAgent(
		branch: string,
		operation: string,
		options?: { force?: boolean; defaultBranch?: string },
	): void {
		const normalized = normalizeBranchName(branch);
		if (this.isProtectedBranch(normalized, options?.defaultBranch)) {
			throw new ProtectedBranchError(
				normalized,
				options?.force ? `force-${operation}` : operation,
			);
		}
		if (options?.force) {
			throw new ProtectedBranchError(
				normalized,
				`force-${operation}`,
				`Force-push is blocked for agent operations on branch '${normalized}'.`,
			);
		}
	}

	// ------------------------------------------------------------------------
	// Repository Discovery, Access, Creation & Import
	// ------------------------------------------------------------------------

	async listRepositories(perPage = 50): Promise<GitHubRepositoryRef[]> {
		if (this.installationId) {
			const res = await this.client.request('GET /installation/repositories', {
				per_page: perPage,
			});
			const data = res.data as { repositories: RawGitHubRepo[] };
			return data.repositories.map((repo) => mapRepo(repo, this.installationId));
		}

		const res = await this.client.request('GET /user/repos', {
			per_page: perPage,
			visibility: 'all',
			affiliation: 'owner,collaborator,organization_member',
			sort: 'updated',
		});
		const repos = res.data as RawGitHubRepo[];
		return repos.map((repo) => mapRepo(repo));
	}

	async getRepository(owner: string, repo: string): Promise<GitHubRepositoryRef> {
		const res = await this.client.request('GET /repos/{owner}/{repo}', { owner, repo });
		return mapRepo(res.data as RawGitHubRepo, this.installationId);
	}

	async createRepository(options: CreateRepositoryOptions): Promise<GitHubRepositoryRef> {
		const route = options.org
			? 'POST /orgs/{org}/repos'
			: 'POST /user/repos';
		const res = await this.client.request(route, {
			...(options.org ? { org: options.org } : {}),
			name: options.name,
			description: options.description ?? '',
			private: options.private ?? true,
			auto_init: options.autoInit ?? true,
		});
		return mapRepo(res.data as RawGitHubRepo, this.installationId);
	}

	async importRepository(owner: string, repo: string): Promise<ImportRepositoryResult> {
		const repository = await this.getRepository(owner, repo);
		const refRes = await this.client.request(
			'GET /repos/{owner}/{repo}/git/ref/{ref}',
			{
				owner,
				repo,
				ref: `heads/${repository.defaultBranch}`,
			},
		);
		const refData = refRes.data as { object: { sha: string } };
		const defaultBranchSha = refData.object.sha;

		const treeRes = await this.client.request(
			'GET /repos/{owner}/{repo}/git/trees/{tree_sha}',
			{
				owner,
				repo,
				tree_sha: defaultBranchSha,
				recursive: '1',
			},
		);
		const treeData = treeRes.data as {
			tree: Array<{ path?: string; type?: string }>;
		};
		const treePaths = treeData.tree
			.filter((entry) => entry.type === 'blob' && typeof entry.path === 'string')
			.map((entry) => entry.path as string);

		return {
			repository,
			defaultBranchSha,
			treePaths,
		};
	}

	// ------------------------------------------------------------------------
	// Branches & Atomic Commits (With Protected Branch Guard)
	// ------------------------------------------------------------------------

	async listBranches(owner: string, repo: string): Promise<GitHubBranchRef[]> {
		const repoMeta = await this.getRepository(owner, repo);
		const res = await this.client.request('GET /repos/{owner}/{repo}/branches', {
			owner,
			repo,
			per_page: 100,
		});
		const branches = res.data as RawGitHubBranch[];
		return branches.map((b) =>
			GitHubBranchRefSchema.parse({
				name: b.name,
				sha: b.commit.sha,
				protected: Boolean(b.protected) || this.isProtectedBranch(b.name, repoMeta.defaultBranch),
				isDefault: b.name === repoMeta.defaultBranch,
			}),
		);
	}

	async createTaskBranch(
		owner: string,
		repo: string,
		taskId: string,
		baseBranch = 'main',
	): Promise<GitHubBranchRef> {
		const branchName = formatTaskBranchName(taskId);
		const baseRefRes = await this.client.request(
			'GET /repos/{owner}/{repo}/git/ref/{ref}',
			{
				owner,
				repo,
				ref: `heads/${normalizeBranchName(baseBranch)}`,
			},
		);
		const baseSha = (baseRefRes.data as { object: { sha: string } }).object.sha;

		await this.client.request('POST /repos/{owner}/{repo}/git/refs', {
			owner,
			repo,
			ref: `refs/heads/${branchName}`,
			sha: baseSha,
		});

		return GitHubBranchRefSchema.parse({
			name: branchName,
			sha: baseSha,
			protected: false,
			isDefault: false,
		});
	}

	async deleteBranch(
		owner: string,
		repo: string,
		branch: string,
		defaultBranch?: string,
	): Promise<void> {
		this.assertBranchWritableByAgent(branch, 'delete-branch', { defaultBranch });
		const normalized = normalizeBranchName(branch);
		await this.client.request('DELETE /repos/{owner}/{repo}/git/refs/{ref}', {
			owner,
			repo,
			ref: `heads/${normalized}`,
		});
	}

	/**
	 * Performs an atomic multi-file commit via GitHub Git Data API on an
	 * isolated branch. Strictly blocks protected production branches and force pushes.
	 */
	async commitFiles(options: CommitFilesOptions): Promise<GitHubCommitSummary> {
		const normalizedBranch = normalizeBranchName(options.branch);
		this.assertBranchWritableByAgent(normalizedBranch, 'commit', {
			force: options.force,
			defaultBranch: options.defaultBranch,
		});

		const refRes = await this.client.request(
			'GET /repos/{owner}/{repo}/git/ref/{ref}',
			{
				owner: options.owner,
				repo: options.repo,
				ref: `heads/${normalizedBranch}`,
			},
		);
		const parentCommitSha = (refRes.data as { object: { sha: string } }).object.sha;

		const commitRes = await this.client.request(
			'GET /repos/{owner}/{repo}/git/commits/{commit_sha}',
			{
				owner: options.owner,
				repo: options.repo,
				commit_sha: parentCommitSha,
			},
		);
		const baseTreeSha = (commitRes.data as { tree: { sha: string } }).tree.sha;

		const treeEntries: Array<{
			path: string;
			mode: '100644';
			type: 'blob';
			sha: string | null;
		}> = [];

		const addedOrModified: string[] = [];
		const removedFiles: string[] = [];

		for (const change of options.files) {
			const cleanPath = change.path.replace(/^\/+/, '');
			if (change.delete) {
				treeEntries.push({
					path: cleanPath,
					mode: '100644',
					type: 'blob',
					sha: null,
				});
				removedFiles.push(cleanPath);
				continue;
			}

			const blobRes = await this.client.request(
				'POST /repos/{owner}/{repo}/git/blobs',
				{
					owner: options.owner,
					repo: options.repo,
					content: change.content ?? '',
					encoding: change.encoding ?? 'utf-8',
				},
			);
			const blobSha = (blobRes.data as { sha: string }).sha;
			treeEntries.push({
				path: cleanPath,
				mode: '100644',
				type: 'blob',
				sha: blobSha,
			});
			addedOrModified.push(cleanPath);
		}

		const newTreeRes = await this.client.request(
			'POST /repos/{owner}/{repo}/git/trees',
			{
				owner: options.owner,
				repo: options.repo,
				base_tree: baseTreeSha,
				tree: treeEntries,
			},
		);
		const newTreeSha = (newTreeRes.data as { sha: string }).sha;

		const authorName = options.authorName ?? 'Helios Agent';
		const authorEmail = options.authorEmail ?? 'helios-agent@users.noreply.github.com';
		const committedAt = this.now().toISOString();

		const createdCommitRes = await this.client.request(
			'POST /repos/{owner}/{repo}/git/commits',
			{
				owner: options.owner,
				repo: options.repo,
				message: options.message,
				tree: newTreeSha,
				parents: [parentCommitSha],
				author: {
					name: authorName,
					email: authorEmail,
					date: committedAt,
				},
			},
		);
		const newCommit = createdCommitRes.data as { sha: string; html_url?: string };

		await this.client.request(
			'PATCH /repos/{owner}/{repo}/git/refs/{ref}',
			{
				owner: options.owner,
				repo: options.repo,
				ref: `heads/${normalizedBranch}`,
				sha: newCommit.sha,
				force: false,
			},
		);

		return GitHubCommitSummarySchema.parse({
			sha: newCommit.sha,
			message: options.message,
			authorName,
			authorEmail,
			committedAt,
			htmlUrl: newCommit.html_url,
			addedFiles: [],
			modifiedFiles: addedOrModified,
			removedFiles,
		});
	}

	async listCommits(
		owner: string,
		repo: string,
		branch: string,
		limit = 20,
	): Promise<GitHubCommitSummary[]> {
		const res = await this.client.request('GET /repos/{owner}/{repo}/commits', {
			owner,
			repo,
			sha: normalizeBranchName(branch),
			per_page: limit,
		});
		const items = res.data as Array<{
			sha: string;
			html_url?: string;
			commit: {
				message: string;
				author?: { name?: string; email?: string; date?: string };
			};
		}>;

		return items.map((item) =>
			GitHubCommitSummarySchema.parse({
				sha: item.sha,
				message: item.commit.message,
				authorName: item.commit.author?.name ?? 'unknown',
				authorEmail: item.commit.author?.email,
				committedAt: item.commit.author?.date ?? this.now().toISOString(),
				htmlUrl: item.html_url,
			}),
		);
	}

	// ------------------------------------------------------------------------
	// Pull Requests (Creation, Listing, Diff Inspection, Approval-Gated Merge)
	// ------------------------------------------------------------------------

	async createPullRequest(options: CreatePullRequestOptions): Promise<GitHubPullRequestSummary> {
		const res = await this.client.request('POST /repos/{owner}/{repo}/pulls', {
			owner: options.owner,
			repo: options.repo,
			title: options.title,
			body: options.body,
			head: normalizeBranchName(options.headBranch),
			base: normalizeBranchName(options.baseBranch ?? 'main'),
			draft: options.draft ?? false,
		});
		return mapPullRequest(res.data as RawGitHubPr);
	}

	async listPullRequests(
		owner: string,
		repo: string,
		state: 'open' | 'closed' | 'all' = 'open',
	): Promise<GitHubPullRequestSummary[]> {
		const res = await this.client.request('GET /repos/{owner}/{repo}/pulls', {
			owner,
			repo,
			state,
			per_page: 50,
		});
		const prs = res.data as RawGitHubPr[];
		return prs.map((pr) => mapPullRequest(pr));
	}

	async getPullRequestDiff(
		owner: string,
		repo: string,
		pullNumber: number,
	): Promise<PullRequestDiffSummary> {
		const prRes = await this.client.request(
			'GET /repos/{owner}/{repo}/pulls/{pull_number}',
			{ owner, repo, pull_number: pullNumber },
		);
		const pr = prRes.data as RawGitHubPr;

		const filesRes = await this.client.request(
			'GET /repos/{owner}/{repo}/pulls/{pull_number}/files',
			{ owner, repo, pull_number: pullNumber, per_page: 100 },
		);
		const rawFiles = filesRes.data as PullRequestDiffFile[];

		let totalAdditions = 0;
		let totalDeletions = 0;
		for (const file of rawFiles) {
			totalAdditions += file.additions;
			totalDeletions += file.deletions;
		}

		return {
			pullNumber,
			headSha: pr.head.sha,
			baseSha: pr.base.sha,
			totalFiles: rawFiles.length,
			totalAdditions,
			totalDeletions,
			files: rawFiles,
		};
	}

	/**
	 * Approval-gated PR merge: refuses to merge unless explicit human approval
	 * metadata (`approved: true`, `approvalId`, `approvedBy`) is provided.
	 */
	async mergePullRequest(options: MergePullRequestOptions): Promise<MergePullRequestResult> {
		const approval = options.approval;
		if (
			!approval ||
			!approval.approved ||
			!approval.approvalId?.trim() ||
			!approval.approvedBy?.trim()
		) {
			throw new MergeApprovalRequiredError(options.pullNumber);
		}

		const res = await this.client.request(
			'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge',
			{
				owner: options.owner,
				repo: options.repo,
				pull_number: options.pullNumber,
				merge_method: options.mergeMethod ?? 'squash',
				commit_title: options.commitTitle,
				commit_message: options.commitMessage,
			},
		);

		const data = res.data as { merged: boolean; sha: string; message: string };
		return {
			merged: data.merged,
			sha: data.sha,
			message: data.message,
			approvalId: approval.approvalId.trim(),
			approvedBy: approval.approvedBy.trim(),
		};
	}

	// ------------------------------------------------------------------------
	// Issues & GitHub Actions Workflows / Build Results
	// ------------------------------------------------------------------------

	async listIssues(
		owner: string,
		repo: string,
		state: 'open' | 'closed' | 'all' = 'open',
	): Promise<GitHubIssueSummary[]> {
		const res = await this.client.request('GET /repos/{owner}/{repo}/issues', {
			owner,
			repo,
			state,
			per_page: 50,
		});
		const items = res.data as RawGitHubIssue[];
		// GitHub's issues endpoint returns PRs too; filter them out
		return items.filter((item) => !item.pull_request).map((item) => mapIssue(item));
	}

	async createIssue(
		owner: string,
		repo: string,
		input: { title: string; body?: string; labels?: string[]; assignees?: string[] },
	): Promise<GitHubIssueSummary> {
		const res = await this.client.request('POST /repos/{owner}/{repo}/issues', {
			owner,
			repo,
			title: input.title,
			body: input.body ?? '',
			labels: input.labels ?? [],
			assignees: input.assignees ?? [],
		});
		return mapIssue(res.data as RawGitHubIssue);
	}

	async listWorkflowRuns(
		owner: string,
		repo: string,
		options?: { branch?: string; perPage?: number },
	): Promise<GitHubWorkflowRunSummary[]> {
		const res = await this.client.request('GET /repos/{owner}/{repo}/actions/runs', {
			owner,
			repo,
			branch: options?.branch,
			per_page: options?.perPage ?? 20,
		});
		const data = res.data as { workflow_runs: RawGitHubWorkflowRun[] };
		return data.workflow_runs.map((run) => mapWorkflowRun(run));
	}

	async getWorkflowRun(
		owner: string,
		repo: string,
		runId: number,
	): Promise<GitHubWorkflowRunSummary> {
		const res = await this.client.request(
			'GET /repos/{owner}/{repo}/actions/runs/{run_id}',
			{ owner, repo, run_id: runId },
		);
		return mapWorkflowRun(res.data as RawGitHubWorkflowRun);
	}

	async dispatchWorkflow(
		owner: string,
		repo: string,
		workflowId: string | number,
		ref: string,
		inputs?: Record<string, string>,
	): Promise<void> {
		await this.client.request(
			'POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches',
			{
				owner,
				repo,
				workflow_id: workflowId,
				ref: normalizeBranchName(ref),
				inputs: inputs ?? {},
			},
		);
	}

	// ------------------------------------------------------------------------
	// Safe Rollback (Never Force-Pushes Protected Branches)
	// ------------------------------------------------------------------------

	async rollbackBranch(options: RollbackBranchOptions): Promise<RollbackBranchResult> {
		const normalizedTarget = normalizeBranchName(options.targetBranch);

		// For protected production branches, NEVER force-push — open an auditable rollback PR!
		if (this.isProtectedBranch(normalizedTarget)) {
			const shortSha = options.targetCommitSha.slice(0, 8);
			const rollbackBranch = `helios/rollback-${shortSha}-${Date.now()}`;

			await this.client.request('POST /repos/{owner}/{repo}/git/refs', {
				owner: options.owner,
				repo: options.repo,
				ref: `refs/heads/${rollbackBranch}`,
				sha: options.targetCommitSha,
			});

			const pr = await this.createPullRequest({
				owner: options.owner,
				repo: options.repo,
				title: `Revert ${normalizedTarget} to ${shortSha}`,
				body: `Automated Helios rollback proposal targeting commit \`${options.targetCommitSha}\`.\n\nReason: ${options.reason}\n\nProtected branch guard prevented direct force-push to \`${normalizedTarget}\`.`,
				headBranch: rollbackBranch,
				baseBranch: normalizedTarget,
			});

			return {
				strategy: 'revert_pull_request',
				targetBranch: normalizedTarget,
				targetCommitSha: options.targetCommitSha,
				rollbackBranch,
				pullRequest: pr,
			};
		}

		// For non-protected task branches, require human approval before resetting ref
		if (options.actorRole !== 'human_approved' || !options.approvalId) {
			throw new ProtectedBranchError(
				normalizedTarget,
				'rollback-reset',
				`Rolling back branch '${normalizedTarget}' requires human approval (actorRole='human_approved' and approvalId).`,
			);
		}

		await this.client.request('PATCH /repos/{owner}/{repo}/git/refs/{ref}', {
			owner: options.owner,
			repo: options.repo,
			ref: `heads/${normalizedTarget}`,
			sha: options.targetCommitSha,
			force: true,
		});

		return {
			strategy: 'branch_reset',
			targetBranch: normalizedTarget,
			targetCommitSha: options.targetCommitSha,
			updatedSha: options.targetCommitSha,
		};
	}

	// ------------------------------------------------------------------------
	// Low-Level Tree/Blob Helpers (Used by GitHubVersionControlAdapter)
	// ------------------------------------------------------------------------

	async getBranchHeadSha(owner: string, repo: string, branch: string): Promise<string | null> {
		try {
			const res = await this.client.request(
				'GET /repos/{owner}/{repo}/git/ref/{ref}',
				{
					owner,
					repo,
					ref: `heads/${normalizeBranchName(branch)}`,
				},
			);
			return (res.data as { object: { sha: string } }).object.sha;
		} catch {
			return null;
		}
	}

	async getTreeFiles(
		owner: string,
		repo: string,
		refOrSha: string,
	): Promise<Array<{ path: string; sha: string; size?: number }>> {
		const res = await this.client.request(
			'GET /repos/{owner}/{repo}/git/trees/{tree_sha}',
			{
				owner,
				repo,
				tree_sha: refOrSha,
				recursive: '1',
			},
		);
		const data = res.data as {
			tree: Array<{ path?: string; type?: string; sha?: string; size?: number }>;
		};
		return data.tree
			.filter(
				(entry): entry is { path: string; type: 'blob'; sha: string; size?: number } =>
					entry.type === 'blob' &&
					typeof entry.path === 'string' &&
					typeof entry.sha === 'string',
			)
			.map((entry) => ({
				path: entry.path,
				sha: entry.sha,
				size: entry.size,
			}));
	}

	async getBlobContent(
		owner: string,
		repo: string,
		fileSha: string,
	): Promise<{ content: string; encoding: 'utf-8' | 'base64' }> {
		const res = await this.client.request(
			'GET /repos/{owner}/{repo}/git/blobs/{file_sha}',
			{
				owner,
				repo,
				file_sha: fileSha,
			},
		);
		const data = res.data as { content: string; encoding: string };
		if (data.encoding === 'base64') {
			return {
				content: data.content.replace(/\n/g, ''),
				encoding: 'base64',
			};
		}
		return {
			content: data.content,
			encoding: 'utf-8',
		};
	}
}
