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
	stripControlPlaneSecrets,
	type ComputeReservation,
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
 * Helios Modal Linux Sandbox Adapter (Workers-Safe HTTPS Fetch)
 *
 * Communicates over Bearer-authenticated HTTPS with
 * `infrastructure/modal/sandbox_gateway.py` (Modal Starter Plan: $0/mo + $30/mo
 * recurring compute credit).
 *
 * Security & Zero-Cost Invariants:
 * 1. Strictly requires `MODAL_VERIFIED_ZERO_SPEND=true` before enabling in FREE_ONLY.
 * 2. Enforces conservative monthly credit reservation (< $28 of $30 monthly credit).
 * 3. Enforces hard CPU, RAM, execution timeout, and idle timeout caps.
 * 4. Strips all control-plane secrets before forwarding env vars to sandboxes.
 */

export const MODAL_MONTHLY_CREDIT_USD = 30;
export const MODAL_DEFAULT_SAFETY_CAP_USD = 28;
export const MODAL_ALLOWED_PREVIEW_PORTS: ReadonlySet<number> = new Set([
	3000, 4173, 4321, 5173, 8000, 8080, 8787,
]);

// Conservative Modal Sandbox compute pricing (non-preemptible multiplier)
const MODAL_CPU_CORE_USD_PER_SEC = 0.00003936;
const MODAL_GIB_RAM_USD_PER_SEC = 0.00000666;
const MODAL_CONSERVATIVE_SAFETY_MULTIPLIER = 1.25;

const MIN_GATEWAY_SECRET_LENGTH = 24;
const DEFAULT_MAX_CPU = 2;
const DEFAULT_MAX_MEMORY_MIB = 2048;
const DEFAULT_MAX_TIMEOUT_SEC = 1800;
const DEFAULT_MAX_IDLE_TIMEOUT_SEC = 600;
const DEFAULT_IDLE_TIMEOUT_SEC = 180;
const DEFAULT_EXEC_TIMEOUT_SEC = 60;
const MAX_EXEC_TIMEOUT_SEC = 300;
const HELIOS_USER_AGENT = 'Helios-ControlPlane/1.0';

export interface ModalSandboxAdapterConfig {
	gatewayUrl: string;
	gatewaySecret: string;
	verifiedZeroSpend: boolean;
	workspaceSpendLimitUsd?: number;
	monthlyCreditCapUsd?: number;
	initialSpentCreditUsd?: number;
	defaultTimeoutSeconds?: number;
	defaultIdleTimeoutSeconds?: number;
	defaultExecTimeoutSeconds?: number;
	maxCpu?: number;
	maxMemoryMiB?: number;
	costPolicy?: CostPolicyConfig;
	fetchImpl?: typeof fetch;
	now?: () => Date;
}

interface ModalTrackedSession {
	session: SandboxSession;
	idleTimeoutSeconds: number;
	reservation: ComputeReservation;
	createdAtMs: number;
	lastActivityAtMs: number;
}

interface ModalHealthResponse {
	ok?: boolean;
	service?: string;
}

interface ModalCreateResponse {
	sandbox_id: string;
	status: string;
	workspace_dir: string;
	created_at: number;
	expires_at: number;
	idle_timeout_sec: number;
	cpu: number;
	memory_mib: number;
	tunnels?: Record<string, string>;
}

interface ModalInspectResponse {
	sandbox_id: string;
	status: string;
	exit_code: number | null;
	tunnels?: Record<string, string>;
}

interface ModalExecResponse {
	sandbox_id: string;
	exit_code: number;
	stdout: string;
	stderr: string;
	stdout_truncated: boolean;
	stderr_truncated: boolean;
	timed_out: boolean;
	duration_ms: number;
}

interface ModalReadFileResponse {
	path: string;
	encoding: 'utf-8' | 'base64';
	size_bytes: number;
	content: string;
}

interface ModalWriteFileResponse {
	path: string;
	size_bytes: number;
	written: boolean;
}

interface ModalListFilesResponse {
	root: string;
	count: number;
	entries: Array<{
		path: string;
		type: 'file' | 'directory';
		size_bytes: number;
	}>;
}

interface ModalGitResponse {
	operation: GitOperationRequest['operation'];
	exit_code: number;
	stdout: string;
	stderr: string;
	stdout_truncated: boolean;
	stderr_truncated: boolean;
}

interface ModalSnapshotResponse {
	sandbox_id: string;
	root: string;
	format: 'tar.gz';
	size_bytes: number;
	archive_base64: string;
}

interface ModalTunnelsResponse {
	sandbox_id: string;
	tunnels: Record<string, string>;
}

export function estimateModalComputeUsd(
	cpu: number,
	memoryMiB: number,
	durationSeconds: number,
): number {
	const gib = memoryMiB / 1024;
	const raw =
		(cpu * MODAL_CPU_CORE_USD_PER_SEC + gib * MODAL_GIB_RAM_USD_PER_SEC) *
		Math.max(1, durationSeconds);
	return Number((raw * MODAL_CONSERVATIVE_SAFETY_MULTIPLIER).toFixed(6));
}

export class ModalSandboxAdapter implements ExecutionProvider {
	readonly id = 'modal' as const;
	readonly capabilities: ExecutionProviderCapabilities;

	private readonly gatewayUrl: string;
	private readonly gatewaySecret: string;
	private readonly verifiedZeroSpend: boolean;
	private readonly workspaceSpendLimitUsd: number;
	private readonly monthlyCreditCapUsd: number;
	private readonly defaultTimeoutSeconds: number;
	private readonly defaultIdleTimeoutSeconds: number;
	private readonly defaultExecTimeoutSeconds: number;
	private readonly costPolicy: CostPolicyConfig;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => Date;

	private spentCreditUsd: number;
	private readonly sessions = new Map<string, ModalTrackedSession>();
	private readonly reservations = new Map<string, ComputeReservation>();

	constructor(config: ModalSandboxAdapterConfig) {
		this.gatewayUrl = config.gatewayUrl.trim().replace(/\/+$/, '');
		this.gatewaySecret = config.gatewaySecret.trim();
		this.verifiedZeroSpend = config.verifiedZeroSpend;
		this.workspaceSpendLimitUsd = config.workspaceSpendLimitUsd ?? 0;
		this.monthlyCreditCapUsd = config.monthlyCreditCapUsd ?? MODAL_DEFAULT_SAFETY_CAP_USD;
		this.spentCreditUsd = Math.max(0, config.initialSpentCreditUsd ?? 0);
		this.defaultTimeoutSeconds = Math.min(
			config.defaultTimeoutSeconds ?? 600,
			DEFAULT_MAX_TIMEOUT_SEC,
		);
		this.defaultIdleTimeoutSeconds = Math.min(
			config.defaultIdleTimeoutSeconds ?? DEFAULT_IDLE_TIMEOUT_SEC,
			DEFAULT_MAX_IDLE_TIMEOUT_SEC,
		);
		this.defaultExecTimeoutSeconds = Math.min(
			config.defaultExecTimeoutSeconds ?? DEFAULT_EXEC_TIMEOUT_SEC,
			MAX_EXEC_TIMEOUT_SEC,
		);
		this.costPolicy = config.costPolicy ?? DEFAULT_FREE_ONLY_COST_POLICY;
		this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.now = config.now ?? (() => new Date());

		const maxCpu = Math.min(config.maxCpu ?? DEFAULT_MAX_CPU, DEFAULT_MAX_CPU);
		const maxMemoryMiB = Math.min(
			config.maxMemoryMiB ?? DEFAULT_MAX_MEMORY_MIB,
			DEFAULT_MAX_MEMORY_MIB,
		);

		this.capabilities = {
			providerId: 'modal',
			displayName: 'Modal Linux Sandbox (Starter $30/mo Recurring Credit)',
			classification: 'permanent_recurring',
			platforms: ['linux'],
			modes: ['interactive_sandbox'],
			supportsInteractiveShell: true,
			supportsPreviewTunnels: true,
			supportsSnapshots: true,
			supportsGitOps: true,
			requiresPaymentMethod: true,
			requiresVerifiedZeroSpend: true,
			maxCpu,
			maxMemoryMiB,
			maxTimeoutSeconds: DEFAULT_MAX_TIMEOUT_SEC,
			maxIdleTimeoutSeconds: DEFAULT_MAX_IDLE_TIMEOUT_SEC,
		};
	}

	/**
	 * Checks whether Modal is eligible under the active cost policy.
	 * In FREE_ONLY mode:
	 *  - Requires MODAL_VERIFIED_ZERO_SPEND=true
	 *  - Requires Workspace Spend Limit = $0
	 *  - Requires conservative monthly credit cap strictly < $30 (and <= $28)
	 *  - Requires valid HTTPS gateway URL and >=24-char gateway secret
	 */
	isEligible(policy: CostPolicyConfig = this.costPolicy): ProviderEligibilityResult {
		if (!this.gatewayUrl) {
			return {
				eligible: false,
				reasonCode: 'MODAL_GATEWAY_URL_MISSING',
				reason: 'MODAL_SANDBOX_GATEWAY_URL is not configured.',
			};
		}

		if (!this.gatewayUrl.startsWith('https://')) {
			return {
				eligible: false,
				reasonCode: 'MODAL_GATEWAY_INSECURE_URL',
				reason: 'Modal sandbox gateway URL must use HTTPS.',
			};
		}

		if (this.gatewaySecret.length < MIN_GATEWAY_SECRET_LENGTH) {
			return {
				eligible: false,
				reasonCode: 'MODAL_GATEWAY_SECRET_INVALID',
				reason: `HELIOS_MODAL_GATEWAY_SECRET must be at least ${MIN_GATEWAY_SECRET_LENGTH} characters.`,
			};
		}

		if (policy.FREE_ONLY) {
			if (!this.verifiedZeroSpend) {
				return {
					eligible: false,
					reasonCode: 'MODAL_ZERO_SPEND_UNVERIFIED',
					reason:
						'Modal is disabled in FREE_ONLY until MODAL_VERIFIED_ZERO_SPEND=true confirms Workspace Spend Limit = $0 and Budget <= $28 in Modal Dashboard.',
				};
			}

			if (this.workspaceSpendLimitUsd > 0) {
				return {
					eligible: false,
					reasonCode: 'MODAL_SPEND_LIMIT_NON_ZERO',
					reason: `Modal Workspace Spend Limit must be $0 in FREE_ONLY (configured: $${this.workspaceSpendLimitUsd}).`,
				};
			}

			if (
				this.monthlyCreditCapUsd > MODAL_DEFAULT_SAFETY_CAP_USD ||
				this.monthlyCreditCapUsd >= MODAL_MONTHLY_CREDIT_USD
			) {
				return {
					eligible: false,
					reasonCode: 'MODAL_BUDGET_EXCEEDS_SAFETY_CAP',
					reason: `Modal monthly credit reservation cap must be <= $${MODAL_DEFAULT_SAFETY_CAP_USD} (under $30 recurring credit); configured: $${this.monthlyCreditCapUsd}.`,
				};
			}
		}

		return { eligible: true };
	}

	getRemainingCreditUsd(): number {
		const reserved = this.getActiveReservedCreditUsd();
		return Math.max(0, Number((this.monthlyCreditCapUsd - this.spentCreditUsd - reserved).toFixed(6)));
	}

	getSpentCreditUsd(): number {
		return Number(this.spentCreditUsd.toFixed(6));
	}

	getActiveReservedCreditUsd(): number {
		let total = 0;
		for (const reservation of this.reservations.values()) {
			if (reservation.status === 'reserved') {
				total += reservation.estimatedCreditUsd;
			}
		}
		return Number(total.toFixed(6));
	}

	getReservations(): ComputeReservation[] {
		return [...this.reservations.values()];
	}

	hasCapacityFor(cpu: number, memoryMiB: number, timeoutSeconds: number): boolean {
		const clampedCpu = Math.min(cpu, this.capabilities.maxCpu);
		const clampedMem = Math.min(memoryMiB, this.capabilities.maxMemoryMiB);
		const clampedTimeout = Math.min(timeoutSeconds, this.capabilities.maxTimeoutSeconds);
		const neededUsd = estimateModalComputeUsd(clampedCpu, clampedMem, clampedTimeout);
		return this.getRemainingCreditUsd() >= neededUsd;
	}

	async healthCheck(): Promise<ProviderHealthStatus> {
		const checkedAt = this.now().toISOString();
		const eligibility = this.isEligible(this.costPolicy);
		if (!eligibility.eligible) {
			return {
				providerId: this.id,
				healthy: false,
				enabled: false,
				reason: eligibility.reason,
				remainingCreditUsd: this.getRemainingCreditUsd(),
				checkedAt,
			};
		}

		try {
			const response = await this.fetchImpl(`${this.gatewayUrl}/health`, {
				method: 'GET',
				headers: {
					Accept: 'application/json',
					'User-Agent': HELIOS_USER_AGENT,
				},
			});
			if (!response.ok) {
				return {
					providerId: this.id,
					healthy: false,
					enabled: true,
					reason: `Modal gateway health endpoint returned HTTP ${response.status}.`,
					remainingCreditUsd: this.getRemainingCreditUsd(),
					checkedAt,
				};
			}
			const data = (await response.json()) as ModalHealthResponse;
			return {
				providerId: this.id,
				healthy: Boolean(data.ok),
				enabled: true,
				remainingCreditUsd: this.getRemainingCreditUsd(),
				checkedAt,
			};
		} catch (error) {
			return {
				providerId: this.id,
				healthy: false,
				enabled: true,
				reason: error instanceof Error ? error.message : 'Modal gateway health check failed.',
				remainingCreditUsd: this.getRemainingCreditUsd(),
				checkedAt,
			};
		}
	}

	async createWorkspace(options: CreateWorkspaceOptions): Promise<SandboxSession> {
		this.assertEligible();

		const cpu = Math.min(Math.max(0.25, options.spec.cpuLimit), this.capabilities.maxCpu);
		const memoryMiB = Math.min(
			Math.max(256, options.spec.memoryLimitMiB),
			this.capabilities.maxMemoryMiB,
		);
		const timeoutSeconds = Math.min(
			Math.max(30, options.spec.timeoutSeconds || this.defaultTimeoutSeconds),
			this.capabilities.maxTimeoutSeconds,
		);
		const idleTimeoutSeconds = Math.min(
			Math.max(30, options.idleTimeoutSeconds ?? this.defaultIdleTimeoutSeconds),
			this.capabilities.maxIdleTimeoutSeconds,
		);

		const previewPorts = options.previewPorts ?? [];
		const disallowedPorts = previewPorts.filter((p) => !MODAL_ALLOWED_PREVIEW_PORTS.has(p));
		if (disallowedPorts.length > 0) {
			throw new ExecutionProviderBlockedError(
				this.id,
				'MODAL_DISALLOWED_PREVIEW_PORT',
				`Disallowed Modal preview ports: ${disallowedPorts.join(', ')}`,
			);
		}

		const estimatedUsd = estimateModalComputeUsd(cpu, memoryMiB, timeoutSeconds);
		const remainingUsd = this.getRemainingCreditUsd();
		if (remainingUsd < estimatedUsd) {
			throw new ComputeBudgetExhaustedError(
				this.id,
				remainingUsd,
				estimatedUsd,
				'usd',
				`Modal conservative monthly credit cap ($${this.monthlyCreditCapUsd} of $30) exhausted. Remaining: $${remainingUsd.toFixed(4)}, required reservation: $${estimatedUsd.toFixed(4)}.`,
			);
		}

		const reservationId = `res_${crypto.randomUUID()}`;
		const reservation: ComputeReservation = {
			id: reservationId,
			providerId: this.id,
			estimatedCreditUsd: estimatedUsd,
			estimatedComputeSeconds: timeoutSeconds,
			reservedAt: this.now().toISOString(),
			status: 'reserved',
		};
		this.reservations.set(reservationId, reservation);

		const { sanitized: safeEnv } = stripControlPlaneSecrets(options.env);
		const blockNetwork =
			options.blockNetwork ?? options.spec.networkPolicy === 'offline';

		try {
			const payload = await this.requestJson<ModalCreateResponse>('/v1/sandboxes', {
				method: 'POST',
				body: JSON.stringify({
					cpu,
					memory_mib: memoryMiB,
					timeout_sec: timeoutSeconds,
					idle_timeout_sec: idleTimeoutSeconds,
					preview_ports: previewPorts,
					env: safeEnv,
					git_repo_url: options.gitRepoUrl ?? null,
					git_ref: options.gitRef ?? null,
					block_network: blockNetwork,
				}),
			});

			const nowMs = this.now().getTime();
			const startedAt = new Date(payload.created_at * 1000 || nowMs).toISOString();
			const expiresAt = new Date(
				payload.expires_at * 1000 || nowMs + timeoutSeconds * 1000,
			).toISOString();
			const firstTunnelUrl = payload.tunnels ? Object.values(payload.tunnels)[0] : undefined;

			const session: SandboxSession = {
				id: payload.sandbox_id,
				workspaceId: options.spec.id,
				projectId: options.spec.projectId,
				userId: options.spec.userId,
				providerId: this.id,
				externalSandboxId: payload.sandbox_id,
				status: 'ready',
				previewUrl: firstTunnelUrl,
				cpuLimit: payload.cpu,
				memoryLimitMiB: payload.memory_mib,
				timeoutSeconds,
				computeSecondsUsed: 0,
				estimatedCreditUsd: estimatedUsd,
				startedAt,
				lastActivityAt: startedAt,
				expiresAt,
			};

			reservation.sandboxId = payload.sandbox_id;
			this.sessions.set(payload.sandbox_id, {
				session,
				idleTimeoutSeconds,
				reservation,
				createdAtMs: nowMs,
				lastActivityAtMs: nowMs,
			});

			return session;
		} catch (error) {
			reservation.status = 'released';
			reservation.settledAt = this.now().toISOString();
			throw error;
		}
	}

	async inspectWorkspace(sandboxId: string): Promise<SandboxSession> {
		this.assertEligible();
		const payload = await this.requestJson<ModalInspectResponse>(
			`/v1/sandboxes/${encodeURIComponent(sandboxId)}`,
			{ method: 'GET' },
		);

		const nowIso = this.now().toISOString();
		const tracked = this.sessions.get(sandboxId);
		const firstTunnelUrl = payload.tunnels ? Object.values(payload.tunnels)[0] : undefined;
		const status = payload.status === 'running' ? 'ready' : 'terminated';

		if (tracked) {
			tracked.session = {
				...tracked.session,
				status,
				previewUrl: firstTunnelUrl ?? tracked.session.previewUrl,
				lastActivityAt: nowIso,
				terminatedAt: status === 'terminated' ? nowIso : tracked.session.terminatedAt,
			};
			if (status === 'terminated') {
				this.settleReservation(tracked);
			}
			return tracked.session;
		}

		return {
			id: sandboxId,
			workspaceId: sandboxId,
			projectId: 'external',
			userId: 'system',
			providerId: this.id,
			externalSandboxId: sandboxId,
			status,
			previewUrl: firstTunnelUrl,
			cpuLimit: 1,
			memoryLimitMiB: 1024,
			timeoutSeconds: this.defaultTimeoutSeconds,
			computeSecondsUsed: 0,
			estimatedCreditUsd: 0,
			startedAt: nowIso,
			lastActivityAt: nowIso,
		};
	}

	async exec(request: CommandExecutionRequest): Promise<CommandExecutionResult> {
		this.assertEligible();
		const startedAt = this.now().toISOString();
		const timeoutSec = Math.min(
			Math.max(1, request.timeoutSeconds || this.defaultExecTimeoutSeconds),
			MAX_EXEC_TIMEOUT_SEC,
		);
		const { sanitized: safeEnv } = stripControlPlaneSecrets(request.envOverrides);
		const cwd = request.cwd ?? '/workspace';

		const payload = await this.requestJson<ModalExecResponse>(
			`/v1/sandboxes/${encodeURIComponent(request.sandboxSessionId)}/exec`,
			{
				method: 'POST',
				body: JSON.stringify({
					command: request.command,
					cwd,
					timeout_sec: timeoutSec,
					env: safeEnv,
				}),
			},
		);

		this.touchSession(request.sandboxSessionId, payload.duration_ms / 1000);

		return {
			commandId: request.commandId,
			sandboxSessionId: request.sandboxSessionId,
			command: request.command,
			cwd,
			exitCode: payload.exit_code,
			stdout: payload.stdout,
			stderr: payload.stderr,
			timedOut: payload.timed_out,
			truncated: payload.stdout_truncated || payload.stderr_truncated,
			durationMs: payload.duration_ms,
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
		const payload = await this.requestJson<ModalReadFileResponse>(
			`/v1/sandboxes/${encodeURIComponent(sandboxId)}/files/read`,
			{
				method: 'POST',
				body: JSON.stringify({ path, encoding }),
			},
		);
		this.touchSession(sandboxId, 0);
		return {
			path: payload.path,
			encoding: payload.encoding,
			sizeBytes: payload.size_bytes,
			content: payload.content,
		};
	}

	async writeFile(
		sandboxId: string,
		path: string,
		content: string,
		encoding: 'utf-8' | 'base64' = 'utf-8',
	): Promise<WriteWorkspaceFileResult> {
		this.assertEligible();
		const payload = await this.requestJson<ModalWriteFileResponse>(
			`/v1/sandboxes/${encodeURIComponent(sandboxId)}/files/write`,
			{
				method: 'POST',
				body: JSON.stringify({ path, content, encoding }),
			},
		);
		this.touchSession(sandboxId, 0);
		return {
			path: payload.path,
			sizeBytes: payload.size_bytes,
			written: payload.written,
		};
	}

	async listFiles(
		sandboxId: string,
		path = '/workspace',
		options?: { maxDepth?: number; includeHidden?: boolean },
	): Promise<WorkspaceFileEntry[]> {
		this.assertEligible();
		const payload = await this.requestJson<ModalListFilesResponse>(
			`/v1/sandboxes/${encodeURIComponent(sandboxId)}/files/list`,
			{
				method: 'POST',
				body: JSON.stringify({
					path,
					max_depth: Math.min(Math.max(1, options?.maxDepth ?? 4), 10),
					include_hidden: options?.includeHidden ?? false,
				}),
			},
		);
		this.touchSession(sandboxId, 0);
		return payload.entries.map((entry) => ({
			path: entry.path,
			type: entry.type,
			sizeBytes: entry.size_bytes,
		}));
	}

	async git(sandboxId: string, request: GitOperationRequest): Promise<GitOperationResult> {
		this.assertEligible();
		const payload = await this.requestJson<ModalGitResponse>(
			`/v1/sandboxes/${encodeURIComponent(sandboxId)}/git`,
			{
				method: 'POST',
				body: JSON.stringify({
					operation: request.operation,
					repo_url: request.repoUrl ?? null,
					ref: request.ref ?? null,
					message: request.message ?? null,
					author_name: request.authorName ?? 'Helios Agent',
					author_email: request.authorEmail ?? 'helios-agent@users.noreply.github.com',
					remote: request.remote ?? 'origin',
					limit: request.limit ?? 20,
				}),
			},
		);
		this.touchSession(sandboxId, 0);
		return {
			operation: payload.operation,
			exitCode: payload.exit_code,
			stdout: payload.stdout,
			stderr: payload.stderr,
			stdoutTruncated: payload.stdout_truncated,
			stderrTruncated: payload.stderr_truncated,
		};
	}

	async createSnapshot(
		sandboxId: string,
		options?: { subpath?: string; includeGit?: boolean },
	): Promise<WorkspaceSnapshot> {
		this.assertEligible();
		const payload = await this.requestJson<ModalSnapshotResponse>(
			`/v1/sandboxes/${encodeURIComponent(sandboxId)}/snapshot`,
			{
				method: 'POST',
				body: JSON.stringify({
					subpath: options?.subpath ?? '/workspace',
					include_git: options?.includeGit ?? false,
				}),
			},
		);
		this.touchSession(sandboxId, 0);
		return {
			sandboxId: payload.sandbox_id,
			root: payload.root,
			format: payload.format,
			sizeBytes: payload.size_bytes,
			archiveBase64: payload.archive_base64,
			createdAt: this.now().toISOString(),
		};
	}

	async getPreviewTunnels(sandboxId: string): Promise<PreviewTunnel[]> {
		this.assertEligible();
		const payload = await this.requestJson<ModalTunnelsResponse>(
			`/v1/sandboxes/${encodeURIComponent(sandboxId)}/tunnels`,
			{ method: 'GET' },
		);
		this.touchSession(sandboxId, 0);
		const tunnels: PreviewTunnel[] = [];
		for (const [portKey, url] of Object.entries(payload.tunnels)) {
			const port = Number.parseInt(portKey, 10);
			if (!Number.isFinite(port)) continue;
			tunnels.push({
				port,
				url,
				protocol: url.startsWith('https://') ? 'https' : 'http',
			});
		}
		return tunnels;
	}

	async terminateWorkspace(sandboxId: string, _reason?: string): Promise<void> {
		this.assertEligible();
		await this.requestJson<{ sandbox_id: string; terminated: boolean }>(
			`/v1/sandboxes/${encodeURIComponent(sandboxId)}`,
			{ method: 'DELETE' },
		);
		const tracked = this.sessions.get(sandboxId);
		if (tracked) {
			tracked.session = {
				...tracked.session,
				status: 'terminated',
				terminatedAt: this.now().toISOString(),
			};
			this.settleReservation(tracked);
			this.sessions.delete(sandboxId);
		}
	}

	async terminateIdleWorkspaces(maxIdleSeconds?: number): Promise<string[]> {
		const nowMs = this.now().getTime();
		const terminated: string[] = [];

		for (const [sandboxId, tracked] of [...this.sessions.entries()]) {
			const thresholdSec = maxIdleSeconds ?? tracked.idleTimeoutSeconds;
			const idleSeconds = (nowMs - tracked.lastActivityAtMs) / 1000;
			if (idleSeconds >= thresholdSec) {
				await this.terminateWorkspace(sandboxId, 'idle_timeout');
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
				eligibility.reasonCode ?? 'MODAL_POLICY_BLOCKED',
				eligibility.reason ?? 'Modal sandbox adapter is blocked by active cost policy.',
			);
		}
	}

	private touchSession(sandboxId: string, addComputeSeconds: number): void {
		const tracked = this.sessions.get(sandboxId);
		if (!tracked) return;
		const nowMs = this.now().getTime();
		tracked.lastActivityAtMs = nowMs;
		tracked.session = {
			...tracked.session,
			computeSecondsUsed: tracked.session.computeSecondsUsed + Math.max(0, addComputeSeconds),
			lastActivityAt: new Date(nowMs).toISOString(),
		};
	}

	private settleReservation(tracked: ModalTrackedSession): void {
		if (tracked.reservation.status !== 'reserved') return;
		const nowMs = this.now().getTime();
		const wallSeconds = Math.max(1, (nowMs - tracked.createdAtMs) / 1000);
		const actualUsd = Math.min(
			tracked.reservation.estimatedCreditUsd,
			estimateModalComputeUsd(
				tracked.session.cpuLimit,
				tracked.session.memoryLimitMiB,
				wallSeconds,
			),
		);
		tracked.reservation.status = 'settled';
		tracked.reservation.actualCreditUsd = actualUsd;
		tracked.reservation.settledAt = new Date(nowMs).toISOString();
		this.spentCreditUsd = Number((this.spentCreditUsd + actualUsd).toFixed(6));
	}

	private async requestJson<T>(path: string, init: RequestInit): Promise<T> {
		const response = await this.fetchImpl(`${this.gatewayUrl}${path}`, {
			...init,
			headers: {
				Authorization: `Bearer ${this.gatewaySecret}`,
				'Content-Type': 'application/json',
				Accept: 'application/json',
				'User-Agent': HELIOS_USER_AGENT,
				...(init.headers as Record<string, string> | undefined),
			},
		});

		if (!response.ok) {
			let detail = `HTTP ${response.status}`;
			try {
				const errBody = (await response.json()) as { detail?: string; error?: string };
				if (errBody.detail) detail = `${detail}: ${errBody.detail}`;
				else if (errBody.error) detail = `${detail}: ${errBody.error}`;
			} catch {
				// Non-JSON error body
			}
			throw new Error(`Modal sandbox gateway error on ${path}: ${detail}`);
		}

		return (await response.json()) as T;
	}
}
