/**
 * Helios Server-Side Zero-Cost Policy Engine
 *
 * Enforces `FREE_ONLY=true`, `ALLOW_PAID_MODELS=false`, `ALLOW_PAID_FALLBACK=false`,
 * `ALLOW_AUTOMATIC_UPGRADES=false`, and `MAX_OUT_OF_POCKET_SPEND_USD=0` across
 * every inference, sandbox, browser, CI, storage, and deployment operation.
 *
 * Fail-closed guarantees:
 * - Unknown providers, unknown pricing classifications, or unverifiable billing
 *   are always rejected in `FREE_ONLY`.
 * - Promotional / one-time trial providers (e.g., E2B $100 trial) are rejected
 *   in `FREE_ONLY`.
 * - All 9 paid-only Workers AI frontier models and all non-`:free` OpenRouter
 *   models are rejected.
 * - Global and per-provider kill switches take immediate precedence.
 * - Live provider-reported usage snapshots are stored and reported strictly
 *   separately from local estimates.
 */

import {
	CostEvaluationDecisionSchema,
	CostEvaluationRequestSchema,
	CostPolicyConfigSchema,
	DEFAULT_FREE_ONLY_COST_POLICY,
	KillSwitchStateSchema,
	UsageSnapshotSchema,
	type CostDecisionReasonCode,
	type CostEvaluationDecision,
	type CostEvaluationRequest,
	type CostPolicyConfig,
	type KillSwitchState,
	type ProviderKillSwitch,
	type UsageSnapshot,
	type UsageSource,
	type UsageWindow,
} from '../../../shared/helios/cost-policy';
import {
	getProviderAllowanceSpec,
	isEeaUkChRegion,
	isFreeEligibleWorkersAiModel,
	isOpenRouterFreeModel,
	isPaidOnlyWorkersAiModel,
	normalizeProviderId,
} from './catalog';

export interface CostEvaluationContext {
	/** Explicitly marks a custom/local endpoint as verified $0 billing. */
	verifiedZeroCostEndpoint?: boolean;
	/** Whether Modal Workspace Spend Limit = $0 has been operator-verified. */
	modalVerifiedZeroSpend?: boolean;
	/** Whether the target provider/model trains on free inputs. */
	trainsOnFreeInputs?: boolean;
	/** True when the request targets a user in EEA, UK, or Switzerland. */
	isEeaOrUkOrCh?: boolean;
	/** Whether local/DO quota tracking has already flagged quota exhaustion. */
	quotaExhausted?: boolean;
	/** Current accumulated out-of-pocket spend in USD for the billing period. */
	accumulatedOutOfPocketUsd?: number;
	/** Optional clock override for deterministic tests. */
	nowMs?: number;
}

export interface UsageSummaryBySource {
	liveReported: UsageSnapshot[];
	localEstimates: UsageSnapshot[];
	hasAuthoritativeLiveReport: boolean;
	liveEstimatedOutOfPocketUsd: number;
	localEstimatedOutOfPocketUsd: number;
	totalEstimatedOutOfPocketUsd: number;
}

export interface CostPolicyEngineOptions {
	policy?: Partial<CostPolicyConfig>;
	killSwitch?: KillSwitchState;
	/** Optional Modal zero-spend verification default (mirrors MODAL_VERIFIED_ZERO_SPEND). */
	modalVerifiedZeroSpend?: boolean;
	/** Optional clock injection for deterministic testing. */
	now?: () => number;
	/** Maximum snapshots retained in memory per source to keep DO/isolate RAM bounded. */
	maxSnapshotsPerSource?: number;
}

function parseEnvBoolean(value: unknown, fallback: boolean): boolean {
	if (typeof value === 'boolean') return value;
	if (typeof value === 'string') {
		const normalized = value.trim().toLowerCase();
		if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
		if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
	}
	return fallback;
}

function parseEnvNumber(value: unknown, fallback: number): number {
	if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
		return value;
	}
	if (typeof value === 'string' && value.trim().length > 0) {
		const parsed = Number(value.trim());
		if (Number.isFinite(parsed) && parsed >= 0) {
			return parsed;
		}
	}
	return fallback;
}

/**
 * Resolves a validated `CostPolicyConfig` from Worker environment variables.
 * Always fails closed to `DEFAULT_FREE_ONLY_COST_POLICY` when values are missing
 * or malformed.
 */
export function resolveCostPolicyFromEnv(
	env?: Readonly<Record<string, unknown>>,
	overrides?: Partial<CostPolicyConfig>,
): CostPolicyConfig {
	const rawFreeOnly = parseEnvBoolean(env?.FREE_ONLY, DEFAULT_FREE_ONLY_COST_POLICY.FREE_ONLY);
	const rawAllowPaidModels = parseEnvBoolean(
		env?.ALLOW_PAID_MODELS,
		DEFAULT_FREE_ONLY_COST_POLICY.ALLOW_PAID_MODELS,
	);
	const rawAllowPaidFallback = parseEnvBoolean(
		env?.ALLOW_PAID_FALLBACK,
		DEFAULT_FREE_ONLY_COST_POLICY.ALLOW_PAID_FALLBACK,
	);
	const rawAllowAutoUpgrades = parseEnvBoolean(
		env?.ALLOW_AUTOMATIC_UPGRADES,
		DEFAULT_FREE_ONLY_COST_POLICY.ALLOW_AUTOMATIC_UPGRADES,
	);
	const rawMaxSpend = parseEnvNumber(
		env?.MAX_OUT_OF_POCKET_SPEND_USD,
		DEFAULT_FREE_ONLY_COST_POLICY.MAX_OUT_OF_POCKET_SPEND_USD,
	);
	const rawAllowPrototyping = parseEnvBoolean(
		env?.ALLOW_PROTOTYPING_PROVIDERS,
		DEFAULT_FREE_ONLY_COST_POLICY.allowPrototypingProviders,
	);
	const rawAllowEeaGemini = parseEnvBoolean(
		env?.GEMINI_FREE_ENABLED,
		DEFAULT_FREE_ONLY_COST_POLICY.allowEeaGeminiFree,
	);
	const rawAllowPromotional = parseEnvBoolean(
		env?.ALLOW_PROMOTIONAL_CREDITS,
		DEFAULT_FREE_ONLY_COST_POLICY.allowPromotionalCredits,
	);
	const rawModalSpendLimit = parseEnvNumber(
		env?.MODAL_WORKSPACE_SPEND_LIMIT_USD,
		DEFAULT_FREE_ONLY_COST_POLICY.modalWorkspaceSpendLimitUsd,
	);
	const rawModalBudget = parseEnvNumber(
		env?.MODAL_WORKSPACE_BUDGET_USD,
		DEFAULT_FREE_ONLY_COST_POLICY.modalWorkspaceBudgetUsd,
	);

	const merged = CostPolicyConfigSchema.parse({
		...DEFAULT_FREE_ONLY_COST_POLICY,
		FREE_ONLY: rawFreeOnly,
		ALLOW_PAID_MODELS: rawAllowPaidModels,
		ALLOW_PAID_FALLBACK: rawAllowPaidFallback,
		ALLOW_AUTOMATIC_UPGRADES: rawAllowAutoUpgrades,
		MAX_OUT_OF_POCKET_SPEND_USD: rawMaxSpend,
		allowPrototypingProviders: rawAllowPrototyping,
		allowEeaGeminiFree: rawAllowEeaGemini,
		allowPromotionalCredits: rawAllowPromotional,
		modalWorkspaceSpendLimitUsd: rawModalSpendLimit,
		modalWorkspaceBudgetUsd: rawModalBudget,
		profileName: rawFreeOnly ? 'free_only' : rawMaxSpend > 0 ? 'capped_budget' : 'free_only',
		...overrides,
	});

	// Enforce hard zero-cost invariants when FREE_ONLY is true.
	if (merged.FREE_ONLY) {
		return {
			...merged,
			ALLOW_PAID_MODELS: false,
			ALLOW_PAID_FALLBACK: false,
			ALLOW_AUTOMATIC_UPGRADES: false,
			MAX_OUT_OF_POCKET_SPEND_USD: 0,
			allowPromotionalCredits: false,
			profileName: 'free_only',
		};
	}

	return merged;
}

export class CostPolicyEngine {
	private policy: CostPolicyConfig;
	private killSwitch: KillSwitchState;
	private readonly now: () => number;
	private readonly modalVerifiedZeroSpendDefault: boolean;
	private readonly maxSnapshotsPerSource: number;
	private readonly liveReportedSnapshots: UsageSnapshot[] = [];
	private readonly localEstimateSnapshots: UsageSnapshot[] = [];

	constructor(options: CostPolicyEngineOptions = {}) {
		this.now = options.now ?? (() => Date.now());
		this.modalVerifiedZeroSpendDefault = options.modalVerifiedZeroSpend ?? false;
		this.maxSnapshotsPerSource = options.maxSnapshotsPerSource ?? 250;
		this.policy = this.normalizePolicy(options.policy);
		this.killSwitch = options.killSwitch
			? KillSwitchStateSchema.parse(options.killSwitch)
			: KillSwitchStateSchema.parse({
					globalHalted: false,
					providers: {},
					updatedAt: new Date(this.now()).toISOString(),
				});
	}

	private normalizePolicy(partial?: Partial<CostPolicyConfig>): CostPolicyConfig {
		const parsed = CostPolicyConfigSchema.parse({
			...DEFAULT_FREE_ONLY_COST_POLICY,
			...partial,
		});
		if (parsed.FREE_ONLY) {
			return {
				...parsed,
				ALLOW_PAID_MODELS: false,
				ALLOW_PAID_FALLBACK: false,
				ALLOW_AUTOMATIC_UPGRADES: false,
				MAX_OUT_OF_POCKET_SPEND_USD: 0,
				allowPromotionalCredits: false,
				profileName: 'free_only',
			};
		}
		return parsed;
	}

	getPolicy(): CostPolicyConfig {
		return { ...this.policy };
	}

	updatePolicy(patch: Partial<CostPolicyConfig>): CostPolicyConfig {
		this.policy = this.normalizePolicy({
			...this.policy,
			...patch,
			updatedAt: new Date(this.now()).toISOString(),
		});
		return this.getPolicy();
	}

	// ========================================
	// KILL SWITCH CONTROLS
	// ========================================

	getKillSwitchState(): KillSwitchState {
		return {
			...this.killSwitch,
			providers: { ...this.killSwitch.providers },
		};
	}

	setGlobalKillSwitch(
		halted: boolean,
		options: { reason?: string; triggeredBy?: string } = {},
	): KillSwitchState {
		const timestamp = new Date(this.now()).toISOString();
		this.killSwitch = {
			...this.killSwitch,
			globalHalted: halted,
			globalReason: halted ? (options.reason ?? 'Global kill switch engaged') : undefined,
			globalTriggeredBy: halted ? options.triggeredBy : undefined,
			globalTriggeredAt: halted ? timestamp : undefined,
			updatedAt: timestamp,
		};
		return this.getKillSwitchState();
	}

	setProviderKillSwitch(
		providerId: string,
		disabled: boolean,
		options: { reason?: string; triggeredBy?: string; autoResumeAt?: string } = {},
	): KillSwitchState {
		const normalizedId = normalizeProviderId(providerId);
		const timestamp = new Date(this.now()).toISOString();
		const entry: ProviderKillSwitch = {
			providerId: normalizedId,
			disabled,
			reason: disabled ? (options.reason ?? `Provider ${normalizedId} disabled`) : undefined,
			triggeredBy: disabled ? options.triggeredBy : undefined,
			triggeredAt: disabled ? timestamp : undefined,
			autoResumeAt: disabled ? options.autoResumeAt : undefined,
		};

		this.killSwitch = {
			...this.killSwitch,
			providers: {
				...this.killSwitch.providers,
				[normalizedId]: entry,
			},
			updatedAt: timestamp,
		};
		return this.getKillSwitchState();
	}

	isProviderKilled(
		providerId: string,
		nowMs: number = this.now(),
	): { disabled: boolean; scope?: 'global' | 'provider'; reason?: string } {
		if (this.killSwitch.globalHalted) {
			return {
				disabled: true,
				scope: 'global',
				reason: this.killSwitch.globalReason ?? 'Global kill switch is active',
			};
		}

		const normalizedId = normalizeProviderId(providerId);
		const providerSwitch =
			this.killSwitch.providers[normalizedId] ?? this.killSwitch.providers[providerId];
		if (!providerSwitch || !providerSwitch.disabled) {
			return { disabled: false };
		}

		if (providerSwitch.autoResumeAt) {
			const resumeAtMs = Date.parse(providerSwitch.autoResumeAt);
			if (Number.isFinite(resumeAtMs) && nowMs >= resumeAtMs) {
				return { disabled: false };
			}
		}

		return {
			disabled: true,
			scope: 'provider',
			reason: providerSwitch.reason ?? `Provider ${normalizedId} kill switch is active`,
		};
	}

	// ========================================
	// USAGE TELEMETRY (LIVE VS LOCAL ESTIMATE)
	// ========================================

	recordUsageSnapshot(snapshot: UsageSnapshot): UsageSnapshot {
		const parsed = UsageSnapshotSchema.parse(snapshot);
		const target =
			parsed.source === 'live_provider_reported'
				? this.liveReportedSnapshots
				: this.localEstimateSnapshots;
		target.push(parsed);
		if (target.length > this.maxSnapshotsPerSource) {
			target.splice(0, target.length - this.maxSnapshotsPerSource);
		}
		return parsed;
	}

	getUsageSnapshots(filter?: {
		providerId?: string;
		source?: UsageSource;
		window?: UsageWindow;
	}): UsageSnapshot[] {
		const normalizedFilterProvider = filter?.providerId
			? normalizeProviderId(filter.providerId)
			: undefined;

		const pool: UsageSnapshot[] =
			filter?.source === 'live_provider_reported'
				? [...this.liveReportedSnapshots]
				: filter?.source === 'local_estimate'
					? [...this.localEstimateSnapshots]
					: [...this.liveReportedSnapshots, ...this.localEstimateSnapshots];

		return pool.filter((snap) => {
			if (
				normalizedFilterProvider &&
				normalizeProviderId(snap.providerId) !== normalizedFilterProvider
			) {
				return false;
			}
			if (filter?.window && snap.window !== filter.window) {
				return false;
			}
			return true;
		});
	}

	getUsageSummary(providerId?: string): UsageSummaryBySource {
		const liveReported = this.getUsageSnapshots({
			providerId,
			source: 'live_provider_reported',
		});
		const localEstimates = this.getUsageSnapshots({
			providerId,
			source: 'local_estimate',
		});
		const liveEstimatedOutOfPocketUsd = liveReported.reduce(
			(sum, s) => sum + s.estimatedOutOfPocketUsd,
			0,
		);
		const localEstimatedOutOfPocketUsd = localEstimates.reduce(
			(sum, s) => sum + s.estimatedOutOfPocketUsd,
			0,
		);

		return {
			liveReported,
			localEstimates,
			hasAuthoritativeLiveReport: liveReported.length > 0,
			liveEstimatedOutOfPocketUsd,
			localEstimatedOutOfPocketUsd,
			totalEstimatedOutOfPocketUsd:
				liveReported.length > 0
					? liveEstimatedOutOfPocketUsd
					: localEstimatedOutOfPocketUsd,
		};
	}

	// ========================================
	// POLICY EVALUATION
	// ========================================

	evaluate(
		rawRequest: CostEvaluationRequest,
		context: CostEvaluationContext = {},
	): CostEvaluationDecision {
		const request = CostEvaluationRequestSchema.parse(rawRequest);
		const nowMs = context.nowMs ?? this.now();
		const normalizedProvider = normalizeProviderId(request.providerId);
		const spec = getProviderAllowanceSpec(normalizedProvider);

		// 1. Global & per-provider kill switches take immediate precedence.
		const killStatus = this.isProviderKilled(normalizedProvider, nowMs);
		if (killStatus.disabled) {
			return this.decision(
				false,
				killStatus.scope === 'global'
					? 'BLOCKED_GLOBAL_KILL_SWITCH'
					: 'BLOCKED_PROVIDER_KILL_SWITCH',
				killStatus.reason ?? 'Execution halted by kill switch',
				request.estimatedOutOfPocketUsd,
				nowMs,
				killStatus.scope === 'provider'
					? 'Select an alternate enabled free-tier provider or clear the provider kill switch.'
					: 'Resume operations by disabling the global kill switch after incident review.',
			);
		}

		// 2. Automatic paid upgrades are strictly blocked unless explicitly enabled outside FREE_ONLY.
		if (
			request.requiresPaidUpgrade &&
			(this.policy.FREE_ONLY || !this.policy.ALLOW_AUTOMATIC_UPGRADES)
		) {
			return this.decision(
				false,
				'BLOCKED_AUTOMATIC_UPGRADE',
				`Operation ${request.action} on ${normalizedProvider} requires a paid plan upgrade, which is forbidden by ALLOW_AUTOMATIC_UPGRADES=false.`,
				request.estimatedOutOfPocketUsd,
				nowMs,
				'Use a permanent free-tier alternative without paid plan upgrades.',
			);
		}

		// 3. Fail-closed on unknown pricing / unverifiable billing.
		const effectiveClassification =
			request.classification === 'unknown'
				? 'unknown'
				: spec?.classification ?? request.classification;

		if (
			effectiveClassification === 'unknown' &&
			(this.policy.FREE_ONLY || !context.verifiedZeroCostEndpoint)
		) {
			return this.decision(
				false,
				'BLOCKED_UNKNOWN_ALLOWANCE',
				`Provider '${normalizedProvider}' has unknown or unverifiable pricing/allowance; Helios fails closed in FREE_ONLY mode.`,
				request.estimatedOutOfPocketUsd,
				nowMs,
				'Register a verified permanent free-tier provider or explicitly verify $0 local endpoint billing.',
			);
		}

		if (!spec && this.policy.FREE_ONLY && !context.verifiedZeroCostEndpoint) {
			return this.decision(
				false,
				'BLOCKED_UNKNOWN_ALLOWANCE',
				`Provider '${normalizedProvider}' is not in the verified Helios free-tier catalog; refusing unverified billing surface.`,
				request.estimatedOutOfPocketUsd,
				nowMs,
				'Use a catalog-verified zero-cost provider (groq, openrouter, workers_ai, modal_starter, github_actions, ollama).',
			);
		}

		// 4. Workers AI strict model allowlist & 9 paid-only frontier model exclusion.
		if (normalizedProvider === 'workers_ai' && request.modelId) {
			if (isPaidOnlyWorkersAiModel(request.modelId)) {
				const reasonCode: CostDecisionReasonCode = request.isFallback
					? 'BLOCKED_PAID_FALLBACK'
					: 'BLOCKED_PAID_MODEL';
				if (
					this.policy.FREE_ONLY ||
					!this.policy.ALLOW_PAID_MODELS ||
					(request.isFallback && !this.policy.ALLOW_PAID_FALLBACK)
				) {
					return this.decision(
						false,
						reasonCode,
						`Workers AI model '${request.modelId}' is a paid-only frontier model requiring Workers Paid or prepaid AI Gateway credits.`,
						request.estimatedOutOfPocketUsd,
						nowMs,
						'Use a verified free-eligible Workers AI model such as @cf/qwen/qwen3-30b-a3b-fp8 or @cf/openai/gpt-oss-120b.',
					);
				}
			} else if (this.policy.FREE_ONLY && !isFreeEligibleWorkersAiModel(request.modelId)) {
				return this.decision(
					false,
					'BLOCKED_UNKNOWN_ALLOWANCE',
					`Workers AI model '${request.modelId}' is not on the verified FREE_ONLY allowlist; failing closed to prevent unexpected billing.`,
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Choose a model from VERIFIED_FREE_WORKERS_AI_MODELS.',
				);
			}
		}

		// 5. OpenRouter strict `:free` suffix enforcement.
		if (normalizedProvider === 'openrouter' && request.modelId) {
			if (!isOpenRouterFreeModel(request.modelId)) {
				const reasonCode: CostDecisionReasonCode = request.isFallback
					? 'BLOCKED_PAID_FALLBACK'
					: 'BLOCKED_PAID_MODEL';
				if (
					this.policy.FREE_ONLY ||
					!this.policy.ALLOW_PAID_MODELS ||
					(request.isFallback && !this.policy.ALLOW_PAID_FALLBACK)
				) {
					return this.decision(
						false,
						reasonCode,
						`OpenRouter model '${request.modelId}' lacks the mandatory ':free' suffix and may incur charges.`,
						request.estimatedOutOfPocketUsd,
						nowMs,
						'Use an allowlisted OpenRouter :free model such as qwen/qwen3-coder:free or openai/gpt-oss-120b:free.',
					);
				}
			}
		}

		// 6. Modal Starter mandatory $0 Workspace Spend Limit & <= $28 budget guard.
		if (normalizedProvider === 'modal_starter' && this.policy.FREE_ONLY) {
			if (this.policy.modalWorkspaceSpendLimitUsd > 0) {
				return this.decision(
					false,
					'BLOCKED_SPEND_CAP_EXCEEDED',
					`Modal Starter workspace spend limit is $${this.policy.modalWorkspaceSpendLimitUsd}, exceeding the mandatory $0 out-of-pocket limit in FREE_ONLY.`,
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Set Modal Workspace Spend Limit = $0 in Modal Dashboard -> Usage & Billing.',
				);
			}
			if (this.policy.modalWorkspaceBudgetUsd > 28) {
				return this.decision(
					false,
					'BLOCKED_SPEND_CAP_EXCEEDED',
					`Modal Starter workspace budget ($${this.policy.modalWorkspaceBudgetUsd}) exceeds the $28 safety ceiling inside the $30/mo free credit.`,
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Configure MODAL_WORKSPACE_BUDGET_USD <= 28.',
				);
			}
			const modalVerified =
				context.modalVerifiedZeroSpend ?? this.modalVerifiedZeroSpendDefault;
			if (!modalVerified) {
				return this.decision(
					false,
					'BLOCKED_UNKNOWN_ALLOWANCE',
					'Modal Starter requires explicit verification that Workspace Spend Limit = $0 (MODAL_VERIFIED_ZERO_SPEND=true) because Modal defaults to a non-zero spend limit.',
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Verify Workspace Spend Limit = $0 in Modal Dashboard and set MODAL_VERIFIED_ZERO_SPEND=true.',
				);
			}
		}

		// 7. Prototyping-only gate (NVIDIA NIM or explicitly flagged prototyping providers).
		const isPrototypingTarget =
			request.isPrototypingOnly || normalizedProvider === 'nvidia_nim';
		if (isPrototypingTarget && !this.policy.allowPrototypingProviders) {
			return this.decision(
				false,
				'BLOCKED_PROTOTYPING_POLICY',
				`Provider '${normalizedProvider}' is restricted to prototyping/evaluation use only (prohibited for production/shared workloads).`,
				request.estimatedOutOfPocketUsd,
				nowMs,
				'Use Groq, OpenRouter :free, or Workers AI for production workloads, or explicitly enable allowPrototypingProviders for local evaluation.',
			);
		}

		// 8. Regional / EEA & confidential-repo gates (Google Gemini Free + training providers).
		if (normalizedProvider === 'gemini') {
			const eeaFlag = context.isEeaOrUkOrCh === true || isEeaUkChRegion(request.region);
			if (eeaFlag && !this.policy.allowEeaGeminiFree) {
				return this.decision(
					false,
					'BLOCKED_REGIONAL_POLICY',
					`Google Gemini Free tier is prohibited for EEA, UK, and Switzerland users (region: ${request.region ?? 'EEA/UK/CH'}) under Gemini API Additional Terms.`,
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Route EEA/UK/CH traffic to Groq, OpenRouter :free, or Workers AI.',
				);
			}
			if (request.confidentialRepo) {
				return this.decision(
					false,
					'BLOCKED_CONFIDENTIAL_POLICY',
					'Google Gemini Free tier permits human review and product-improvement training on unpaid inputs and is blocked for confidential repositories.',
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Use Groq, Workers AI, or local Ollama for confidential repositories.',
				);
			}
		}

		if (request.confidentialRepo && context.trainsOnFreeInputs) {
			return this.decision(
				false,
				'BLOCKED_CONFIDENTIAL_POLICY',
				`Provider '${normalizedProvider}' may train on free inputs and is blocked for confidential repositories.`,
				request.estimatedOutOfPocketUsd,
				nowMs,
				'Select a zero-retention or local provider (e.g. Ollama or verified non-training free provider).',
			);
		}

		// 9. Classification enforcement: reject paid_only, promotional_credit, and time_limited_trial in FREE_ONLY.
		if (effectiveClassification === 'paid_only') {
			if (request.isFallback && (this.policy.FREE_ONLY || !this.policy.ALLOW_PAID_FALLBACK)) {
				return this.decision(
					false,
					'BLOCKED_PAID_FALLBACK',
					`Fallback to paid-only provider '${normalizedProvider}' is forbidden by ALLOW_PAID_FALLBACK=false.`,
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Wait for free-tier quota reset (WAITING_FOR_QUOTA) or route to another free-tier provider.',
				);
			}
			if (this.policy.FREE_ONLY || !this.policy.ALLOW_PAID_MODELS) {
				return this.decision(
					false,
					'BLOCKED_PAID_MODEL',
					`Provider '${normalizedProvider}' is classified as paid_only and is forbidden in FREE_ONLY mode.`,
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Use a permanent_recurring free-tier provider.',
				);
			}
		}

		if (effectiveClassification === 'promotional_credit') {
			if (this.policy.FREE_ONLY || !this.policy.allowPromotionalCredits) {
				return this.decision(
					false,
					'BLOCKED_NON_PERMANENT_ALLOWANCE',
					`Provider '${normalizedProvider}' relies on a one-time promotional credit (not permanent recurring free tier) and is disabled in FREE_ONLY.`,
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Use a permanent recurring zero-cost provider such as Modal Starter (with $0 spend limit) or GitHub Actions.',
				);
			}
		}

		if (effectiveClassification === 'time_limited_trial') {
			const explicitlyAllowedPrototyping =
				isPrototypingTarget && this.policy.allowPrototypingProviders;
			if (
				!explicitlyAllowedPrototyping &&
				(this.policy.FREE_ONLY || !this.policy.allowPromotionalCredits)
			) {
				return this.decision(
					false,
					'BLOCKED_NON_PERMANENT_ALLOWANCE',
					`Provider '${normalizedProvider}' is a time-limited trial and is disabled in FREE_ONLY.`,
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Use a permanent recurring free-tier provider.',
				);
			}
		}

		// 10. Out-of-pocket spend cap enforcement ($0 in FREE_ONLY).
		const accumulatedSpend = context.accumulatedOutOfPocketUsd ?? 0;
		const projectedSpend = accumulatedSpend + request.estimatedOutOfPocketUsd;
		if (request.estimatedOutOfPocketUsd > 0) {
			if (request.isFallback && (this.policy.FREE_ONLY || !this.policy.ALLOW_PAID_FALLBACK)) {
				return this.decision(
					false,
					'BLOCKED_PAID_FALLBACK',
					`Fallback operation estimates $${request.estimatedOutOfPocketUsd.toFixed(4)} out-of-pocket spend, blocked by ALLOW_PAID_FALLBACK=false.`,
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Fall back exclusively to zero-cost providers or enter WAITING_FOR_QUOTA.',
				);
			}
			if (this.policy.FREE_ONLY || projectedSpend > this.policy.MAX_OUT_OF_POCKET_SPEND_USD) {
				return this.decision(
					false,
					'BLOCKED_SPEND_CAP_EXCEEDED',
					`Projected out-of-pocket spend ($${projectedSpend.toFixed(4)}) exceeds MAX_OUT_OF_POCKET_SPEND_USD ($${this.policy.MAX_OUT_OF_POCKET_SPEND_USD.toFixed(2)}).`,
					request.estimatedOutOfPocketUsd,
					nowMs,
					'Switch to a $0 recurring provider or wait for free allowance replenishment.',
				);
			}
		}

		// 11. Local/DO quota exhaustion check.
		if (context.quotaExhausted) {
			return this.decision(
				false,
				'BLOCKED_QUOTA_EXHAUSTED',
				`Free-tier quota for provider '${normalizedProvider}' is currently exhausted.`,
				request.estimatedOutOfPocketUsd,
				nowMs,
				'Fail over to another eligible free provider or transition task to WAITING_FOR_QUOTA.',
			);
		}

		const reasonCode: CostDecisionReasonCode =
			request.estimatedOutOfPocketUsd === 0 ? 'ALLOWED_FREE' : 'ALLOWED_WITHIN_BUDGET';
		const explanation =
			reasonCode === 'ALLOWED_FREE'
				? `Allowed under Helios zero-cost policy (${normalizedProvider}${request.modelId ? `/${request.modelId}` : ''}).`
				: `Allowed within configured MAX_OUT_OF_POCKET_SPEND_USD ($${this.policy.MAX_OUT_OF_POCKET_SPEND_USD.toFixed(2)}).`;

		return this.decision(
			true,
			reasonCode,
			explanation,
			request.estimatedOutOfPocketUsd,
			nowMs,
		);
	}

	private decision(
		allowed: boolean,
		reasonCode: CostDecisionReasonCode,
		explanation: string,
		estimatedOutOfPocketUsd: number,
		nowMs: number,
		alternativeHint?: string,
	): CostEvaluationDecision {
		return CostEvaluationDecisionSchema.parse({
			allowed,
			reasonCode,
			explanation,
			policyApplied: this.getPolicy(),
			estimatedOutOfPocketUsd,
			alternativeHint,
			evaluatedAt: new Date(nowMs).toISOString(),
		});
	}
}
