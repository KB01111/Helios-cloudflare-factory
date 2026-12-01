import type {
	CommandExecutionRequest,
	CommandExecutionResult,
	CostPolicyConfig,
	ExecutionProviderId,
	FreeAllowanceClassification,
	SandboxSession,
	WorkspaceSpec,
} from 'shared/helios';

/**
 * Helios Execution Plane — Provider-Independent Types & ComputeSDK Seam
 *
 * Defines the provider-independent ExecutionProvider interface, hard secret
 * stripping rules, compute reservation contracts, and a Workers-safe
 * ComputeSDK-compatible adapter seam (without importing Node-only gRPC/daemon
 * packages into Cloudflare Workers).
 */

export type ExecutionPlatform = 'linux' | 'macos' | 'windows' | 'browser';

export type ExecutionMode = 'interactive_sandbox' | 'ci_workflow' | 'browser_sandbox';

/**
 * Control-plane secrets that must NEVER be forwarded into untrusted sandboxes.
 * Mirrors FORBIDDEN_SANDBOX_ENV_KEYS in infrastructure/modal/sandbox_gateway.py
 * plus additional Helios control-plane secret names.
 */
export const FORBIDDEN_SANDBOX_ENV_KEYS: ReadonlySet<string> = new Set([
	'HELIOS_MODAL_GATEWAY_SECRET',
	'MODAL_TOKEN_ID',
	'MODAL_TOKEN_SECRET',
	'CLOUDFLARE_API_TOKEN',
	'CLOUDFLARE_API_KEY',
	'CLOUDFLARE_ACCOUNT_ID',
	'GROQ_API_KEY',
	'OPENROUTER_API_KEY',
	'GOOGLE_AI_STUDIO_API_KEY',
	'GEMINI_API_KEY',
	'OPENAI_API_KEY',
	'ANTHROPIC_API_KEY',
	'NVIDIA_API_KEY',
	'E2B_API_KEY',
	'GITHUB_APP_PRIVATE_KEY',
	'GITHUB_WEBHOOK_SECRET',
	'GITHUB_TOKEN',
	'GH_TOKEN',
	'JWT_SECRET',
	'PREVIEW_SIGNING_SECRET',
	'SESSION_SECRET',
	'COOKIE_SECRET',
	'ENCRYPTION_KEY',
	'DATABASE_URL',
]);

/**
 * Short-lived scoped sandbox tokens explicitly permitted inside sandboxes
 * (e.g., to talk to Helios's scoped OpenAI-compatible router without holding
 * raw upstream provider API keys).
 */
export const ALLOWED_SCOPED_SANDBOX_TOKEN_KEYS: ReadonlySet<string> = new Set([
	'HELIOS_SANDBOX_TOKEN',
]);

const SENSITIVE_KEY_SUFFIX_PATTERN =
	/(_PRIVATE_KEY|_SECRET|_API_KEY|_ACCESS_KEY|_TOKEN|_PASSWORD|_CREDENTIAL)$/i;

export interface SanitizedEnvResult {
	sanitized: Record<string, string>;
	strippedKeys: string[];
}

/**
 * Strips all control-plane secrets and credential-shaped env vars before
 * forwarding environment variables to any untrusted sandbox or runner.
 */
export function stripControlPlaneSecrets(
	rawEnv: Record<string, string> | undefined,
): SanitizedEnvResult {
	const sanitized: Record<string, string> = {};
	const strippedKeys: string[] = [];
	if (!rawEnv) {
		return { sanitized, strippedKeys };
	}

	for (const [key, value] of Object.entries(rawEnv)) {
		const upper = key.toUpperCase();
		const isAllowedScoped = ALLOWED_SCOPED_SANDBOX_TOKEN_KEYS.has(upper);
		const isForbiddenExact = FORBIDDEN_SANDBOX_ENV_KEYS.has(upper);
		const isSensitiveSuffix = SENSITIVE_KEY_SUFFIX_PATTERN.test(upper);

		if (!isAllowedScoped && (isForbiddenExact || isSensitiveSuffix)) {
			strippedKeys.push(key);
			continue;
		}
		sanitized[key] = value;
	}

	return { sanitized, strippedKeys };
}

export interface ExecutionProviderCapabilities {
	providerId: ExecutionProviderId;
	displayName: string;
	classification: FreeAllowanceClassification;
	platforms: readonly ExecutionPlatform[];
	modes: readonly ExecutionMode[];
	supportsInteractiveShell: boolean;
	supportsPreviewTunnels: boolean;
	supportsSnapshots: boolean;
	supportsGitOps: boolean;
	requiresPaymentMethod: boolean;
	requiresVerifiedZeroSpend: boolean;
	maxCpu: number;
	maxMemoryMiB: number;
	maxTimeoutSeconds: number;
	maxIdleTimeoutSeconds: number;
}

export interface ProviderEligibilityResult {
	eligible: boolean;
	reasonCode?: string;
	reason?: string;
}

export interface ProviderHealthStatus {
	providerId: ExecutionProviderId;
	healthy: boolean;
	enabled: boolean;
	reason?: string;
	remainingCreditUsd?: number;
	remainingMinutes?: number;
	checkedAt: string;
}

export interface CreateWorkspaceOptions {
	spec: WorkspaceSpec;
	env?: Record<string, string>;
	previewPorts?: number[];
	gitRepoUrl?: string;
	gitRef?: string;
	idleTimeoutSeconds?: number;
	blockNetwork?: boolean;
}

export interface WorkspaceFileEntry {
	path: string;
	type: 'file' | 'directory';
	sizeBytes: number;
}

export interface ReadWorkspaceFileResult {
	path: string;
	encoding: 'utf-8' | 'base64';
	sizeBytes: number;
	content: string;
}

export interface WriteWorkspaceFileResult {
	path: string;
	sizeBytes: number;
	written: boolean;
}

export type GitOperationKind =
	| 'status'
	| 'diff'
	| 'log'
	| 'branch'
	| 'checkout'
	| 'commit'
	| 'clone'
	| 'pull'
	| 'push';

export interface GitOperationRequest {
	operation: GitOperationKind;
	repoUrl?: string;
	ref?: string;
	message?: string;
	authorName?: string;
	authorEmail?: string;
	remote?: string;
	limit?: number;
}

export interface GitOperationResult {
	operation: GitOperationKind;
	exitCode: number;
	stdout: string;
	stderr: string;
	stdoutTruncated: boolean;
	stderrTruncated: boolean;
}

export interface WorkspaceSnapshot {
	sandboxId: string;
	root: string;
	format: 'tar.gz';
	sizeBytes: number;
	archiveBase64: string;
	createdAt: string;
}

export interface PreviewTunnel {
	port: number;
	url: string;
	protocol: 'https' | 'http';
}

export interface ComputeReservation {
	id: string;
	providerId: ExecutionProviderId;
	sandboxId?: string;
	estimatedCreditUsd: number;
	estimatedComputeSeconds: number;
	reservedAt: string;
	settledAt?: string;
	actualCreditUsd?: number;
	status: 'reserved' | 'settled' | 'released';
}

/**
 * Typed error raised when an execution provider is blocked by FREE_ONLY or
 * zero-spend verification policy.
 */
export class ExecutionProviderBlockedError extends Error {
	readonly providerId: ExecutionProviderId;
	readonly reasonCode: string;

	constructor(providerId: ExecutionProviderId, reasonCode: string, message: string) {
		super(message);
		this.name = 'ExecutionProviderBlockedError';
		this.providerId = providerId;
		this.reasonCode = reasonCode;
	}
}

/**
 * Typed error raised when a provider's conservative free compute allowance is
 * exhausted, signaling the orchestration plane to enter WAITING_FOR_COMPUTE.
 */
export class ComputeBudgetExhaustedError extends Error {
	readonly providerId: ExecutionProviderId;
	readonly remainingBudget: number;
	readonly requiredBudget: number;
	readonly unit: 'usd' | 'minutes';

	constructor(
		providerId: ExecutionProviderId,
		remainingBudget: number,
		requiredBudget: number,
		unit: 'usd' | 'minutes',
		message: string,
	) {
		super(message);
		this.name = 'ComputeBudgetExhaustedError';
		this.providerId = providerId;
		this.remainingBudget = remainingBudget;
		this.requiredBudget = requiredBudget;
		this.unit = unit;
	}
}

/**
 * Typed error raised when a caller attempts to misuse a CI-only provider
 * (e.g., GitHub Actions) as an interactive sandbox runtime.
 */
export class ExecutionProviderMisuseError extends Error {
	readonly providerId: ExecutionProviderId;
	readonly operation: string;

	constructor(providerId: ExecutionProviderId, operation: string, message: string) {
		super(message);
		this.name = 'ExecutionProviderMisuseError';
		this.providerId = providerId;
		this.operation = operation;
	}
}

/**
 * Provider-independent Execution Plane contract.
 */
export interface ExecutionProvider {
	readonly id: ExecutionProviderId;
	readonly capabilities: ExecutionProviderCapabilities;

	isEligible(policy: CostPolicyConfig): ProviderEligibilityResult;
	healthCheck(): Promise<ProviderHealthStatus>;

	createWorkspace(options: CreateWorkspaceOptions): Promise<SandboxSession>;
	inspectWorkspace(sandboxId: string): Promise<SandboxSession>;

	exec(request: CommandExecutionRequest): Promise<CommandExecutionResult>;

	readFile(
		sandboxId: string,
		path: string,
		encoding?: 'utf-8' | 'base64',
	): Promise<ReadWorkspaceFileResult>;
	writeFile(
		sandboxId: string,
		path: string,
		content: string,
		encoding?: 'utf-8' | 'base64',
	): Promise<WriteWorkspaceFileResult>;
	listFiles(
		sandboxId: string,
		path?: string,
		options?: { maxDepth?: number; includeHidden?: boolean },
	): Promise<WorkspaceFileEntry[]>;

	git(sandboxId: string, request: GitOperationRequest): Promise<GitOperationResult>;
	createSnapshot(
		sandboxId: string,
		options?: { subpath?: string; includeGit?: boolean },
	): Promise<WorkspaceSnapshot>;
	getPreviewTunnels(sandboxId: string): Promise<PreviewTunnel[]>;

	terminateWorkspace(sandboxId: string, reason?: string): Promise<void>;
	terminateIdleWorkspaces(maxIdleSeconds?: number): Promise<string[]>;
}

// ============================================================================
// ComputeSDK-Compatible Adapter Seam (Workers-Safe)
// ============================================================================

export interface ComputeSdkCommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	durationMs: number;
}

export interface ComputeSdkFilesystemHandle {
	readFile(path: string): Promise<string>;
	writeFile(path: string, content: string): Promise<void>;
	readdir(path?: string): Promise<WorkspaceFileEntry[]>;
}

export interface ComputeSdkSandboxHandle {
	readonly sandboxId: string;
	readonly provider: ExecutionProviderId;
	readonly filesystem: ComputeSdkFilesystemHandle;
	runCommand(
		command: string,
		options?: { cwd?: string; timeoutSeconds?: number; env?: Record<string, string> },
	): Promise<ComputeSdkCommandResult>;
	getUrl(port: number): Promise<string | null>;
	destroy(): Promise<void>;
}

/**
 * Thin ComputeSDK-compatible facade wrapping any Helios ExecutionProvider.
 * Enables ComputeSDK-style ergonomic calls (`create`, `getById`, `runCommand`,
 * `filesystem`, `getUrl`, `destroy`) inside Cloudflare Workers without bundling
 * Node-only ComputeSDK/gRPC dependencies.
 */
export class ComputeSdkCompatibleAdapter {
	constructor(private readonly provider: ExecutionProvider) {}

	get providerId(): ExecutionProviderId {
		return this.provider.id;
	}

	async create(options: CreateWorkspaceOptions): Promise<ComputeSdkSandboxHandle> {
		const session = await this.provider.createWorkspace(options);
		const externalId = session.externalSandboxId ?? session.id;
		return this.wrapHandle(externalId);
	}

	async getById(sandboxId: string): Promise<ComputeSdkSandboxHandle> {
		const session = await this.provider.inspectWorkspace(sandboxId);
		const externalId = session.externalSandboxId ?? session.id;
		return this.wrapHandle(externalId);
	}

	private wrapHandle(sandboxId: string): ComputeSdkSandboxHandle {
		const provider = this.provider;
		return {
			sandboxId,
			provider: provider.id,
			filesystem: {
				readFile: async (path: string): Promise<string> => {
					const result = await provider.readFile(sandboxId, path, 'utf-8');
					return result.content;
				},
				writeFile: async (path: string, content: string): Promise<void> => {
					await provider.writeFile(sandboxId, path, content, 'utf-8');
				},
				readdir: async (path?: string): Promise<WorkspaceFileEntry[]> => {
					return provider.listFiles(sandboxId, path);
				},
			},
			runCommand: async (command, opts) => {
				const result = await provider.exec({
					commandId: `cmd_${crypto.randomUUID()}`,
					sandboxSessionId: sandboxId,
					command,
					cwd: opts?.cwd,
					timeoutSeconds: opts?.timeoutSeconds ?? 60,
					envOverrides: opts?.env,
				});
				return {
					exitCode: result.exitCode,
					stdout: result.stdout,
					stderr: result.stderr,
					durationMs: result.durationMs,
				};
			},
			getUrl: async (port: number): Promise<string | null> => {
				const tunnels = await provider.getPreviewTunnels(sandboxId);
				const match = tunnels.find((t) => t.port === port);
				return match?.url ?? null;
			},
			destroy: async (): Promise<void> => {
				await provider.terminateWorkspace(sandboxId, 'computesdk_destroy');
			},
		};
	}
}
