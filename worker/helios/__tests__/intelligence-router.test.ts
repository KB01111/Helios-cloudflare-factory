import { describe, expect, it } from 'vitest';
import {
	CostPolicyEngine,
	PAID_ONLY_WORKERS_AI_MODELS,
} from '../cost-policy';
import {
	AI_GATEWAY_NO_WHOLESALE_HEADER,
	CostPolicyBlockedError,
	DeterministicFakeAdapter,
	GroqAdapter,
	IntelligenceRouter,
	ModelRegistry,
	NonReplayableSideEffectError,
	OpenAICompatibleAdapter,
	OpenRouterAdapter,
	ProviderAdapterError,
	QuotaLedger,
	WaitingForQuotaError,
	WorkersAIAdapter,
	computeWindowBounds,
	createOpenAICompatRouter,
	createQuotaClientFromLedger,
	parseRetryAfterMs,
} from '../intelligence';
import type {
	InferenceRequest,
	ModelCapabilityProfile,
} from '../../../shared/helios/intelligence';

function makeBaseRequest(overrides: Partial<InferenceRequest> = {}): InferenceRequest {
	return {
		requestId: `req-${crypto.randomUUID()}`,
		userId: 'user-1',
		projectId: 'proj-1',
		messages: [{ role: 'user', content: 'Implement a pure TypeScript binary search.' }],
		stream: false,
		nonReplayableSideEffects: false,
		...overrides,
	};
}

describe('Helios Provider Adapters & AI Gateway Guards', () => {
	it('injects cf-aig-no-wholesale: true on AI Gateway requests and parses Retry-After headers', async () => {
		let capturedUrl = '';
		let capturedHeaders: Record<string, string> = {};

		const mockFetch: typeof fetch = async (input, init) => {
			capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
			return new Response(
				JSON.stringify({
					id: 'chatcmpl-1',
					choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
					usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			);
		};

		const registry = new ModelRegistry();
		const groqModel = registry.getModel('groq', 'openai/gpt-oss-120b') as ModelCapabilityProfile;
		const adapter = new GroqAdapter({
			apiKey: 'gsk_test_key',
			aiGateway: {
				accountId: 'acct-123',
				gatewayId: 'helios-free-gw',
				gatewayToken: 'aig-token',
			},
			fetchFn: mockFetch,
		});

		const result = await adapter.complete(makeBaseRequest(), groqModel);
		expect(result.response.content).toBe('ok');
		expect(result.response.usage.source).toBe('live_provider_reported');
		expect(capturedUrl).toBe(
			'https://gateway.ai.cloudflare.com/v1/acct-123/helios-free-gw/groq/chat/completions',
		);
		expect(capturedHeaders[AI_GATEWAY_NO_WHOLESALE_HEADER]).toBe('true');
		expect(capturedHeaders['cf-aig-authorization']).toBe('Bearer aig-token');

		// Retry-After parsing (numeric seconds and HTTP-date)
		expect(parseRetryAfterMs('12')).toBe(12_000);
		const baseNow = Date.parse('2026-12-01T12:00:00.000Z');
		expect(parseRetryAfterMs('Tue, 01 Dec 2026 12:00:45 GMT', baseNow)).toBe(45_000);
	});

	it('OpenRouterAdapter enforces :free suffix, sends provider.allow_fallbacks: false, and surfaces HTTP 402 as payment_required', async () => {
		const registry = new ModelRegistry();
		const freeModel = registry.getModel(
			'openrouter',
			'qwen/qwen3-coder:free',
		) as ModelCapabilityProfile;

		let sentBody: Record<string, unknown> = {};
		const okFetch: typeof fetch = async (_input, init) => {
			sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
			return new Response(
				JSON.stringify({
					id: 'or-1',
					choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
					usage: { prompt_tokens: 15, completion_tokens: 4, total_tokens: 19 },
				}),
				{ status: 200 },
			);
		};

		const adapter = new OpenRouterAdapter({
			apiKey: 'sk-or-test',
			fetchFn: okFetch,
		});
		const res = await adapter.complete(makeBaseRequest(), freeModel);
		expect(res.response.content).toBe('done');
		expect(sentBody.provider).toEqual({ allow_fallbacks: false });

		// Non-:free model is rejected before any network call
		const paidFakeProfile: ModelCapabilityProfile = {
			...freeModel,
			id: 'openrouter:anthropic/claude-sonnet-4',
			modelId: 'anthropic/claude-sonnet-4',
			freeEligible: false,
			classification: 'paid_only',
		};
		await expect(adapter.complete(makeBaseRequest(), paidFakeProfile)).rejects.toMatchObject({
			code: 'policy_blocked',
		});

		// HTTP 402 maps to non-retryable payment_required
		const adapter402 = new OpenRouterAdapter({
			apiKey: 'sk-or-test',
			fetchFn: async () => new Response('Insufficient credits', { status: 402 }),
		});
		await expect(adapter402.complete(makeBaseRequest(), freeModel)).rejects.toMatchObject({
			code: 'payment_required',
			httpStatus: 402,
			retryable: false,
		});
	});

	it('WorkersAIAdapter rejects all 9 paid-only frontier models and calculates neuron usage on free models', async () => {
		const registry = new ModelRegistry();
		const freeModel = registry.getModel(
			'workers_ai',
			'@cf/qwen/qwen3-30b-a3b-fp8',
		) as ModelCapabilityProfile;

		const adapter = new WorkersAIAdapter({
			aiBinding: {
				run: async () => ({
					response: 'hello from edge',
					usage: { prompt_tokens: 1_000, completion_tokens: 200, total_tokens: 1_200 },
				}),
			},
		});

		const ok = await adapter.complete(makeBaseRequest(), freeModel);
		expect(ok.response.content).toBe('hello from edge');
		expect(ok.response.usage.neuronsUsed).toBeGreaterThan(0);

		for (const paidModelId of PAID_ONLY_WORKERS_AI_MODELS) {
			const paidProfile: ModelCapabilityProfile = {
				...freeModel,
				id: `workers_ai:${paidModelId}`,
				modelId: paidModelId,
				freeEligible: false,
				classification: 'paid_only',
			};
			await expect(adapter.complete(makeBaseRequest(), paidProfile)).rejects.toMatchObject({
				code: 'policy_blocked',
			});
		}
	});

	it('OpenAICompatibleAdapter supports SSE streaming and AbortSignal cancellation', async () => {
		const encoder = new TextEncoder();
		const sseBody = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					encoder.encode(
						'data: {"id":"s1","choices":[{"delta":{"content":"Hel"}}]}\n\n',
					),
				);
				controller.enqueue(
					encoder.encode(
						'data: {"id":"s1","choices":[{"delta":{"content":"ios"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n',
					),
				);
				controller.enqueue(encoder.encode('data: [DONE]\n\n'));
				controller.close();
			},
		});

		const registry = new ModelRegistry();
		const model = registry.getModel('groq', 'openai/gpt-oss-20b') as ModelCapabilityProfile;
		const adapter = new OpenAICompatibleAdapter({
			providerId: 'groq',
			baseUrl: 'https://api.groq.com/openai/v1',
			apiKey: 'test',
			fetchFn: async () => new Response(sseBody, { status: 200 }),
		});

		const chunks: string[] = [];
		let totalTokens = 0;
		for await (const chunk of adapter.stream(makeBaseRequest({ stream: true }), model)) {
			if (chunk.deltaContent) chunks.push(chunk.deltaContent);
			if (chunk.usage) totalTokens = chunk.usage.totalTokens;
		}
		expect(chunks.join('')).toBe('Helios');
		expect(totalTokens).toBe(12);

		// Pre-aborted AbortSignal produces normalized cancelled error
		const controller = new AbortController();
		controller.abort('user cancelled');
		const fakeAdapter = new DeterministicFakeAdapter('groq');
		await expect(
			fakeAdapter.complete(makeBaseRequest(), model, { signal: controller.signal }),
		).rejects.toMatchObject({ code: 'cancelled' });
	});
});

describe('Helios QuotaLedger: Atomic Reservations, Reset Windows & Conservative Reconciliation', () => {
	it('prevents concurrent oversubscription across RPM, TPM, and Workers AI neurons/day', async () => {
		const nowMs = Date.parse('2026-12-01T15:00:00.000Z');
		const ledger = new QuotaLedger({
			now: () => nowMs,
			policies: {
				groq: {
					rpm: 3,
					tpm: 8_000,
					rpd: 1_000,
					tpd: 200_000,
					hardThresholdRatio: 1.0,
				},
				workers_ai: {
					rpm: 300,
					neuronsPerDay: 1_000,
					hardThresholdRatio: 1.0,
				},
			},
		});

		// Fire 10 concurrent reservations against a strict RPM=3 ceiling
		const groqAttempts = await Promise.all(
			Array.from({ length: 10 }, (_, idx) =>
				Promise.resolve().then(() =>
					ledger.reserveQuota({
						userId: `agent-${idx}`,
						providerId: 'groq',
						modelId: 'openai/gpt-oss-120b',
						estimatedInputTokens: 500,
						estimatedOutputTokens: 500,
					}),
				),
			),
		);

		const grantedGroq = groqAttempts.filter((r) => r.granted);
		const deniedGroq = groqAttempts.filter((r) => !r.granted);
		expect(grantedGroq).toHaveLength(3);
		expect(deniedGroq).toHaveLength(7);
		expect(deniedGroq.every((d) => d.deniedDimension === 'rpm')).toBe(true);

		// Workers AI neurons/day atomic cap (1,000 neurons, 350 per request -> max 2 granted)
		const workersAttempts = await Promise.all(
			Array.from({ length: 5 }, (_, idx) =>
				Promise.resolve().then(() =>
					ledger.reserveQuota({
						userId: `agent-${idx}`,
						providerId: 'workers_ai',
						modelId: '@cf/qwen/qwen3-30b-a3b-fp8',
						estimatedInputTokens: 1_000,
						estimatedOutputTokens: 1_000,
						estimatedNeurons: 350,
					}),
				),
			),
		);
		expect(workersAttempts.filter((r) => r.granted)).toHaveLength(2);
		expect(
			workersAttempts
				.filter((r) => !r.granted)
				.every((d) => d.deniedDimension === 'neurons_per_day'),
		).toBe(true);

		// Releasing a reservation frees capacity immediately
		const firstId = grantedGroq[0].reservation?.id as string;
		expect(ledger.releaseReservation(firstId)).toBe(true);
		const nextAttempt = ledger.reserveQuota({
			userId: 'agent-retry',
			providerId: 'groq',
			modelId: 'openai/gpt-oss-120b',
			estimatedInputTokens: 500,
			estimatedOutputTokens: 500,
		});
		expect(nextAttempt.granted).toBe(true);
	});

	it('computes accurate UTC midnight and Gemini Pacific midnight reset windows', () => {
		// 2026-12-01 is PST (UTC-8): 2026-12-01T15:00:00Z is 07:00 PST on Dec 1.
		// Midnight PT start = 2026-12-01T08:00:00Z, end = 2026-12-02T08:00:00Z.
		const winterUtc = Date.parse('2026-12-01T15:00:00.000Z');
		const utcBounds = computeWindowBounds('daily_utc', winterUtc);
		expect(utcBounds.windowStartIso).toBe('2026-12-01T00:00:00.000Z');
		expect(utcBounds.windowEndIso).toBe('2026-12-02T00:00:00.000Z');

		const pacificBounds = computeWindowBounds('daily_pacific', winterUtc);
		expect(pacificBounds.windowStartIso).toBe('2026-12-01T08:00:00.000Z');
		expect(pacificBounds.windowEndIso).toBe('2026-12-02T08:00:00.000Z');
	});

	it('conservatively reconciles missing, ambiguous, or suspiciously-zero usage reports', () => {
		const ledger = new QuotaLedger();
		const res1 = ledger.reserveQuota({
			userId: 'u1',
			providerId: 'workers_ai',
			modelId: '@cf/qwen/qwen3-30b-a3b-fp8',
			estimatedInputTokens: 1_200,
			estimatedOutputTokens: 800,
			estimatedNeurons: 30,
		});
		expect(res1.granted).toBe(true);

		// Missing usage report -> conservatively charges full estimated tokens & neurons
		const recMissing = ledger.reconcileUsage({
			reservationId: res1.reservation!.id,
			usageMissing: true,
		});
		expect(recMissing.reconciled).toBe(true);
		expect(recMissing.conservativeFallbackApplied).toBe(true);
		expect(recMissing.usageSource).toBe('local_estimate');
		expect(recMissing.chargedInputTokens).toBe(1_200);
		expect(recMissing.chargedOutputTokens).toBe(800);
		expect(recMissing.chargedNeurons).toBe(30);

		// Suspicious zero report -> conservatively retains estimate
		const res2 = ledger.reserveQuota({
			userId: 'u1',
			providerId: 'groq',
			modelId: 'openai/gpt-oss-120b',
			estimatedInputTokens: 900,
			estimatedOutputTokens: 400,
		});
		const recZero = ledger.reconcileUsage({
			reservationId: res2.reservation!.id,
			actualInputTokens: 0,
			actualOutputTokens: 0,
		});
		expect(recZero.conservativeFallbackApplied).toBe(true);
		expect(recZero.chargedInputTokens).toBe(900);
		expect(recZero.chargedOutputTokens).toBe(400);

		// Authoritative live report -> reconciles accurately
		const res3 = ledger.reserveQuota({
			userId: 'u1',
			providerId: 'groq',
			modelId: 'openai/gpt-oss-120b',
			estimatedInputTokens: 900,
			estimatedOutputTokens: 400,
		});
		const recLive = ledger.reconcileUsage({
			reservationId: res3.reservation!.id,
			actualInputTokens: 650,
			actualOutputTokens: 210,
			source: 'live_provider_reported',
		});
		expect(recLive.conservativeFallbackApplied).toBe(false);
		expect(recLive.usageSource).toBe('live_provider_reported');
		expect(recLive.chargedInputTokens).toBe(650);
		expect(recLive.chargedOutputTokens).toBe(210);
	});
});

describe('Helios IntelligenceRouter: Selection, Failover, Safety Guards & WAITING_FOR_QUOTA', () => {
	it('skips Groq 8K TPM models for large prompts (>6,000 tokens) and routes to large-context free models', async () => {
		const costPolicyEngine = new CostPolicyEngine();
		const registry = new ModelRegistry();
		const ledger = new QuotaLedger();
		const groqAdapter = new DeterministicFakeAdapter('groq', {
			defaultBehavior: { content: 'from-groq' },
		});
		const openRouterAdapter = new DeterministicFakeAdapter('openrouter', {
			defaultBehavior: { content: 'from-openrouter-large-ctx' },
		});

		const router = new IntelligenceRouter({
			costPolicyEngine,
			registry,
			quotaCoordinator: createQuotaClientFromLedger(ledger),
			adapters: { groq: groqAdapter, openrouter: openRouterAdapter },
			sleep: async () => {},
		});

		// ~8,000 token prompt exceeds Groq's 6,000 maxRecommendedPromptTokens
		const hugePrompt = 'const x = 1234567890;\n'.repeat(1_500);
		const res = await router.complete(
			makeBaseRequest({
				messages: [{ role: 'user', content: hugePrompt }],
			}),
		);

		expect(res.providerId).toBe('openrouter');
		expect(res.content).toBe('from-openrouter-large-ctx');
		expect(groqAdapter.calls).toHaveLength(0);
		expect(openRouterAdapter.calls).toHaveLength(1);
	});

	it('falls back cleanly on HTTP 429 rate limits, records fallback history, and updates rolling metrics', async () => {
		let nowMs = Date.parse('2026-12-01T12:00:00.000Z');
		const costPolicyEngine = new CostPolicyEngine({ now: () => nowMs });
		const registry = new ModelRegistry();
		const ledger = new QuotaLedger({ now: () => nowMs });

		const groqAdapter = new DeterministicFakeAdapter('groq', {
			script: [
				{
					error: {
						code: 'rate_limited',
						httpStatus: 429,
						retryAfterMs: 30_000,
						message: 'Groq 429 Too Many Requests',
					},
				},
			],
		});
		const openRouterAdapter = new DeterministicFakeAdapter('openrouter', {
			defaultBehavior: { content: 'openrouter-fallback-ok', latencyMs: 85 },
		});
		const workersAiAdapter = new DeterministicFakeAdapter('workers_ai', {
			defaultBehavior: { content: 'workers-ai-ok', latencyMs: 40 },
		});

		const router = new IntelligenceRouter({
			costPolicyEngine,
			registry,
			quotaCoordinator: createQuotaClientFromLedger(ledger),
			adapters: {
				groq: groqAdapter,
				openrouter: openRouterAdapter,
				workers_ai: workersAiAdapter,
			},
			maxRetriesPerCandidate: 0,
			now: () => nowMs,
			sleep: async () => {},
		});

		const res = await router.complete(makeBaseRequest());
		expect(res.providerId).toBe('openrouter');
		expect(res.content).toBe('openrouter-fallback-ok');
		expect(res.fallbackCount).toBe(1);
		expect(res.fallbackChain).toHaveLength(1);
		expect(res.fallbackChain?.[0].fromProvider).toBe('groq');
		expect(res.fallbackChain?.[0].toProvider).toBe('openrouter');
		expect(res.fallbackChain?.[0].reason).toBe('rate_limited_429');

		// Rolling metrics recorded for both failed Groq model and succeeded OpenRouter model
		const orMetrics = registry.getModelMetrics('openrouter', res.modelId);
		expect(orMetrics.totalSuccesses).toBe(1);
		expect(orMetrics.successRate).toBe(1);
		expect(orMetrics.avgLatencyMs).toBeGreaterThanOrEqual(85);
	});

	it('strictly refuses to replay side-effectful tool operations when switching providers', async () => {
		const costPolicyEngine = new CostPolicyEngine();
		const registry = new ModelRegistry();
		const ledger = new QuotaLedger();

		const groqAdapter = new DeterministicFakeAdapter('groq', {
			script: [
				{
					error: {
						code: 'provider_error',
						httpStatus: 502,
						message: 'Upstream dropped after dispatch',
					},
				},
			],
		});
		const openRouterAdapter = new DeterministicFakeAdapter('openrouter', {
			defaultBehavior: { content: 'MUST_NOT_BE_CALLED' },
		});

		const router = new IntelligenceRouter({
			costPolicyEngine,
			registry,
			quotaCoordinator: createQuotaClientFromLedger(ledger),
			adapters: { groq: groqAdapter, openrouter: openRouterAdapter },
			sleep: async () => {},
		});

		// Case 1: explicit nonReplayableSideEffects: true
		await expect(
			router.complete(
				makeBaseRequest({
					nonReplayableSideEffects: true,
				}),
			),
		).rejects.toBeInstanceOf(NonReplayableSideEffectError);
		expect(groqAdapter.calls).toHaveLength(1);
		expect(openRouterAdapter.calls).toHaveLength(0);

		// Case 2: tool with replaySafe: false failing with ambiguous 500/timeout
		groqAdapter.enqueue({
			error: {
				code: 'timeout',
				message: 'Gateway timeout while executing tool call',
			},
		});
		await expect(
			router.complete(
				makeBaseRequest({
					tools: [
						{
							type: 'function',
							function: {
								name: 'git_push_branch',
								description: 'Push commit to remote',
								parameters: { type: 'object', properties: {} },
							},
							replaySafe: false,
						},
					],
				}),
			),
		).rejects.toBeInstanceOf(NonReplayableSideEffectError);
		expect(openRouterAdapter.calls).toHaveLength(0);
	});

	it('never silently switches providers mid-stream after yielding the first chunk', async () => {
		const costPolicyEngine = new CostPolicyEngine();
		const registry = new ModelRegistry();
		const ledger = new QuotaLedger();

		const groqAdapter = new DeterministicFakeAdapter('groq', {
			script: [
				{
					chunks: ['partial-1 ', 'partial-2'],
					failAfterChunks: 1,
					error: {
						code: 'provider_error',
						httpStatus: 500,
						message: 'Mid-stream disconnect',
					},
				},
			],
		});
		const openRouterAdapter = new DeterministicFakeAdapter('openrouter', {
			defaultBehavior: { chunks: ['should-never-run'] },
		});

		const router = new IntelligenceRouter({
			costPolicyEngine,
			registry,
			quotaCoordinator: createQuotaClientFromLedger(ledger),
			adapters: { groq: groqAdapter, openrouter: openRouterAdapter },
			sleep: async () => {},
		});

		const received: string[] = [];
		let caught: unknown;
		try {
			for await (const chunk of router.stream(makeBaseRequest({ stream: true }))) {
				if (chunk.deltaContent) received.push(chunk.deltaContent);
			}
		} catch (err) {
			caught = err;
		}

		expect(received).toEqual(['partial-1 ']);
		expect(caught).toBeDefined();
		expect(openRouterAdapter.calls).toHaveLength(0);
	});

	it('returns clean WAITING_FOR_QUOTA error and completeOrWait outcome when all eligible providers are exhausted', async () => {
		const nowMs = Date.parse('2026-12-01T14:00:00.000Z');
		const costPolicyEngine = new CostPolicyEngine({ now: () => nowMs });
		const registry = new ModelRegistry();
		const ledger = new QuotaLedger({
			now: () => nowMs,
			policies: {
				groq: { rpm: 1, rpd: 1, tpm: 8_000, tpd: 200_000, hardThresholdRatio: 1.0 },
				openrouter: { rpm: 1, rpd: 1, hardThresholdRatio: 1.0 },
				workers_ai: { rpm: 1, neuronsPerDay: 1, hardThresholdRatio: 1.0 },
			},
		});

		const groqAdapter = new DeterministicFakeAdapter('groq', {
			defaultBehavior: {
				error: {
					code: 'rate_limited',
					httpStatus: 429,
					retryAfterMs: 25_000,
					message: 'Groq exhausted',
				},
			},
		});
		const openRouterAdapter = new DeterministicFakeAdapter('openrouter', {
			defaultBehavior: {
				error: {
					code: 'quota_exhausted',
					httpStatus: 429,
					retryAfterMs: 45_000,
					message: 'OpenRouter daily 50 RPD exhausted',
				},
			},
		});

		const router = new IntelligenceRouter({
			costPolicyEngine,
			registry,
			quotaCoordinator: createQuotaClientFromLedger(ledger),
			adapters: {
				groq: groqAdapter,
				openrouter: openRouterAdapter,
			},
			maxRetriesPerCandidate: 0,
			now: () => nowMs,
			sleep: async () => {},
		});

		// Throwing path
		let caughtErr: unknown;
		try {
			await router.complete(makeBaseRequest());
		} catch (err) {
			caughtErr = err;
		}
		expect(caughtErr).toBeInstanceOf(WaitingForQuotaError);
		const waitingErr = caughtErr as WaitingForQuotaError;
		expect(waitingErr.code).toBe('WAITING_FOR_QUOTA');
		expect(waitingErr.retryAfterMs).toBe(25_000);
		expect(waitingErr.resumeAt).toBe(new Date(nowMs + 25_000).toISOString());
		expect(waitingErr.exhaustedProviders.length).toBeGreaterThanOrEqual(2);

		// Non-throwing completeOrWait path
		const outcome = await router.completeOrWait(makeBaseRequest());
		expect(outcome.status).toBe('WAITING_FOR_QUOTA');
		if (outcome.status === 'WAITING_FOR_QUOTA') {
			expect(outcome.retryAfterMs).toBeGreaterThan(0);
			expect(outcome.exhaustedProviders.length).toBeGreaterThanOrEqual(2);
		}
	});

	it('blocks all 9 paid Workers AI models, non-:free OpenRouter models, EEA Gemini, NIM prototyping, and kill switches at router layer', async () => {
		const costPolicyEngine = new CostPolicyEngine();
		const registry = new ModelRegistry();
		const ledger = new QuotaLedger();

		const router = new IntelligenceRouter({
			costPolicyEngine,
			registry,
			quotaCoordinator: createQuotaClientFromLedger(ledger),
			adapters: {
				groq: new DeterministicFakeAdapter('groq'),
				openrouter: new DeterministicFakeAdapter('openrouter'),
				workers_ai: new DeterministicFakeAdapter('workers_ai'),
				gemini: new DeterministicFakeAdapter('gemini'),
				nvidia_nim: new DeterministicFakeAdapter('nvidia_nim'),
			},
			sleep: async () => {},
		});

		// Reject all 9 paid Workers AI frontier models
		for (const paidModel of PAID_ONLY_WORKERS_AI_MODELS) {
			await expect(
				router.complete(makeBaseRequest({ model: paidModel })),
			).rejects.toBeInstanceOf(CostPolicyBlockedError);
		}

		// Reject non-:free OpenRouter model
		await expect(
			router.complete(makeBaseRequest({ model: 'openrouter:anthropic/claude-sonnet-4' })),
		).rejects.toBeInstanceOf(CostPolicyBlockedError);

		// Enable Gemini & NIM in registry to verify CostPolicyEngine still enforces EEA & prototyping gates
		registry.setProviderModelsEnabled('gemini', true);
		registry.setProviderModelsEnabled('nvidia_nim', true);

		await expect(
			router.complete(
				makeBaseRequest({
					model: 'gemini:gemini-2.5-flash-lite',
					dataGovernance: {
						region: 'FR',
						isEeaOrUkOrCh: true,
						confidentialRepo: false,
						containsPiiOrSecrets: false,
						allowTrainingOnInputs: false,
						allowPrototypingProviders: false,
					},
				}),
			),
		).rejects.toMatchObject({
			code: 'COST_POLICY_BLOCKED',
			reasonCode: 'BLOCKED_REGIONAL_POLICY',
		});

		await expect(
			router.complete(
				makeBaseRequest({
					model: 'nvidia_nim:meta/llama-3.3-70b-instruct',
				}),
			),
		).rejects.toMatchObject({
			code: 'COST_POLICY_BLOCKED',
			reasonCode: 'BLOCKED_PROTOTYPING_POLICY',
		});

		// Global kill switch halts routing immediately
		costPolicyEngine.setGlobalKillSwitch(true, { reason: 'Emergency stop' });
		await expect(router.complete(makeBaseRequest())).rejects.toMatchObject({
			code: 'COST_POLICY_BLOCKED',
			reasonCode: 'BLOCKED_GLOBAL_KILL_SWITCH',
		});

		// Clear global, enable per-provider kill switch on Groq -> routes to OpenRouter
		costPolicyEngine.setGlobalKillSwitch(false);
		costPolicyEngine.setProviderKillSwitch('groq', true, { reason: 'Groq disabled' });
		const routedAfterGroqKill = await router.complete(makeBaseRequest());
		expect(routedAfterGroqKill.providerId).toBe('openrouter');
	});

	it('serves /models and /chat/completions (JSON + SSE + 403/429 error mapping) via OpenAI-compatible Hono router', async () => {
		const costPolicyEngine = new CostPolicyEngine();
		const registry = new ModelRegistry();
		const ledger = new QuotaLedger();
		const groqAdapter = new DeterministicFakeAdapter('groq', {
			defaultBehavior: {
				content: 'Hello from OpenAI-compat router',
				chunks: ['Hello ', 'stream!'],
			},
		});

		const router = new IntelligenceRouter({
			costPolicyEngine,
			registry,
			quotaCoordinator: createQuotaClientFromLedger(ledger),
			adapters: { groq: groqAdapter },
			sleep: async () => {},
		});

		const app = createOpenAICompatRouter({
			router,
			authenticate: (c) => {
				const auth = c.req.header('authorization');
				if (auth !== 'Bearer valid-sandbox-token') {
					return { ok: false, error: 'Invalid sandbox token', status: 401 };
				}
				return { ok: true, userId: 'u-sandbox', projectId: 'p-1' };
			},
		});

		// 1. Unauthorized blocked with 401
		const unauthRes = await app.request('/models');
		expect(unauthRes.status).toBe(401);

		// 2. GET /models lists virtual helios/auto-free and free-eligible models only
		const modelsRes = await app.request('/models', {
			headers: { Authorization: 'Bearer valid-sandbox-token' },
		});
		expect(modelsRes.status).toBe(200);
		const modelsBody = (await modelsRes.json()) as {
			object: string;
			data: Array<{ id: string }>;
		};
		expect(modelsBody.object).toBe('list');
		expect(modelsBody.data.some((m) => m.id === 'helios/auto-free')).toBe(true);
		expect(
			modelsBody.data.some((m) =>
				PAID_ONLY_WORKERS_AI_MODELS.includes(m.id as (typeof PAID_ONLY_WORKERS_AI_MODELS)[number]),
			),
		).toBe(false);

		// 3. Non-streaming POST /chat/completions
		const completionRes = await app.request('/chat/completions', {
			method: 'POST',
			headers: {
				Authorization: 'Bearer valid-sandbox-token',
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				model: 'helios/auto-free',
				messages: [{ role: 'user', content: 'Say hi' }],
			}),
		});
		expect(completionRes.status).toBe(200);
		expect(completionRes.headers.get('x-helios-provider')).toBe('groq');
		const completionBody = (await completionRes.json()) as {
			object: string;
			choices: Array<{ message: { content: string } }>;
		};
		expect(completionBody.object).toBe('chat.completion');
		expect(completionBody.choices[0].message.content).toBe('Hello from OpenAI-compat router');

		// 4. Streaming SSE POST /chat/completions
		const streamRes = await app.request('/chat/completions', {
			method: 'POST',
			headers: {
				Authorization: 'Bearer valid-sandbox-token',
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				model: 'helios/auto-free',
				stream: true,
				messages: [{ role: 'user', content: 'Stream hi' }],
			}),
		});
		expect(streamRes.status).toBe(200);
		expect(streamRes.headers.get('content-type')).toContain('text/event-stream');
		const sseText = await streamRes.text();
		expect(sseText).toContain('Hello ');
		expect(sseText).toContain('stream!');
		expect(sseText).toContain('data: [DONE]');

		// 5. Paid model request rejected with HTTP 403
		const paidRes = await app.request('/chat/completions', {
			method: 'POST',
			headers: {
				Authorization: 'Bearer valid-sandbox-token',
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
				messages: [{ role: 'user', content: 'Try paid model' }],
			}),
		});
		expect(paidRes.status).toBe(403);
		const paidErr = (await paidRes.json()) as { error: { code: string } };
		expect(paidErr.error.code).toBe('BLOCKED_PAID_MODEL');

		// 6. Quota exhaustion maps to HTTP 429 with WAITING_FOR_QUOTA & Retry-After
		groqAdapter.setDefaultBehavior({
			error: {
				code: 'rate_limited',
				httpStatus: 429,
				retryAfterMs: 18_000,
				message: 'Groq rate limit hit',
			},
		});
		const quotaRes = await app.request('/chat/completions', {
			method: 'POST',
			headers: {
				Authorization: 'Bearer valid-sandbox-token',
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				model: 'helios/auto-free',
				messages: [{ role: 'user', content: 'Trigger quota wait' }],
			}),
		});
		expect(quotaRes.status).toBe(429);
		expect(quotaRes.headers.get('retry-after')).toBe('18');
		const quotaBody = (await quotaRes.json()) as { error: { code: string } };
		expect(quotaBody.error.code).toBe('WAITING_FOR_QUOTA');
	});
});
