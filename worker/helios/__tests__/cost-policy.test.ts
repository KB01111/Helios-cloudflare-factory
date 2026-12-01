import { describe, expect, it } from 'vitest';
import {
	CATALOG_VERIFIED_AT,
	CostPolicyEngine,
	PAID_ONLY_WORKERS_AI_MODELS,
	PROVIDER_ALLOWANCE_CATALOG,
	VERIFIED_FREE_WORKERS_AI_MODELS,
	getProviderAllowanceSpec,
	isEeaUkChRegion,
	isFreeEligibleWorkersAiModel,
	isOpenRouterFreeModel,
	isPaidOnlyWorkersAiModel,
	resolveCostPolicyFromEnv,
} from '../cost-policy';
import { DEFAULT_FREE_ONLY_COST_POLICY } from '../../../shared/helios/cost-policy';

describe('Helios Zero-Cost Provider Catalog (2026-12-01)', () => {
	it('exports verified 2026-12-01 allowance specs for all core zero-cost and gated providers', () => {
		expect(CATALOG_VERIFIED_AT).toBe('2026-12-01');
		const requiredProviderIds = [
			'cloudflare_workers',
			'cloudflare_durable_objects',
			'cloudflare_d1',
			'cloudflare_workflows',
			'workers_ai',
			'cloudflare_ai_gateway',
			'cloudflare_browser_run',
			'groq',
			'openrouter',
			'gemini',
			'nvidia_nim',
			'modal_starter',
			'e2b',
			'github_actions',
		];

		for (const id of requiredProviderIds) {
			const spec = getProviderAllowanceSpec(id);
			expect(spec, `Missing allowance spec for ${id}`).toBeDefined();
			expect(spec?.verifiedAt).toBe('2026-12-01');
		}

		expect(PROVIDER_ALLOWANCE_CATALOG.length).toBeGreaterThanOrEqual(requiredProviderIds.length);
		// Verify alias resolution
		expect(getProviderAllowanceSpec('modal')?.providerId).toBe('modal_starter');
		expect(getProviderAllowanceSpec('browser_run')?.providerId).toBe('cloudflare_browser_run');
	});

	it('defines the exact 9 paid-only Workers AI frontier models and keeps them disjoint from free allowlist', () => {
		expect(PAID_ONLY_WORKERS_AI_MODELS).toHaveLength(9);
		const expectedPaid = [
			'@cf/moonshotai/kimi-k2.6',
			'@cf/moonshotai/kimi-k2.7-code',
			'@cf/zai-org/glm-5.2',
			'@cf/zai-org/glm-5.3',
			'@cf/zai-org/glm-5.3-flash',
			'@cf/deepseek-ai/deepseek-v4-flash-0731',
			'@cf/deepseek-ai/deepseek-v4.1-flash-1017',
			'@cf/deepseek-ai/deepseek-v4-pro-0813',
			'@cf/thinkingmachines/inkling-2-small',
		];
		for (const model of expectedPaid) {
			expect(isPaidOnlyWorkersAiModel(model)).toBe(true);
			expect(isFreeEligibleWorkersAiModel(model)).toBe(false);
		}
		for (const freeModel of VERIFIED_FREE_WORKERS_AI_MODELS) {
			expect(isPaidOnlyWorkersAiModel(freeModel)).toBe(false);
			expect(isFreeEligibleWorkersAiModel(freeModel)).toBe(true);
		}
	});

	it('correctly classifies OpenRouter :free models and EEA/UK/CH regions', () => {
		expect(isOpenRouterFreeModel('qwen/qwen3-coder:free')).toBe(true);
		expect(isOpenRouterFreeModel('openai/gpt-oss-120b:free')).toBe(true);
		expect(isOpenRouterFreeModel('anthropic/claude-sonnet-4')).toBe(false);
		expect(isOpenRouterFreeModel(':free')).toBe(false);

		expect(isEeaUkChRegion('EU')).toBe(true);
		expect(isEeaUkChRegion('EEA')).toBe(true);
		expect(isEeaUkChRegion('DE')).toBe(true);
		expect(isEeaUkChRegion('FR')).toBe(true);
		expect(isEeaUkChRegion('GB')).toBe(true);
		expect(isEeaUkChRegion('UK')).toBe(true);
		expect(isEeaUkChRegion('CH')).toBe(true);
		expect(isEeaUkChRegion('NO')).toBe(true);
		expect(isEeaUkChRegion('US')).toBe(false);
		expect(isEeaUkChRegion('JP')).toBe(false);
	});
});

describe('Helios CostPolicyEngine', () => {
	it('defaults strictly to FREE_ONLY zero-cost invariants and hardens env resolution', () => {
		const defaultPolicy = resolveCostPolicyFromEnv();
		expect(defaultPolicy).toMatchObject({
			FREE_ONLY: true,
			ALLOW_PAID_MODELS: false,
			ALLOW_PAID_FALLBACK: false,
			ALLOW_AUTOMATIC_UPGRADES: false,
			MAX_OUT_OF_POCKET_SPEND_USD: 0,
			profileName: 'free_only',
			allowPromotionalCredits: false,
			allowPrototypingProviders: false,
			allowEeaGeminiFree: false,
		});

		// Even if paid flags are passed alongside FREE_ONLY=true, FREE_ONLY invariants win
		const hardened = resolveCostPolicyFromEnv({
			FREE_ONLY: 'true',
			ALLOW_PAID_MODELS: 'true',
			ALLOW_PAID_FALLBACK: 'true',
			ALLOW_AUTOMATIC_UPGRADES: 'true',
			MAX_OUT_OF_POCKET_SPEND_USD: '50',
		});
		expect(hardened.FREE_ONLY).toBe(true);
		expect(hardened.ALLOW_PAID_MODELS).toBe(false);
		expect(hardened.ALLOW_PAID_FALLBACK).toBe(false);
		expect(hardened.ALLOW_AUTOMATIC_UPGRADES).toBe(false);
		expect(hardened.MAX_OUT_OF_POCKET_SPEND_USD).toBe(0);
	});

	it('allows verified permanent free operations across inference, CI, browser, and verified Modal Starter', () => {
		const engine = new CostPolicyEngine({
			policy: DEFAULT_FREE_ONLY_COST_POLICY,
			modalVerifiedZeroSpend: true,
		});

		const groqDecision = engine.evaluate({
			action: 'inference',
			providerId: 'groq',
			modelId: 'openai/gpt-oss-120b',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(groqDecision.allowed).toBe(true);
		expect(groqDecision.reasonCode).toBe('ALLOWED_FREE');

		const openRouterDecision = engine.evaluate({
			action: 'inference',
			providerId: 'openrouter',
			modelId: 'qwen/qwen3-coder:free',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: true,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(openRouterDecision.allowed).toBe(true);
		expect(openRouterDecision.reasonCode).toBe('ALLOWED_FREE');

		const modalDecision = engine.evaluate({
			action: 'sandbox_exec',
			providerId: 'modal_starter',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(modalDecision.allowed).toBe(true);

		const ghActionsDecision = engine.evaluate({
			action: 'ci_run',
			providerId: 'github_actions',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(ghActionsDecision.allowed).toBe(true);
	});

	it('rejects ALL 9 paid-only Workers AI frontier models and unallowlisted Workers AI models', () => {
		const engine = new CostPolicyEngine();

		for (const paidModel of PAID_ONLY_WORKERS_AI_MODELS) {
			const primaryDecision = engine.evaluate({
				action: 'inference',
				providerId: 'workers_ai',
				modelId: paidModel,
				classification: 'permanent_recurring',
				estimatedOutOfPocketUsd: 0,
				isFallback: false,
				requiresPaidUpgrade: false,
				isPrototypingOnly: false,
				confidentialRepo: false,
			});
			expect(primaryDecision.allowed).toBe(false);
			expect(primaryDecision.reasonCode).toBe('BLOCKED_PAID_MODEL');

			const fallbackDecision = engine.evaluate({
				action: 'inference',
				providerId: 'workers_ai',
				modelId: paidModel,
				classification: 'permanent_recurring',
				estimatedOutOfPocketUsd: 0,
				isFallback: true,
				requiresPaidUpgrade: false,
				isPrototypingOnly: false,
				confidentialRepo: false,
			});
			expect(fallbackDecision.allowed).toBe(false);
			expect(fallbackDecision.reasonCode).toBe('BLOCKED_PAID_FALLBACK');
		}

		// Fail closed on an unknown Workers AI model not in VERIFIED_FREE_WORKERS_AI_MODELS
		const unknownWorkersAi = engine.evaluate({
			action: 'inference',
			providerId: 'workers_ai',
			modelId: '@cf/unknown-vendor/unverified-model',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(unknownWorkersAi.allowed).toBe(false);
		expect(unknownWorkersAi.reasonCode).toBe('BLOCKED_UNKNOWN_ALLOWANCE');
	});

	it('rejects non-:free OpenRouter models on both primary and fallback paths', () => {
		const engine = new CostPolicyEngine();

		const primary = engine.evaluate({
			action: 'inference',
			providerId: 'openrouter',
			modelId: 'anthropic/claude-sonnet-4',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(primary.allowed).toBe(false);
		expect(primary.reasonCode).toBe('BLOCKED_PAID_MODEL');

		const fallback = engine.evaluate({
			action: 'inference',
			providerId: 'openrouter',
			modelId: 'openai/gpt-4o',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: true,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(fallback.allowed).toBe(false);
		expect(fallback.reasonCode).toBe('BLOCKED_PAID_FALLBACK');
	});

	it('fails closed on unknown providers, unknown pricing, promotional trials (E2B), upgrades, and spend > $0', () => {
		const engine = new CostPolicyEngine();

		// Unknown pricing
		const unknownPricing = engine.evaluate({
			action: 'inference',
			providerId: 'openai_compatible',
			modelId: 'custom/model',
			classification: 'unknown',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(unknownPricing.allowed).toBe(false);
		expect(unknownPricing.reasonCode).toBe('BLOCKED_UNKNOWN_ALLOWANCE');

		// Unregistered provider
		const unknownProvider = engine.evaluate({
			action: 'deploy',
			providerId: 'unverified_cloud_x',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(unknownProvider.allowed).toBe(false);
		expect(unknownProvider.reasonCode).toBe('BLOCKED_UNKNOWN_ALLOWANCE');

		// E2B promotional one-time $100 trial is disabled in FREE_ONLY
		const e2bDecision = engine.evaluate({
			action: 'sandbox_exec',
			providerId: 'e2b',
			classification: 'promotional_credit',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(e2bDecision.allowed).toBe(false);
		expect(e2bDecision.reasonCode).toBe('BLOCKED_NON_PERMANENT_ALLOWANCE');

		// Automatic paid upgrade blocked
		const upgradeDecision = engine.evaluate({
			action: 'deploy',
			providerId: 'cloudflare_workers',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 5,
			isFallback: false,
			requiresPaidUpgrade: true,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(upgradeDecision.allowed).toBe(false);
		expect(upgradeDecision.reasonCode).toBe('BLOCKED_AUTOMATIC_UPGRADE');

		// Non-zero spend blocked in FREE_ONLY
		const spendDecision = engine.evaluate({
			action: 'browser_run',
			providerId: 'cloudflare_browser_run',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0.25,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(spendDecision.allowed).toBe(false);
		expect(spendDecision.reasonCode).toBe('BLOCKED_SPEND_CAP_EXCEEDED');
	});

	it('enforces Modal Starter mandatory $0 spend limit, <= $28 budget, and operator verification', () => {
		const unverifiedEngine = new CostPolicyEngine({ modalVerifiedZeroSpend: false });
		const unverified = unverifiedEngine.evaluate({
			action: 'sandbox_exec',
			providerId: 'modal_starter',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(unverified.allowed).toBe(false);
		expect(unverified.reasonCode).toBe('BLOCKED_UNKNOWN_ALLOWANCE');

		const nonZeroLimitEngine = new CostPolicyEngine({
			modalVerifiedZeroSpend: true,
			policy: { modalWorkspaceSpendLimitUsd: 10 },
		});
		const nonZeroLimit = nonZeroLimitEngine.evaluate({
			action: 'sandbox_exec',
			providerId: 'modal_starter',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(nonZeroLimit.allowed).toBe(false);
		expect(nonZeroLimit.reasonCode).toBe('BLOCKED_SPEND_CAP_EXCEEDED');

		const highBudgetEngine = new CostPolicyEngine({
			modalVerifiedZeroSpend: true,
			policy: { modalWorkspaceSpendLimitUsd: 0, modalWorkspaceBudgetUsd: 35 },
		});
		const highBudget = highBudgetEngine.evaluate({
			action: 'sandbox_exec',
			providerId: 'modal_starter',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(highBudget.allowed).toBe(false);
		expect(highBudget.reasonCode).toBe('BLOCKED_SPEND_CAP_EXCEEDED');
	});

	it('enforces EEA/UK/CH and confidential-repo gates on Google Gemini Free and prototyping gate on NVIDIA NIM', () => {
		const engine = new CostPolicyEngine();

		// EEA Gemini blocked
		const geminiEea = engine.evaluate({
			action: 'inference',
			providerId: 'gemini',
			modelId: 'gemini-2.5-flash-lite',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			region: 'DE',
			confidentialRepo: false,
		});
		expect(geminiEea.allowed).toBe(false);
		expect(geminiEea.reasonCode).toBe('BLOCKED_REGIONAL_POLICY');

		// Confidential repo blocked on Gemini Free even in US
		const geminiConfidential = engine.evaluate({
			action: 'inference',
			providerId: 'gemini',
			modelId: 'gemini-2.5-flash-lite',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			region: 'US',
			confidentialRepo: true,
		});
		expect(geminiConfidential.allowed).toBe(false);
		expect(geminiConfidential.reasonCode).toBe('BLOCKED_CONFIDENTIAL_POLICY');

		// Non-EEA non-confidential Gemini Free allowed
		const geminiUsPublic = engine.evaluate({
			action: 'inference',
			providerId: 'gemini',
			modelId: 'gemini-2.5-flash-lite',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			region: 'US',
			confidentialRepo: false,
		});
		expect(geminiUsPublic.allowed).toBe(true);

		// NVIDIA NIM blocked by default (prototyping only)
		const nimBlocked = engine.evaluate({
			action: 'inference',
			providerId: 'nvidia_nim',
			modelId: 'meta/llama-3.3-70b-instruct',
			classification: 'time_limited_trial',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: true,
			confidentialRepo: false,
		});
		expect(nimBlocked.allowed).toBe(false);
		expect(nimBlocked.reasonCode).toBe('BLOCKED_PROTOTYPING_POLICY');

		// NVIDIA NIM allowed when prototyping providers explicitly opted in
		const prototypingEngine = new CostPolicyEngine({
			policy: { allowPrototypingProviders: true },
		});
		const nimAllowed = prototypingEngine.evaluate({
			action: 'inference',
			providerId: 'nvidia_nim',
			modelId: 'meta/llama-3.3-70b-instruct',
			classification: 'time_limited_trial',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: true,
			confidentialRepo: false,
		});
		expect(nimAllowed.allowed).toBe(true);
	});

	it('enforces global and per-provider kill switches (including autoResumeAt) and separates live vs local usage snapshots', () => {
		let nowMs = Date.parse('2026-12-01T12:00:00.000Z');
		const engine = new CostPolicyEngine({ now: () => nowMs });

		// Per-provider kill switch with autoResumeAt
		engine.setProviderKillSwitch('groq', true, {
			reason: 'Emergency Groq throttle',
			triggeredBy: 'ops',
			autoResumeAt: new Date(nowMs + 60_000).toISOString(),
		});

		const blockedGroq = engine.evaluate({
			action: 'inference',
			providerId: 'groq',
			modelId: 'openai/gpt-oss-120b',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(blockedGroq.allowed).toBe(false);
		expect(blockedGroq.reasonCode).toBe('BLOCKED_PROVIDER_KILL_SWITCH');

		// Other providers remain allowed
		const openRouterStillOk = engine.evaluate({
			action: 'inference',
			providerId: 'openrouter',
			modelId: 'qwen/qwen3-coder:free',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(openRouterStillOk.allowed).toBe(true);

		// Advance past autoResumeAt -> Groq resumes
		nowMs += 61_000;
		const resumedGroq = engine.evaluate({
			action: 'inference',
			providerId: 'groq',
			modelId: 'openai/gpt-oss-120b',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(resumedGroq.allowed).toBe(true);

		// Global kill switch halts all providers immediately
		engine.setGlobalKillSwitch(true, { reason: 'Incident freeze', triggeredBy: 'admin' });
		const globalBlocked = engine.evaluate({
			action: 'inference',
			providerId: 'openrouter',
			modelId: 'qwen/qwen3-coder:free',
			classification: 'permanent_recurring',
			estimatedOutOfPocketUsd: 0,
			isFallback: false,
			requiresPaidUpgrade: false,
			isPrototypingOnly: false,
			confidentialRepo: false,
		});
		expect(globalBlocked.allowed).toBe(false);
		expect(globalBlocked.reasonCode).toBe('BLOCKED_GLOBAL_KILL_SWITCH');

		// Separate live_provider_reported vs local_estimate usage snapshots
		const iso = new Date(nowMs).toISOString();
		engine.recordUsageSnapshot({
			id: 'snap-live-1',
			providerId: 'groq',
			modelId: 'openai/gpt-oss-120b',
			source: 'live_provider_reported',
			window: 'day',
			windowStart: iso,
			windowEnd: iso,
			requestsUsed: 5,
			inputTokensUsed: 1_200,
			outputTokensUsed: 400,
			estimatedOutOfPocketUsd: 0,
			capturedAt: iso,
		});
		engine.recordUsageSnapshot({
			id: 'snap-local-1',
			providerId: 'groq',
			modelId: 'openai/gpt-oss-120b',
			source: 'local_estimate',
			window: 'day',
			windowStart: iso,
			windowEnd: iso,
			requestsUsed: 2,
			inputTokensUsed: 800,
			outputTokensUsed: 300,
			estimatedOutOfPocketUsd: 0,
			capturedAt: iso,
		});

		const summary = engine.getUsageSummary('groq');
		expect(summary.hasAuthoritativeLiveReport).toBe(true);
		expect(summary.liveReported).toHaveLength(1);
		expect(summary.localEstimates).toHaveLength(1);
		expect(summary.liveReported[0].source).toBe('live_provider_reported');
		expect(summary.localEstimates[0].source).toBe('local_estimate');
		expect(summary.totalEstimatedOutOfPocketUsd).toBe(0);
	});
});
