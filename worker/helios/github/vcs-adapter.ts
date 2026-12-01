import type { GitHubCommitSummary } from 'shared/helios';
import {
	HeliosGitHubClient,
	formatTaskBranchName,
	normalizeBranchName,
	type CommitFileChange,
} from './client';

/**
 * Helios GitHub Version Control Adapter (Replaces Paid Cloudflare Artifacts)
 *
 * Synchronizes SpaceDO `SqlBackend` (DO SQLite workspace filesystem) file trees
 * and commits directly with isolated GitHub branches so GitHub serves as the
 * free, durable, authoritative source-code history in `FREE_ONLY` mode.
 */

const IGNORED_SYNC_SEGMENTS: ReadonlySet<string> = new Set([
	'.git',
	'.afs',
	'node_modules',
	'.venv',
	'__pycache__',
	'.next',
	'.wrangler',
]);

const FORBIDDEN_SECRET_FILENAME_PATTERNS: readonly RegExp[] = [
	/^\.dev\.vars(\..+)?$/i,
	/^\.prod\.vars(\..+)?$/i,
	/^\.env(\.(local|production|development|secret))?$/i,
	/\.pem$/i,
	/\.key$/i,
];

export interface SpaceFileTreeStat {
	type: 'file' | 'directory' | string;
}

/**
 * Minimal filesystem surface compatible with SpaceDO `SqlBackend` (`@cloudflare/shell`
 * `WorkspaceFileSystem`) as well as lightweight in-memory test backends.
 */
export interface SpaceFileTreeSource {
	readdir(path: string): Promise<string[]>;
	stat(path: string): Promise<SpaceFileTreeStat>;
	readFile(path: string): Promise<string>;
	writeFile(path: string, content: string): Promise<void>;
	mkdir?(path: string, options?: { recursive?: boolean }): Promise<void>;
	unlink?(path: string): Promise<void>;
}

export interface SyncWorkspaceToGitHubOptions {
	owner: string;
	repo: string;
	taskId: string;
	branchName?: string;
	baseBranch?: string;
	commitMessage: string;
	workspaceRoot?: string;
	authorName?: string;
	authorEmail?: string;
	previousSnapshot?: Record<string, string>;
}

export interface SyncWorkspaceToGitHubResult {
	branchName: string;
	createdBranch: boolean;
	skippedNoChanges: boolean;
	commit?: GitHubCommitSummary;
	syncedPaths: string[];
	deletedPaths: string[];
	skippedSecretPaths: string[];
	nextSnapshot: Record<string, string>;
}

export interface HydrateWorkspaceFromGitHubOptions {
	owner: string;
	repo: string;
	branchOrSha: string;
	workspaceRoot?: string;
	maxFileBytes?: number;
}

export interface HydrateWorkspaceFromGitHubResult {
	ref: string;
	hydratedFiles: string[];
	skippedFiles: string[];
}

function isIgnoredSegment(segment: string): boolean {
	return IGNORED_SYNC_SEGMENTS.has(segment);
}

function isForbiddenSecretFile(relativePath: string): boolean {
	const basename = relativePath.split('/').pop() ?? relativePath;
	if (basename.endsWith('.example') || basename.endsWith('.sample')) {
		return false;
	}
	return FORBIDDEN_SECRET_FILENAME_PATTERNS.some((pattern) => pattern.test(basename));
}

function joinPosix(base: string, child: string): string {
	const cleanBase = base === '/' ? '' : base.replace(/\/+$/, '');
	const cleanChild = child.replace(/^\/+/, '');
	return `${cleanBase}/${cleanChild}`;
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
}

function decodeBase64Utf8(base64: string): string {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	return new TextDecoder().decode(bytes);
}

export class GitHubVersionControlAdapter {
	constructor(private readonly github: HeliosGitHubClient) {}

	/**
	 * Walks a SpaceDO `SqlBackend` filesystem tree, filters ignored directories and
	 * secret files, ensures an isolated task branch exists, and commits deltas to GitHub.
	 */
	async syncWorkspaceToBranch(
		source: SpaceFileTreeSource,
		options: SyncWorkspaceToGitHubOptions,
	): Promise<SyncWorkspaceToGitHubResult> {
		const targetBranch = options.branchName
			? normalizeBranchName(options.branchName)
			: formatTaskBranchName(options.taskId);
		const baseBranch = normalizeBranchName(options.baseBranch ?? 'main');

		// Enforce protected production branch guard BEFORE any network or tree mutation
		this.github.assertBranchWritableByAgent(targetBranch, 'vcs-sync', {
			defaultBranch: baseBranch,
		});

		const root = options.workspaceRoot ?? '/';
		const collectedFiles = new Map<string, string>();
		const skippedSecretPaths: string[] = [];

		await this.walkTree(source, root, '', collectedFiles, skippedSecretPaths);

		const nextSnapshot: Record<string, string> = {};
		const changes: CommitFileChange[] = [];
		const syncedPaths: string[] = [];
		const deletedPaths: string[] = [];
		const previous = options.previousSnapshot ?? {};

		for (const [relativePath, content] of collectedFiles.entries()) {
			const hash = await sha256Hex(content);
			nextSnapshot[relativePath] = hash;
			if (previous[relativePath] !== hash) {
				changes.push({
					path: relativePath,
					content,
					encoding: 'utf-8',
				});
				syncedPaths.push(relativePath);
			}
		}

		for (const prevPath of Object.keys(previous)) {
			if (!collectedFiles.has(prevPath)) {
				changes.push({ path: prevPath, delete: true });
				deletedPaths.push(prevPath);
			}
		}

		let createdBranch = false;
		const existingHead = await this.github.getBranchHeadSha(
			options.owner,
			options.repo,
			targetBranch,
		);
		if (!existingHead) {
			await this.github.createTaskBranch(
				options.owner,
				options.repo,
				options.taskId,
				baseBranch,
			);
			createdBranch = true;
		}

		if (changes.length === 0) {
			return {
				branchName: targetBranch,
				createdBranch,
				skippedNoChanges: true,
				syncedPaths: [],
				deletedPaths: [],
				skippedSecretPaths,
				nextSnapshot,
			};
		}

		const commit = await this.github.commitFiles({
			owner: options.owner,
			repo: options.repo,
			branch: targetBranch,
			message: options.commitMessage,
			files: changes,
			authorName: options.authorName,
			authorEmail: options.authorEmail,
			defaultBranch: baseBranch,
		});

		return {
			branchName: targetBranch,
			createdBranch,
			skippedNoChanges: false,
			commit,
			syncedPaths,
			deletedPaths,
			skippedSecretPaths,
			nextSnapshot,
		};
	}

	/**
	 * Hydrates a SpaceDO `SqlBackend` workspace from an authoritative GitHub branch or SHA.
	 */
	async hydrateWorkspaceFromBranch(
		target: SpaceFileTreeSource,
		options: HydrateWorkspaceFromGitHubOptions,
	): Promise<HydrateWorkspaceFromGitHubResult> {
		const root = options.workspaceRoot ?? '/';
		const maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024;
		const headSha =
			(await this.github.getBranchHeadSha(
				options.owner,
				options.repo,
				options.branchOrSha,
			)) ?? options.branchOrSha;

		const treeEntries = await this.github.getTreeFiles(options.owner, options.repo, headSha);
		const hydratedFiles: string[] = [];
		const skippedFiles: string[] = [];

		for (const entry of treeEntries) {
			if (entry.size !== undefined && entry.size > maxFileBytes) {
				skippedFiles.push(entry.path);
				continue;
			}
			const segments = entry.path.split('/');
			if (segments.some((seg) => isIgnoredSegment(seg)) || isForbiddenSecretFile(entry.path)) {
				skippedFiles.push(entry.path);
				continue;
			}

			const blob = await this.github.getBlobContent(options.owner, options.repo, entry.sha);
			const text =
				blob.encoding === 'base64' ? decodeBase64Utf8(blob.content) : blob.content;

			const destPath = joinPosix(root, entry.path);
			const lastSlash = destPath.lastIndexOf('/');
			if (lastSlash > 0 && target.mkdir) {
				await target.mkdir(destPath.slice(0, lastSlash), { recursive: true });
			}
			await target.writeFile(destPath, text);
			hydratedFiles.push(entry.path);
		}

		return {
			ref: headSha,
			hydratedFiles,
			skippedFiles,
		};
	}

	async getHistory(
		owner: string,
		repo: string,
		branch: string,
		limit = 20,
	): Promise<GitHubCommitSummary[]> {
		return this.github.listCommits(owner, repo, branch, limit);
	}

	private async walkTree(
		source: SpaceFileTreeSource,
		currentAbsDir: string,
		currentRelDir: string,
		outFiles: Map<string, string>,
		skippedSecrets: string[],
	): Promise<void> {
		const entries = await source.readdir(currentAbsDir);
		for (const entry of entries) {
			if (isIgnoredSegment(entry)) {
				continue;
			}
			const absPath = joinPosix(currentAbsDir, entry);
			const relPath = currentRelDir ? `${currentRelDir}/${entry}` : entry;
			const stat = await source.stat(absPath);

			if (stat.type === 'directory') {
				await this.walkTree(source, absPath, relPath, outFiles, skippedSecrets);
				continue;
			}

			if (isForbiddenSecretFile(relPath)) {
				skippedSecrets.push(relPath);
				continue;
			}

			const content = await source.readFile(absPath);
			outFiles.set(relPath, content);
		}
	}
}
