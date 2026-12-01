import {
	DEFAULT_FREE_ONLY_COST_POLICY,
	type CostPolicyConfig,
	type ExecutionProviderId,
	type ProjectType,
	type TaskState,
} from 'shared/helios';
import {
	GitHubActionsCiAdapter,
	type GitHubRunnerOs,
} from './adapters';
import { ModalSandboxAdapter } from './modal-adapter';
import type {
	ExecutionPlatform,
	ExecutionProvider,
} from './types';

/**
 * Helios Execution Router
 *
 * Selects eligible execution providers while strictly enforcing:
 * 1. FREE_ONLY policy (no E2B promotional credit by default, no unverified Modal,
 *    no paid runners).
 * 2. Platform honesty: NEVER runs Windows/macOS/iOS native builds on Linux
 *    sandboxes (refuses with clear remediation, e.g., GitHub Actions macOS CI
 *    with XcodeGen/Tuist for Swift/iOS).
 * 3. Compute budget reservations: transitions tasks cleanly to
 *    `WAITING_FOR_COMPUTE` when free compute allowances are exhausted instead
 *    of failing silently or upgrading to paid spend.
 */

export type ExecutionWorkloadKind =
	| 'interactive_dev'
	| 'build_test'
	| 'native_build'
	| 'ci_workflow'
	| 'browser_preview';

export interface ExecutionRoutingRequest {
	projectId: string;
	userId: string;
	taskId?: string;
	projectType: ProjectType;
	workloadKind: ExecutionWorkloadKind;
	targetPlatform?: ExecutionPlatform;
	requiresNativeToolchain?: boolean;
	estimatedComputeSeconds?: number;
	estimatedWallMinutes?: number;
	cpuLimit?: number;
	memoryLimitMiB?: number;
	isPrivateRepo?: boolean;
	preferredProviderId?: ExecutionProviderId;
}

export interface RejectedExecutionProvider {
	providerId: ExecutionProviderId;
	reasonCode: string;
	reason: string;
}

export interface ExecutionRoutingDecision {
	outcome: 'selected' | 'waiting_for_compute' | 'blocked';
	taskState: TaskState;
	providerId?: ExecutionProviderId;
	provider?: ExecutionProvider;
	reasonCode: string;
	explanation: string;
	rejectedProviders: RejectedExecutionProvider[];
	resumeHint?: string;
	evaluatedAt: string;
}

export interface ExecutionRouterConfig {
	costPolicy?: CostPolicyConfig;
	providers?: ExecutionProvider[];
	now?: () => Date;
}

function inferRequiredPlatform(request: ExecutionRoutingRequest): ExecutionPlatform {
	if (request.targetPlatform) {
		return request.targetPlatform;
	}
	if (request.workloadKind === 'browser_preview') {
		return 'browser';
	}
	if (request.projectType === 'swift_ios') {
		return 'macos';
	}
	if (
		(request.projectType === 'tauri' || request.projectType === 'electron') &&
		request.requiresNativeToolchain
	) {
		return 'macos';
	}
	return 'linux';
}

function isNonLinuxNativeBuild(
	request: ExecutionRoutingRequest,
	requiredPlatform: ExecutionPlatform,
): boolean {
	if (request.projectType === 'swift_ios') {
		return true;
	}
	if (requiredPlatform === 'macos' || requiredPlatform === 'windows') {
		return true;
	}
	return false;
}

function mapPlatformToGitHubOs(platform: ExecutionPlatform): GitHubRunnerOs {
	if (platform === 'macos') return 'macos';
	if (platform === 'windows') return 'windows';
	return 'ubuntu';
}

export class ExecutionRouter {
	private readonly providers = new Map<ExecutionProviderId, ExecutionProvider>();
	private readonly costPolicy: CostPolicyConfig;
	private readonly now: () => Date;

	constructor(config: ExecutionRouterConfig = {}) {
		this.costPolicy = config.costPolicy ?? DEFAULT_FREE_ONLY_COST_POLICY;
		this.now = config.now ?? (() => new Date());
		for (const provider of config.providers ?? []) {
			this.registerProvider(provider);
		}
	}

	registerProvider(provider: ExecutionProvider): void {
		this.providers.set(provider.id, provider);
	}

	getProvider(providerId: ExecutionProviderId): ExecutionProvider | undefined {
		return this.providers.get(providerId);
	}

	listProviders(): ExecutionProvider[] {
		return [...this.providers.values()];
	}

	route(request: ExecutionRoutingRequest): ExecutionRoutingDecision {
		const evaluatedAt = this.now().toISOString();
		const rejectedProviders: RejectedExecutionProvider[] = [];
		const requiredPlatform = inferRequiredPlatform(request);
		const needsNonLinuxNative = isNonLinuxNativeBuild(request, requiredPlatform);

		// Tier 1 browser preview does not require a remote sandbox
		if (request.workloadKind === 'browser_preview') {
			const frontendOnly =
				request.projectType === 'static' || request.projectType === 'react_vite';
			if (!frontendOnly) {
				return {
					outcome: 'blocked',
					taskState: 'FAILED',
					reasonCode: 'BROWSER_PREVIEW_UNSUPPORTED_PROJECT',
					explanation: `Project type '${request.projectType}' cannot run inside Tier 1 browser-only preview.`,
					rejectedProviders,
					evaluatedAt,
				};
			}
			return {
				outcome: 'selected',
				taskState: 'RUNNING',
				providerId: 'browser_preview',
				reasonCode: 'SELECTED_BROWSER_PREVIEW',
				explanation: 'Frontend-only static/Vite project routed to Tier 1 sandboxed browser preview.',
				rejectedProviders,
				evaluatedAt,
			};
		}

		// Candidate ordering based on workload & platform
		const defaultOrder: ExecutionProviderId[] =
			request.workloadKind === 'ci_workflow' || needsNonLinuxNative
				? ['github_actions', 'modal', 'local_wsl', 'e2b']
				: ['modal', 'local_wsl', 'e2b', 'github_actions'];

		const orderedIds: ExecutionProviderId[] = request.preferredProviderId
			? [
					request.preferredProviderId,
					...defaultOrder.filter((id) => id !== request.preferredProviderId),
				]
			: defaultOrder;

		let exhaustedBudgetProvider: {
			providerId: ExecutionProviderId;
			reason: string;
		} | null = null;

		for (const providerId of orderedIds) {
			const provider = this.providers.get(providerId);
			if (!provider) {
				continue;
			}

			// 1. Refuse Linux sandboxes for macOS/iOS/Windows native builds!
			if (needsNonLinuxNative && !provider.capabilities.platforms.includes(requiredPlatform)) {
				const reason =
					request.projectType === 'swift_ios'
						? `Provider '${providerId}' runs on [${provider.capabilities.platforms.join(', ')}] and cannot run Swift/iOS Xcode native builds. Use GitHub Actions macos-15 with XcodeGen or Tuist.`
						: `Provider '${providerId}' runs on [${provider.capabilities.platforms.join(', ')}] and cannot execute native '${requiredPlatform}' builds.`;
				rejectedProviders.push({
					providerId,
					reasonCode: 'UNSUPPORTED_NATIVE_PLATFORM',
					reason,
				});
				continue;
			}

			// 2. Refuse GitHub Actions for interactive dev shells!
			if (
				request.workloadKind === 'interactive_dev' &&
				!provider.capabilities.supportsInteractiveShell
			) {
				rejectedProviders.push({
					providerId,
					reasonCode: 'INTERACTIVE_SANDBOX_MISUSE_BLOCKED',
					reason: `Provider '${providerId}' does not support interactive shell sessions (CI workflows only).`,
				});
				continue;
			}

			// 3. Enforce FREE_ONLY & provider configuration eligibility
			const eligibility = provider.isEligible(this.costPolicy);
			if (!eligibility.eligible) {
				rejectedProviders.push({
					providerId,
					reasonCode: eligibility.reasonCode ?? 'PROVIDER_INELIGIBLE',
					reason: eligibility.reason ?? `Provider '${providerId}' is ineligible under active policy.`,
				});
				continue;
			}

			// 4. Verify compute allowance / conservative reservation capacity
			if (provider instanceof ModalSandboxAdapter) {
				const cpu = request.cpuLimit ?? 1;
				const mem = request.memoryLimitMiB ?? 1024;
				const timeoutSec = request.estimatedComputeSeconds ?? 600;
				if (!provider.hasCapacityFor(cpu, mem, timeoutSec)) {
					const reason = `Modal conservative monthly credit cap reached ($${provider.getRemainingCreditUsd().toFixed(4)} remaining under safety cap).`;
					rejectedProviders.push({
						providerId,
						reasonCode: 'COMPUTE_BUDGET_EXHAUSTED',
						reason,
					});
					exhaustedBudgetProvider = { providerId, reason };
					continue;
				}
			}

			if (provider instanceof GitHubActionsCiAdapter) {
				const runnerOs = mapPlatformToGitHubOs(requiredPlatform);
				const wallMinutes = request.estimatedWallMinutes ?? 10;
				const isPrivate = request.isPrivateRepo ?? true;
				if (!provider.hasCapacityFor(runnerOs, wallMinutes, isPrivate)) {
					const reason = `GitHub Actions private-repo monthly free minutes exhausted (${provider.getRemainingPrivateMinutes()} billed minutes remaining for ${runnerOs}).`;
					rejectedProviders.push({
						providerId,
						reasonCode: 'COMPUTE_BUDGET_EXHAUSTED',
						reason,
					});
					exhaustedBudgetProvider = { providerId, reason };
					continue;
				}
			}

			// Provider passed all checks!
			return {
				outcome: 'selected',
				taskState: 'RUNNING',
				providerId: provider.id,
				provider,
				reasonCode: 'EXECUTION_PROVIDER_SELECTED',
				explanation: `Selected '${provider.id}' (${provider.capabilities.displayName}) for ${request.projectType} (${request.workloadKind} on ${requiredPlatform}).`,
				rejectedProviders,
				evaluatedAt,
			};
		}

		// If an eligible provider existed but its free compute allowance was exhausted,
		// transition cleanly into WAITING_FOR_COMPUTE instead of failing or spending money!
		if (exhaustedBudgetProvider) {
			return {
				outcome: 'waiting_for_compute',
				taskState: 'WAITING_FOR_COMPUTE',
				reasonCode: 'COMPUTE_ALLOWANCE_EXHAUSTED',
				explanation: `Execution paused in WAITING_FOR_COMPUTE: ${exhaustedBudgetProvider.reason}`,
				rejectedProviders,
				resumeHint:
					exhaustedBudgetProvider.providerId === 'modal'
						? 'Wait for active sandboxes to terminate and settle reservations, or wait for the monthly Modal $30 recurring credit reset.'
						: 'Use a public repository (unlimited free standard runners) or wait for the monthly GitHub Actions 2,000-minute reset.',
				evaluatedAt,
			};
		}

		// Explicit platform refusal or zero eligible providers
		if (needsNonLinuxNative) {
			return {
				outcome: 'blocked',
				taskState: 'FAILED',
				reasonCode: 'NATIVE_PLATFORM_UNAVAILABLE',
				explanation:
					request.projectType === 'swift_ios'
						? 'Swift/iOS native builds cannot run on Linux sandboxes. Configure GitHubActionsCiAdapter to run XcodeGen/Tuist on standard macos-15 runners.'
						: `No eligible '${requiredPlatform}' execution provider available; Linux sandboxes cannot execute native '${requiredPlatform}' toolchains.`,
				rejectedProviders,
				evaluatedAt,
			};
		}

		return {
			outcome: 'blocked',
			taskState: 'FAILED',
			reasonCode: 'NO_ELIGIBLE_EXECUTION_PROVIDER',
			explanation:
				'No eligible zero-cost execution provider is configured and enabled under active FREE_ONLY policy.',
			rejectedProviders,
			evaluatedAt,
		};
	}
}
