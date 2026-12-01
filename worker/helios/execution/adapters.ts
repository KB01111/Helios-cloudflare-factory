import {
	DEFAULT_FREE_ONLY_COST_POLICY,
	type CommandExecutionRequest,
	type CommandExecutionResult,
	type CostPolicyConfig,
	type SandboxSession,
} from 'shared/helios';
import {
	ComputeBudgetExhaustedError,
	ExecutionProviderBlockedError,
	ExecutionProviderMisuseError,
	stripControlPlaneSecrets,
	type CreateWorkspaceOptions,
	type ExecutionProvider,
	type ExecutionProviderCapabilities,
	type GitOperationRequest,
	type GitOperationResult,
	type PreviewTunnel,
	type ProviderEligibilityResult,
	type ProviderHealthStatus,
	type ReadWorkspaceFileResult,
	type WorkspaceFileEntry,
	type WorkspaceSnapshot,
	type WriteWorkspaceFileResult,
} from './types';

/**
 * Helios Secondary & Specialized Execution Adapters
 *
 * 1. E2BSandboxAdapter:
 *    - Classified as `promotional_credit` ($100 one-time credit, no monthly reset).
 *    - Strictly DISABLED by default in `FREE_ONLY` mode unless the operator
 *      explicitly opts into promotional credits (`allowPromotionalCredits: true`)
 *      or switches out of `FREE_ONLY`.
 *
 * 2. LocalWslRunnerAdapter:
 *    - Optional local developer runner (e.g., WSL2/Docker HTTP bridge).
 *    - Never required for cloud operation; disabled unless explicitly enabled.
 *
 * 3. GitHubActionsCiAdapter:
 *    - Legitimate repository CI/CD workflows (builds, tests, static previews,
 *      deployments, and iOS XcodeGen/Tuist macOS simulator builds).
 *    - Enforces standard free runners only (blocks larger paid runners).
 *    - Tracks private-repo billed minute multipliers (Linux 1x, Windows 2x,
 *      macOS 10x against the 2,000 min/mo Free cap = 200 wall-clock macOS min/mo).
 *    - EXPLICITLY rejects interactive/general-purpose sandbox misuse.
 */

const HELIOS_USER_AGENT = 'Helios-ControlPlane/1.0';

// ============================================================================
// 1. E2B Sandbox Adapter (Promotional Credit — Disabled by Default in FREE_ONLY)
// ============================================================================

export interface E2BSandboxAdapterConfig {
	apiKey?: string;
	apiBaseUrl?: string;
	costPolicy?: CostPolicyConfig;
	fetchImpl?: typeof fetch;
	now?: () => Date;
}

interface E2BTrackedSession {
	session: SandboxSession;
	lastActivityAtMs: number;
	idleTimeoutSeconds: number;
}

export class E2BSandboxAdapter implements ExecutionProvider {
	readonly id = 'e2b' as const;
	readonly capabilities: ExecutionProviderCapabilities = {
		providerId: 'e2b',
		displayName: 'E2B Linux Sandbox (Hobby One-Time $100 Promotional Credit)',
		classification: 'promotional_credit',
		platforms: ['linux'],
		modes: ['interactive_sandbox'],
		supportsInteractiveShell: true,
		supportsPreviewTunnels: true,
		supportsSnapshots: false,
		supportsGitOps: true,
		requiresPaymentMethod: false,
		requiresVerifiedZeroSpend: false,
		maxCpu: 8,
		maxMemoryMiB: 8192,
		maxTimeoutSeconds: 3600,
		maxIdleTimeoutSeconds: 600,
	};

	private readonly apiKey: string;
	private readonly apiBaseUrl: string;
	private readonly costPolicy: CostPolicyConfig;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => Date;
	private readonly sessions = new Map<string, E2BTrackedSession>();

	constructor(config: E2BSandboxAdapterConfig = {}) {
		this.apiKey = (config.apiKey ?? '').trim();
		this.apiBaseUrl = (config.apiBaseUrl ?? 'https://api.e2b.dev').replace(/\/+$/, '');
		this.costPolicy = config.costPolicy ?? DEFAULT_FREE_ONLY_COST_POLICY;
		this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.now = config.now ?? (() => new Date());
	}

	isEligible(policy: CostPolicyConfig = this.costPolicy): ProviderEligibilityResult {
		if (policy.FREE_ONLY && !policy.allowPromotionalCredits) {
			return {
				eligible: false,
				reasonCode: 'BLOCKED_NON_PERMANENT_ALLOWANCE',
				reason:
					'E2B is classified as promotional_credit ($100 one-time credit with no monthly reset) and is excluded by default in FREE_ONLY mode.',
			};
		}

		if (!this.apiKey) {
			return {
				eligible: false,
				reasonCode: 'E2B_API_KEY_MISSING',
				reason: 'E2B_API_KEY is not configured.',
			};
		}

		return { eligible: true };
	}

	async healthCheck(): Promise<ProviderHealthStatus> {
		const checkedAt = this.now().toISOString();
		const eligibility = this.isEligible(this.costPolicy);
		return {
			providerId: this.id,
			healthy: eligibility.eligible,
			enabled: eligibility.eligible,
			reason: eligibility.reason,
			checkedAt,
		};
	}

	async createWorkspace(options: CreateWorkspaceOptions): Promise<SandboxSession> {
		this.assertEligible();
		const timeoutSeconds = Math.min(options.spec.timeoutSeconds, this.capabilities.maxTimeoutSeconds);
		const { sanitized: safeEnv } = stripControlPlaneSecrets(options.env);

		const response = await this.fetchImpl(`${this.apiBaseUrl}/sandboxes`, {
			method: 'POST',
			headers: {
				'X-API-Key': this.apiKey,
				'Content-Type': 'application/json',
				'User-Agent': HELIOS_USER_AGENT,
			},
			body: JSON.stringify({
				templateID: options.spec.imageTag ?? 'base',
				timeout: timeoutSeconds,
				envVars: safeEnv,
			}),
		});

		if (!response.ok) {
			throw new Error(`E2B createWorkspace failed with HTTP ${response.status}.`);
		}

		const data = (await response.json()) as { sandboxID: string };
		const nowMs = this.now().getTime();
		const nowIso = new Date(nowMs).toISOString();
		const session: SandboxSession = {
			id: data.sandboxID,
			workspaceId: options.spec.id,
			projectId: options.spec.projectId,
			userId: options.spec.userId,
			providerId: this.id,
			externalSandboxId: data.sandboxID,
			status: 'ready',
			cpuLimit: Math.min(options.spec.cpuLimit, this.capabilities.maxCpu),
			memoryLimitMiB: Math.min(options.spec.memoryLimitMiB, this.capabilities.maxMemoryMiB),
			timeoutSeconds,
			computeSecondsUsed: 0,
			estimatedCreditUsd: 0,
			startedAt: nowIso,
			lastActivityAt: nowIso,
			expiresAt: new Date(nowMs + timeoutSeconds * 1000).toISOString(),
		};

		this.sessions.set(data.sandboxID, {
			session,
			lastActivityAtMs: nowMs,
			idleTimeoutSeconds: Math.min(
				options.idleTimeoutSeconds ?? 300,
				this.capabilities.maxIdleTimeoutSeconds,
			),
		});

		return session;
	}

	async inspectWorkspace(sandboxId: string): Promise<SandboxSession> {
		this.assertEligible();
		const tracked = this.sessions.get(sandboxId);
		if (!tracked) {
			throw new Error(`E2B sandbox '${sandboxId}' not found.`);
		}
		return tracked.session;
	}

	async exec(request: CommandExecutionRequest): Promise<CommandExecutionResult> {
		this.assertEligible();
		const startedAt = this.now().toISOString();
		const { sanitized: safeEnv } = stripControlPlaneSecrets(request.envOverrides);
		const response = await this.fetchImpl(
			`${this.apiBaseUrl}/sandboxes/${encodeURIComponent(request.sandboxSessionId)}/commands`,
			{
				method: 'POST',
				headers: {
					'X-API-Key': this.apiKey,
					'Content-Type': 'application/json',
					'User-Agent': HELIOS_USER_AGENT,
				},
				body: JSON.stringify({
					cmd: request.command,
					cwd: request.cwd ?? '/workspace',
					timeout: request.timeoutSeconds,
					envs: safeEnv,
				}),
			},
		);

		if (!response.ok) {
			throw new Error(`E2B exec failed with HTTP ${response.status}.`);
		}

		const data = (await response.json()) as {
			exitCode: number;
			stdout: string;
			stderr: string;
			durationMs?: number;
		};
		const tracked = this.sessions.get(request.sandboxSessionId);
		if (tracked) {
			tracked.lastActivityAtMs = this.now().getTime();
		}

		return {
			commandId: request.commandId,
			sandboxSessionId: request.sandboxSessionId,
			command: request.command,
			cwd: request.cwd ?? '/workspace',
			exitCode: data.exitCode,
			stdout: data.stdout,
			stderr: data.stderr,
			timedOut: false,
			truncated: false,
			durationMs: data.durationMs ?? 0,
			startedAt,
			completedAt: this.now().toISOString(),
		};
	}

	async readFile(
		sandboxId: string,
		path: string,
		encoding: 'utf-8' | 'base64' = 'utf-8',
	): Promise<ReadWorkspaceFileResult> {
		this.assertEligible();
		const res = await this.fetchImpl(
			`${this.apiBaseUrl}/sandboxes/${encodeURIComponent(sandboxId)}/files?path=${encodeURIComponent(path)}`,
			{
				headers: { 'X-API-Key': this.apiKey, 'User-Agent': HELIOS_USER_AGENT },
			},
		);
		if (!res.ok) throw new Error(`E2B readFile failed with HTTP ${res.status}.`);
		const content = await res.text();
		return { path, encoding, sizeBytes: new TextEncoder().encode(content).byteLength, content };
	}

	async writeFile(
		sandboxId: string,
		path: string,
		content: string,
		encoding: 'utf-8' | 'base64' = 'utf-8',
	): Promise<WriteWorkspaceFileResult> {
		this.assertEligible();
		const res = await this.fetchImpl(
			`${this.apiBaseUrl}/sandboxes/${encodeURIComponent(sandboxId)}/files?path=${encodeURIComponent(path)}`,
			{
				method: 'PUT',
				headers: {
					'X-API-Key': this.apiKey,
					'Content-Type': encoding === 'base64' ? 'application/octet-stream' : 'text/plain',
					'User-Agent': HELIOS_USER_AGENT,
				},
				body: content,
			},
		);
		if (!res.ok) throw new Error(`E2B writeFile failed with HTTP ${res.status}.`);
		return { path, sizeBytes: new TextEncoder().encode(content).byteLength, written: true };
	}

	async listFiles(sandboxId: string, path = '/workspace'): Promise<WorkspaceFileEntry[]> {
		this.assertEligible();
		const res = await this.exec({
			commandId: `ls_${crypto.randomUUID()}`,
			sandboxSessionId: sandboxId,
			command: `ls -1A ${JSON.stringify(path)}`,
			cwd: path,
			timeoutSeconds: 15,
		});
		return res.stdout
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean)
			.map((name) => ({
				path: `${path.replace(/\/+$/, '')}/${name}`,
				type: 'file' as const,
				sizeBytes: 0,
			}));
	}

	async git(sandboxId: string, request: GitOperationRequest): Promise<GitOperationResult> {
		this.assertEligible();
		const cmd = `git ${request.operation}`;
		const result = await this.exec({
			commandId: `git_${crypto.randomUUID()}`,
			sandboxSessionId: sandboxId,
			command: cmd,
			timeoutSeconds: 60,
		});
		return {
			operation: request.operation,
			exitCode: result.exitCode,
			stdout: result.stdout,
			stderr: result.stderr,
			stdoutTruncated: result.truncated,
			stderrTruncated: result.truncated,
		};
	}

	async createSnapshot(): Promise<WorkspaceSnapshot> {
		this.assertEligible();
		throw new Error('E2BSandboxAdapter does not support tar.gz snapshots.');
	}

	async getPreviewTunnels(sandboxId: string): Promise<PreviewTunnel[]> {
		this.assertEligible();
		const tracked = this.sessions.get(sandboxId);
		if (!tracked?.session.previewUrl) return [];
		return [{ port: 3000, url: tracked.session.previewUrl, protocol: 'https' }];
	}

	async terminateWorkspace(sandboxId: string): Promise<void> {
		this.assertEligible();
		await this.fetchImpl(
			`${this.apiBaseUrl}/sandboxes/${encodeURIComponent(sandboxId)}`,
			{
				method: 'DELETE',
				headers: { 'X-API-Key': this.apiKey, 'User-Agent': HELIOS_USER_AGENT },
			},
		);
		this.sessions.delete(sandboxId);
	}

	async terminateIdleWorkspaces(maxIdleSeconds?: number): Promise<string[]> {
		const nowMs = this.now().getTime();
		const terminated: string[] = [];
		for (const [sandboxId, tracked] of [...this.sessions.entries()]) {
			const threshold = maxIdleSeconds ?? tracked.idleTimeoutSeconds;
			if ((nowMs - tracked.lastActivityAtMs) / 1000 >= threshold) {
				await this.terminateWorkspace(sandboxId);
				terminated.push(sandboxId);
			}
		}
		return terminated;
	}

	private assertEligible(): void {
		const eligibility = this.isEligible(this.costPolicy);
		if (!eligibility.eligible) {
			throw new ExecutionProviderBlockedError(
				this.id,
				eligibility.reasonCode ?? 'BLOCKED_NON_PERMANENT_ALLOWANCE',
				eligibility.reason ?? 'E2B is disabled by active cost policy.',
			);
		}
	}
}

// ============================================================================
// 2. Local WSL2 / Dev Runner Adapter (Optional Local Only — Never Cloud Required)
// ============================================================================

export interface LocalWslRunnerAdapterConfig {
	enabled?: boolean;
	runnerUrl?: string;
	runnerToken?: string;
	fetchImpl?: typeof fetch;
	now?: () => Date;
}

export class LocalWslRunnerAdapter implements ExecutionProvider {
	readonly id = 'local_wsl' as const;
	readonly capabilities: ExecutionProviderCapabilities = {
		providerId: 'local_wsl',
		displayName: 'Local WSL2 Dev Runner (Optional Local Development Only)',
		classification: 'permanent_recurring',
		platforms: ['linux'],
		modes: ['interactive_sandbox'],
		supportsInteractiveShell: true,
		supportsPreviewTunnels: true,
		supportsSnapshots: true,
		supportsGitOps: true,
		requiresPaymentMethod: false,
		requiresVerifiedZeroSpend: false,
		maxCpu: 4,
		maxMemoryMiB: 4096,
		maxTimeoutSeconds: 1800,
		maxIdleTimeoutSeconds: 600,
	};

	private readonly enabled: boolean;
	private readonly runnerUrl: string;
	private readonly runnerToken: string;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => Date;
	private readonly sessions = new Map<string, { session: SandboxSession; lastActivityAtMs: number; idleTimeoutSeconds: number }>();

	constructor(config: LocalWslRunnerAdapterConfig = {}) {
		this.enabled = config.enabled ?? false;
		this.runnerUrl = (config.runnerUrl ?? '').trim().replace(/\/+$/, '');
		this.runnerToken = (config.runnerToken ?? '').trim();
		this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.now = config.now ?? (() => new Date());
	}

	isEligible(_policy?: CostPolicyConfig): ProviderEligibilityResult {
		if (!this.enabled || !this.runnerUrl) {
			return {
				eligible: false,
				reasonCode: 'LOCAL_WSL_DISABLED',
				reason:
					'Local WSL2 runner is optional for local development and is disabled (cloud operation does not require it).',
			};
		}

		const isLoopback =
			this.runnerUrl.startsWith('http://127.0.0.1') ||
			this.runnerUrl.startsWith('http://localhost');
		if (!isLoopback) {
			return {
				eligible: false,
				reasonCode: 'LOCAL_WSL_NON_LOOPBACK',
				reason: 'Local WSL2 runner must bind to loopback (127.0.0.1 or localhost).',
			};
		}

		return { eligible: true };
	}

	async healthCheck(): Promise<ProviderHealthStatus> {
		const checkedAt = this.now().toISOString();
		const eligibility = this.isEligible();
		if (!eligibility.eligible) {
			return {
				providerId: this.id,
				healthy: false,
				enabled: false,
				reason: eligibility.reason,
				checkedAt,
			};
		}
		try {
			const res = await this.fetchImpl(`${this.runnerUrl}/health`, { method: 'GET' });
			return {
				providerId: this.id,
				healthy: res.ok,
				enabled: true,
				checkedAt,
			};
		} catch (error) {
			return {
				providerId: this.id,
				healthy: false,
				enabled: true,
				reason: error instanceof Error ? error.message : 'Local runner unreachable.',
				checkedAt,
			};
		}
	}

	async createWorkspace(options: CreateWorkspaceOptions): Promise<SandboxSession> {
		this.assertEnabled();
		const { sanitized: safeEnv } = stripControlPlaneSecrets(options.env);
		const res = await this.requestJson<{ sandboxId: string; previewUrl?: string }>(
			'/v1/workspaces',
			{
				method: 'POST',
				body: JSON.stringify({
					workspaceId: options.spec.id,
					projectId: options.spec.projectId,
					env: safeEnv,
					timeoutSeconds: options.spec.timeoutSeconds,
				}),
			},
		);

		const nowMs = this.now().getTime();
		const nowIso = new Date(nowMs).toISOString();
		const session: SandboxSession = {
			id: res.sandboxId,
			workspaceId: options.spec.id,
			projectId: options.spec.projectId,
			userId: options.spec.userId,
			providerId: this.id,
			externalSandboxId: res.sandboxId,
			status: 'ready',
			previewUrl: res.previewUrl,
			cpuLimit: Math.min(options.spec.cpuLimit, this.capabilities.maxCpu),
			memoryLimitMiB: Math.min(options.spec.memoryLimitMiB, this.capabilities.maxMemoryMiB),
			timeoutSeconds: Math.min(options.spec.timeoutSeconds, this.capabilities.maxTimeoutSeconds),
			computeSecondsUsed: 0,
			estimatedCreditUsd: 0,
			startedAt: nowIso,
			lastActivityAt: nowIso,
		};

		this.sessions.set(res.sandboxId, {
			session,
			lastActivityAtMs: nowMs,
			idleTimeoutSeconds: options.idleTimeoutSeconds ?? 300,
		});
		return session;
	}

	async inspectWorkspace(sandboxId: string): Promise<SandboxSession> {
		this.assertEnabled();
		const tracked = this.sessions.get(sandboxId);
		if (!tracked) {
			throw new Error(`Local WSL workspace '${sandboxId}' not found.`);
		}
		return tracked.session;
	}

	async exec(request: CommandExecutionRequest): Promise<CommandExecutionResult> {
		this.assertEnabled();
		const startedAt = this.now().toISOString();
		const { sanitized: safeEnv } = stripControlPlaneSecrets(request.envOverrides);
		const data = await this.requestJson<{
			exitCode: number;
			stdout: string;
			stderr: string;
			timedOut?: boolean;
			durationMs: number;
		}>(`/v1/workspaces/${encodeURIComponent(request.sandboxSessionId)}/exec`, {
			method: 'POST',
			body: JSON.stringify({
				command: request.command,
				cwd: request.cwd ?? '/workspace',
				timeoutSeconds: request.timeoutSeconds,
				env: safeEnv,
			}),
		});
		const tracked = this.sessions.get(request.sandboxSessionId);
		if (tracked) tracked.lastActivityAtMs = this.now().getTime();

		return {
			commandId: request.commandId,
			sandboxSessionId: request.sandboxSessionId,
			command: request.command,
			cwd: request.cwd ?? '/workspace',
			exitCode: data.exitCode,
			stdout: data.stdout,
			stderr: data.stderr,
			timedOut: Boolean(data.timedOut),
			truncated: false,
			durationMs: data.durationMs,
			startedAt,
			completedAt: this.now().toISOString(),
		};
	}

	async readFile(
		sandboxId: string,
		path: string,
		encoding: 'utf-8' | 'base64' = 'utf-8',
	): Promise<ReadWorkspaceFileResult> {
		this.assertEnabled();
		return this.requestJson<ReadWorkspaceFileResult>(
			`/v1/workspaces/${encodeURIComponent(sandboxId)}/files/read`,
			{ method: 'POST', body: JSON.stringify({ path, encoding }) },
		);
	}

	async writeFile(
		sandboxId: string,
		path: string,
		content: string,
		encoding: 'utf-8' | 'base64' = 'utf-8',
	): Promise<WriteWorkspaceFileResult> {
		this.assertEnabled();
		return this.requestJson<WriteWorkspaceFileResult>(
			`/v1/workspaces/${encodeURIComponent(sandboxId)}/files/write`,
			{ method: 'POST', body: JSON.stringify({ path, content, encoding }) },
		);
	}

	async listFiles(
		sandboxId: string,
		path = '/workspace',
		options?: { maxDepth?: number; includeHidden?: boolean },
	): Promise<WorkspaceFileEntry[]> {
		this.assertEnabled();
		const res = await this.requestJson<{ entries: WorkspaceFileEntry[] }>(
			`/v1/workspaces/${encodeURIComponent(sandboxId)}/files/list`,
			{ method: 'POST', body: JSON.stringify({ path, ...options }) },
		);
		return res.entries;
	}

	async git(sandboxId: string, request: GitOperationRequest): Promise<GitOperationResult> {
		this.assertEnabled();
		return this.requestJson<GitOperationResult>(
			`/v1/workspaces/${encodeURIComponent(sandboxId)}/git`,
			{ method: 'POST', body: JSON.stringify(request) },
		);
	}

	async createSnapshot(
		sandboxId: string,
		options?: { subpath?: string; includeGit?: boolean },
	): Promise<WorkspaceSnapshot> {
		this.assertEnabled();
		return this.requestJson<WorkspaceSnapshot>(
			`/v1/workspaces/${encodeURIComponent(sandboxId)}/snapshot`,
			{ method: 'POST', body: JSON.stringify(options ?? {}) },
		);
	}

	async getPreviewTunnels(sandboxId: string): Promise<PreviewTunnel[]> {
		this.assertEnabled();
		const res = await this.requestJson<{ tunnels: PreviewTunnel[] }>(
			`/v1/workspaces/${encodeURIComponent(sandboxId)}/tunnels`,
			{ method: 'GET' },
		);
		return res.tunnels;
	}

	async terminateWorkspace(sandboxId: string): Promise<void> {
		this.assertEnabled();
		await this.requestJson<{ terminated: boolean }>(
			`/v1/workspaces/${encodeURIComponent(sandboxId)}`,
			{ method: 'DELETE' },
		);
		this.sessions.delete(sandboxId);
	}

	async terminateIdleWorkspaces(maxIdleSeconds?: number): Promise<string[]> {
		const nowMs = this.now().getTime();
		const terminated: string[] = [];
		for (const [sandboxId, tracked] of [...this.sessions.entries()]) {
			const threshold = maxIdleSeconds ?? tracked.idleTimeoutSeconds;
			if ((nowMs - tracked.lastActivityAtMs) / 1000 >= threshold) {
				await this.terminateWorkspace(sandboxId);
				terminated.push(sandboxId);
			}
		}
		return terminated;
	}

	private assertEnabled(): void {
		const eligibility = this.isEligible();
		if (!eligibility.eligible) {
			throw new ExecutionProviderBlockedError(
				this.id,
				eligibility.reasonCode ?? 'LOCAL_WSL_DISABLED',
				eligibility.reason ?? 'Local WSL runner is disabled.',
			);
		}
	}

	private async requestJson<T>(path: string, init: RequestInit): Promise<T> {
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			Accept: 'application/json',
			...(this.runnerToken ? { Authorization: `Bearer ${this.runnerToken}` } : {}),
		};
		const res = await this.fetchImpl(`${this.runnerUrl}${path}`, {
			...init,
			headers,
		});
		if (!res.ok) {
			throw new Error(`Local WSL runner HTTP ${res.status} on ${path}.`);
		}
		return (await res.json()) as T;
	}
}

// ============================================================================
// 3. GitHub Actions CI Adapter (Legitimate CI/Builds/iOS Only — No Sandbox Misuse)
// ============================================================================

export type GitHubRunnerOs = 'ubuntu' | 'windows' | 'macos';

export const GITHUB_PRIVATE_MINUTES_MONTHLY_FREE_CAP = 2000;

export const GITHUB_RUNNER_MULTIPLIERS: Readonly<Record<GitHubRunnerOs, number>> = {
	ubuntu: 1,
	windows: 2,
	macos: 10,
};

export const ALLOWED_STANDARD_GITHUB_RUNNERS: ReadonlySet<string> = new Set([
	'ubuntu-latest',
	'ubuntu-24.04',
	'ubuntu-22.04',
	'windows-latest',
	'windows-2022',
	'macos-latest',
	'macos-15',
	'macos-14',
]);

export type LegitimateCiPurpose =
	| 'ci_build_test'
	| 'static_preview_build'
	| 'deploy_workflow'
	| 'ios_xcodegen_build'
	| 'ios_tuist_build'
	| 'ios_spm_build';

export interface GitHubCiDispatchRequest {
	owner: string;
	repo: string;
	workflowId: string;
	ref: string;
	purpose: LegitimateCiPurpose;
	runnerLabel: string;
	isPrivateRepo: boolean;
	estimatedWallMinutes: number;
	inputs?: Record<string, string>;
}

export interface IosCiDispatchRequest {
	owner: string;
	repo: string;
	ref: string;
	generator: 'xcodegen' | 'tuist' | 'spm';
	scheme?: string;
	isPrivateRepo: boolean;
	estimatedWallMinutes?: number;
	workflowId?: string;
}

export interface GitHubCiDispatchResult {
	dispatched: boolean;
	owner: string;
	repo: string;
	workflowId: string;
	ref: string;
	runnerOs: GitHubRunnerOs;
	runnerLabel: string;
	billedMinutesMultiplier: number;
	estimatedBilledMinutes: number;
	remainingPrivateMinutes: number;
	warnings: string[];
	dispatchedAt: string;
}

export interface GitHubActionsCiAdapterConfig {
	token?: string;
	apiBaseUrl?: string;
	monthlyPrivateMinutesCap?: number;
	initialUsedPrivateMinutes?: number;
	costPolicy?: CostPolicyConfig;
	fetchImpl?: typeof fetch;
	now?: () => Date;
}

export function inferRunnerOs(runnerLabel: string): GitHubRunnerOs {
	const lower = runnerLabel.toLowerCase();
	if (lower.startsWith('macos')) return 'macos';
	if (lower.startsWith('windows')) return 'windows';
	return 'ubuntu';
}

export function calculateBilledMinutes(
	runnerOs: GitHubRunnerOs,
	wallMinutes: number,
	isPrivateRepo: boolean,
): { multiplier: number; billedMinutes: number } {
	const multiplier = GITHUB_RUNNER_MULTIPLIERS[runnerOs];
	if (!isPrivateRepo) {
		// Public repositories receive free unlimited standard runners
		return { multiplier: 0, billedMinutes: 0 };
	}
	const roundedWall = Math.max(1, Math.ceil(wallMinutes));
	return { multiplier, billedMinutes: roundedWall * multiplier };
}

export class GitHubActionsCiAdapter implements ExecutionProvider {
	readonly id = 'github_actions' as const;
	readonly capabilities: ExecutionProviderCapabilities = {
		providerId: 'github_actions',
		displayName: 'GitHub Actions CI (Standard Free Runners Only)',
		classification: 'permanent_recurring',
		platforms: ['linux', 'macos', 'windows'],
		modes: ['ci_workflow'],
		supportsInteractiveShell: false,
		supportsPreviewTunnels: false,
		supportsSnapshots: false,
		supportsGitOps: false,
		requiresPaymentMethod: false,
		requiresVerifiedZeroSpend: false,
		maxCpu: 4,
		maxMemoryMiB: 16384,
		maxTimeoutSeconds: 3600,
		maxIdleTimeoutSeconds: 0,
	};

	private readonly token: string;
	private readonly apiBaseUrl: string;
	private readonly monthlyPrivateMinutesCap: number;
	private usedPrivateMinutes: number;
	private readonly costPolicy: CostPolicyConfig;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => Date;

	constructor(config: GitHubActionsCiAdapterConfig = {}) {
		this.token = (config.token ?? '').trim();
		this.apiBaseUrl = (config.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
		this.monthlyPrivateMinutesCap =
			config.monthlyPrivateMinutesCap ?? GITHUB_PRIVATE_MINUTES_MONTHLY_FREE_CAP;
		this.usedPrivateMinutes = Math.max(0, config.initialUsedPrivateMinutes ?? 0);
		this.costPolicy = config.costPolicy ?? DEFAULT_FREE_ONLY_COST_POLICY;
		this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.now = config.now ?? (() => new Date());
	}

	isEligible(_policy: CostPolicyConfig = this.costPolicy): ProviderEligibilityResult {
		if (!this.token) {
			return {
				eligible: false,
				reasonCode: 'GITHUB_ACTIONS_TOKEN_MISSING',
				reason: 'GitHub token or App installation token is required to dispatch workflows.',
			};
		}
		return { eligible: true };
	}

	getRemainingPrivateMinutes(): number {
		return Math.max(0, this.monthlyPrivateMinutesCap - this.usedPrivateMinutes);
	}

	getUsedPrivateMinutes(): number {
		return this.usedPrivateMinutes;
	}

	hasCapacityFor(runnerOs: GitHubRunnerOs, wallMinutes: number, isPrivateRepo: boolean): boolean {
		if (!isPrivateRepo) return true;
		const { billedMinutes } = calculateBilledMinutes(runnerOs, wallMinutes, true);
		return this.getRemainingPrivateMinutes() >= billedMinutes;
	}

	async healthCheck(): Promise<ProviderHealthStatus> {
		const checkedAt = this.now().toISOString();
		const eligibility = this.isEligible(this.costPolicy);
		return {
			providerId: this.id,
			healthy: eligibility.eligible,
			enabled: eligibility.eligible,
			reason: eligibility.reason,
			remainingMinutes: this.getRemainingPrivateMinutes(),
			checkedAt,
		};
	}

	/**
	 * Dispatches a legitimate repository CI/CD workflow (build, test, static preview,
	 * deploy, or iOS XcodeGen/Tuist macOS simulator build).
	 */
	async dispatchWorkflow(request: GitHubCiDispatchRequest): Promise<GitHubCiDispatchResult> {
		const eligibility = this.isEligible(this.costPolicy);
		if (!eligibility.eligible) {
			throw new ExecutionProviderBlockedError(
				this.id,
				eligibility.reasonCode ?? 'GITHUB_ACTIONS_UNAVAILABLE',
				eligibility.reason ?? 'GitHub Actions adapter is not configured.',
			);
		}

		// Block paid larger runners in FREE_ONLY
		if (
			this.costPolicy.FREE_ONLY &&
			!ALLOWED_STANDARD_GITHUB_RUNNERS.has(request.runnerLabel.toLowerCase())
		) {
			throw new ExecutionProviderBlockedError(
				this.id,
				'GITHUB_PAID_LARGER_RUNNER_BLOCKED',
				`Runner '${request.runnerLabel}' is not a standard free GitHub runner (larger runners are billed even on public repositories). Allowed: ${[...ALLOWED_STANDARD_GITHUB_RUNNERS].join(', ')}`,
			);
		}

		const runnerOs = inferRunnerOs(request.runnerLabel);
		const { multiplier, billedMinutes } = calculateBilledMinutes(
			runnerOs,
			request.estimatedWallMinutes,
			request.isPrivateRepo,
		);

		const remainingBefore = this.getRemainingPrivateMinutes();
		if (request.isPrivateRepo && billedMinutes > remainingBefore) {
			throw new ComputeBudgetExhaustedError(
				this.id,
				remainingBefore,
				billedMinutes,
				'minutes',
				`GitHub Actions private-repo free cap (${this.monthlyPrivateMinutesCap} billed min/mo) exceeded. Runner ${request.runnerLabel} (${multiplier}x multiplier) needs ${billedMinutes} billed minutes, but only ${remainingBefore} remain.`,
			);
		}

		const warnings: string[] = [];
		if (request.isPrivateRepo && runnerOs === 'macos') {
			warnings.push(
				`Private repo macOS runner applies a 10x billing multiplier (${Math.ceil(request.estimatedWallMinutes)} wall-min = ${billedMinutes} billed min of ${this.monthlyPrivateMinutesCap} monthly cap; max 200 wall-min/month).`,
			);
		}

		const { sanitized: safeInputs } = stripControlPlaneSecrets(request.inputs);

		const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(request.owner)}/${encodeURIComponent(request.repo)}/actions/workflows/${encodeURIComponent(request.workflowId)}/dispatches`;
		const response = await this.fetchImpl(url, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${this.token}`,
				Accept: 'application/vnd.github+json',
				'X-GitHub-Api-Version': '2022-11-28',
				'Content-Type': 'application/json',
				'User-Agent': HELIOS_USER_AGENT,
			},
			body: JSON.stringify({
				ref: request.ref,
				inputs: safeInputs,
			}),
		});

		if (!response.ok) {
			throw new Error(
				`GitHub Actions workflow_dispatch failed (HTTP ${response.status}) for ${request.owner}/${request.repo}/${request.workflowId}.`,
			);
		}

		if (request.isPrivateRepo) {
			this.usedPrivateMinutes += billedMinutes;
		}

		return {
			dispatched: true,
			owner: request.owner,
			repo: request.repo,
			workflowId: request.workflowId,
			ref: request.ref,
			runnerOs,
			runnerLabel: request.runnerLabel,
			billedMinutesMultiplier: multiplier,
			estimatedBilledMinutes: billedMinutes,
			remainingPrivateMinutes: this.getRemainingPrivateMinutes(),
			warnings,
			dispatchedAt: this.now().toISOString(),
		};
	}

	/**
	 * Specialized helper for iOS XcodeGen/Tuist/SPM unsigned simulator builds on
	 * standard free `macos-15` runners without touching fragile raw `.pbxproj` files.
	 */
	async dispatchIosXcodeGenWorkflow(
		request: IosCiDispatchRequest,
	): Promise<GitHubCiDispatchResult> {
		const purposeMap: Record<IosCiDispatchRequest['generator'], LegitimateCiPurpose> = {
			xcodegen: 'ios_xcodegen_build',
			tuist: 'ios_tuist_build',
			spm: 'ios_spm_build',
		};

		return this.dispatchWorkflow({
			owner: request.owner,
			repo: request.repo,
			workflowId: request.workflowId ?? 'ios-xcodegen.yml',
			ref: request.ref,
			purpose: purposeMap[request.generator],
			runnerLabel: 'macos-15',
			isPrivateRepo: request.isPrivateRepo,
			estimatedWallMinutes: request.estimatedWallMinutes ?? 8,
			inputs: {
				generator: request.generator,
				...(request.scheme ? { scheme: request.scheme } : {}),
			},
		});
	}

	// ------------------------------------------------------------------------
	// Explicit Rejection of Interactive / General-Purpose Runtime Misuse
	// ------------------------------------------------------------------------

	private rejectInteractiveMisuse(operation: string): never {
		throw new ExecutionProviderMisuseError(
			this.id,
			operation,
			`GitHubActionsCiAdapter strictly forbids interactive or general-purpose sandbox runtime misuse ('${operation}'). Use ModalSandboxAdapter for interactive development sandboxes and GitHubActionsCiAdapter exclusively for legitimate repository CI/build/test/deploy workflows.`,
		);
	}

	async createWorkspace(_options: CreateWorkspaceOptions): Promise<SandboxSession> {
		this.rejectInteractiveMisuse('createWorkspace');
	}

	async inspectWorkspace(_sandboxId: string): Promise<SandboxSession> {
		this.rejectInteractiveMisuse('inspectWorkspace');
	}

	async exec(_request: CommandExecutionRequest): Promise<CommandExecutionResult> {
		this.rejectInteractiveMisuse('exec');
	}

	async readFile(_sandboxId: string, _path: string): Promise<ReadWorkspaceFileResult> {
		this.rejectInteractiveMisuse('readFile');
	}

	async writeFile(
		_sandboxId: string,
		_path: string,
		_content: string,
	): Promise<WriteWorkspaceFileResult> {
		this.rejectInteractiveMisuse('writeFile');
	}

	async listFiles(_sandboxId: string): Promise<WorkspaceFileEntry[]> {
		this.rejectInteractiveMisuse('listFiles');
	}

	async git(_sandboxId: string, _request: GitOperationRequest): Promise<GitOperationResult> {
		this.rejectInteractiveMisuse('git');
	}

	async createSnapshot(_sandboxId: string): Promise<WorkspaceSnapshot> {
		this.rejectInteractiveMisuse('createSnapshot');
	}

	async getPreviewTunnels(_sandboxId: string): Promise<PreviewTunnel[]> {
		this.rejectInteractiveMisuse('getPreviewTunnels');
	}

	async terminateWorkspace(_sandboxId: string): Promise<void> {
		this.rejectInteractiveMisuse('terminateWorkspace');
	}

	async terminateIdleWorkspaces(): Promise<string[]> {
		return [];
	}
}
