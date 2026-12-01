/**
 * Helios OpenAI-Compatible Hono Sub-Router (`/chat/completions` & `/models`)
 *
 * Exposes a standard OpenAI-compatible HTTP/SSE API backed 100% by Helios's
 * `IntelligenceRouter` (with full zero-cost policy enforcement, quota accounting,
 * and automatic free-tier failover) for OpenCode sandboxes and external harnesses.
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type {
	DataGovernanceTags,
	InferenceMessage,
	InferenceRequest,
	InferenceResponseFormat,
	InferenceToolChoice,
	InferenceToolDefinition,
} from '../../../shared/helios/intelligence';
import {
	ContextWindowExceededError,
	CostPolicyBlockedError,
	IntelligenceRouter,
	IntelligenceRouterError,
	NonReplayableSideEffectError,
	WaitingForQuotaError,
} from './router';

const OpenAIMessageContentPartSchema = z.discriminatedUnion('type', [
	z.object({
		type: z.literal('text'),
		text: z.string(),
	}),
	z.object({
		type: z.literal('image_url'),
		image_url: z.object({
			url: z.string().min(1),
			detail: z.enum(['auto', 'low', 'high']).optional(),
		}),
	}),
]);

const OpenAIToolCallSchema = z.object({
	id: z.string().min(1),
	type: z.literal('function'),
	function: z.object({
		name: z.string().min(1),
		arguments: z.string(),
	}),
});

const OpenAIMessageSchema = z.object({
	role: z.enum(['system', 'user', 'assistant', 'tool']),
	content: z.union([z.string(), z.array(OpenAIMessageContentPartSchema), z.null()]).default(''),
	name: z.string().optional(),
	tool_call_id: z.string().optional(),
	tool_calls: z.array(OpenAIToolCallSchema).optional(),
});

const OpenAIToolSchema = z.object({
	type: z.literal('function'),
	function: z.object({
		name: z.string().min(1),
		description: z.string().optional(),
		parameters: z.record(z.string(), z.unknown()).default({}),
		strict: z.boolean().optional(),
	}),
	replay_safe: z.boolean().optional(),
});

const OpenAIResponseFormatSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('text') }),
	z.object({ type: z.literal('json_object') }),
	z.object({
		type: z.literal('json_schema'),
		json_schema: z.object({
			name: z.string().min(1),
			description: z.string().optional(),
			schema: z.record(z.string(), z.unknown()),
			strict: z.boolean().optional(),
		}),
	}),
]);

const OpenAIToolChoiceSchema = z.union([
	z.enum(['auto', 'none', 'required']),
	z.object({
		type: z.literal('function'),
		function: z.object({ name: z.string().min(1) }),
	}),
]);

const OpenAIChatCompletionRequestSchema = z.object({
	model: z.string().min(1).default('helios/auto-free'),
	messages: z.array(OpenAIMessageSchema).min(1),
	tools: z.array(OpenAIToolSchema).optional(),
	tool_choice: OpenAIToolChoiceSchema.optional(),
	response_format: OpenAIResponseFormatSchema.optional(),
	temperature: z.number().min(0).max(2).optional(),
	max_tokens: z.number().int().positive().optional(),
	max_completion_tokens: z.number().int().positive().optional(),
	stream: z.boolean().default(false),
	user: z.string().optional(),
	// Optional Helios extensions passed cleanly via headers or JSON body
	helios_non_replayable_side_effects: z.boolean().optional(),
	helios_region: z.string().optional(),
	helios_confidential_repo: z.boolean().optional(),
});

export interface OpenAICompatAuthResult {
	ok: boolean;
	userId?: string;
	projectId?: string;
	taskId?: string;
	error?: string;
	status?: 401 | 403;
}

export interface OpenAICompatRouterOptions {
	router?: IntelligenceRouter;
	getRouter?: (c: Context) => IntelligenceRouter | Promise<IntelligenceRouter>;
	authenticate?: (c: Context) => OpenAICompatAuthResult | Promise<OpenAICompatAuthResult>;
	defaultDataGovernance?: Partial<DataGovernanceTags>;
}

function mapOpenAIErrorResponse(
	c: Context,
	error: unknown,
): Response {
	if (error instanceof WaitingForQuotaError) {
		const retryAfterSeconds = Math.max(1, Math.ceil(error.retryAfterMs / 1_000));
		return c.json(
			{
				error: {
					message: error.message,
					type: 'waiting_for_quota',
					code: 'WAITING_FOR_QUOTA',
					retry_after_ms: error.retryAfterMs,
					resume_at: error.resumeAt,
					exhausted_providers: error.exhaustedProviders,
				},
			},
			429,
			{
				'Retry-After': String(retryAfterSeconds),
				'X-Helios-Status': 'WAITING_FOR_QUOTA',
			},
		);
	}

	if (error instanceof CostPolicyBlockedError) {
		return c.json(
			{
				error: {
					message: error.message,
					type: 'cost_policy_error',
					code: error.reasonCode,
					alternative_hint: error.decision.alternativeHint,
				},
			},
			403,
		);
	}

	if (error instanceof NonReplayableSideEffectError) {
		return c.json(
			{
				error: {
					message: error.message,
					type: 'non_replayable_side_effect',
					code: 'NON_REPLAYABLE_SIDE_EFFECT',
					provider: error.providerId,
					model: error.modelId,
				},
			},
			409,
		);
	}

	if (error instanceof ContextWindowExceededError) {
		return c.json(
			{
				error: {
					message: error.message,
					type: 'invalid_request_error',
					code: 'context_length_exceeded',
				},
			},
			400,
		);
	}

	if (error instanceof IntelligenceRouterError) {
		const status = error.httpStatus === 400 || error.httpStatus === 403 || error.httpStatus === 409 || error.httpStatus === 429 || error.httpStatus === 502 || error.httpStatus === 503
			? error.httpStatus
			: 500;
		return c.json(
			{
				error: {
					message: error.message,
					type: 'router_error',
					code: error.code,
				},
			},
			status,
		);
	}

	return c.json(
		{
			error: {
				message: error instanceof Error ? error.message : 'Internal router error',
				type: 'server_error',
				code: 'internal_error',
			},
		},
		500,
	);
}

/**
 * Creates a mountable Hono sub-router implementing OpenAI-compatible
 * `GET /models` and `POST /chat/completions` (both JSON and SSE streaming).
 */
export function createOpenAICompatRouter(options: OpenAICompatRouterOptions): Hono {
	const app = new Hono();

	const resolveRouter = async (c: Context): Promise<IntelligenceRouter> => {
		if (options.getRouter) {
			return await options.getRouter(c);
		}
		if (options.router) {
			return options.router;
		}
		throw new Error('OpenAICompatRouter requires either `router` or `getRouter`.');
	};

	// Optional scoped auth middleware (e.g. Bearer HELIOS_SANDBOX_TOKEN verification)
	app.use('*', async (c, next) => {
		if (options.authenticate) {
			const auth = await options.authenticate(c);
			if (!auth.ok) {
				return c.json(
					{
						error: {
							message: auth.error ?? 'Unauthorized',
							type: 'authentication_error',
							code: 'unauthorized',
						},
					},
					auth.status ?? 401,
				);
			}
			c.set('heliosAuth' as never, auth as never);
		}
		await next();
	});

	app.get('/models', async (c) => {
		const router = await resolveRouter(c);
		const costPolicy = router.getCostPolicyEngine().getPolicy();
		const models = router.getRegistry().listModels({
			enabledOnly: true,
			freeOnly: costPolicy.FREE_ONLY,
		});

		const created = Math.floor(Date.now() / 1_000);
		const data = [
			{
				id: 'helios/auto-free',
				object: 'model',
				created,
				owned_by: 'helios',
				helios: {
					virtual: true,
					freeOnly: costPolicy.FREE_ONLY,
					strategy: 'free_priority',
				},
			},
			...models.map((m) => ({
				id: m.id,
				object: 'model',
				created,
				owned_by: m.providerId,
				helios: {
					providerId: m.providerId,
					modelId: m.modelId,
					displayName: m.displayName,
					freeEligible: m.freeEligible,
					contextWindow: m.contextWindow,
					maxOutputTokens: m.maxOutputTokens,
					supportsToolCalls: m.supportsToolCalls,
					supportsStructuredOutput: m.supportsStructuredOutput,
					supportsStreaming: m.supportsStreaming,
					qualityTier: m.qualityTier,
					latencyTier: m.latencyTier,
				},
			})),
		];

		return c.json({
			object: 'list',
			data,
		});
	});

	app.post('/chat/completions', async (c) => {
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch {
			return c.json(
				{
					error: {
						message: 'Invalid JSON request body',
						type: 'invalid_request_error',
						code: 'invalid_json',
					},
				},
				400,
			);
		}

		const parsed = OpenAIChatCompletionRequestSchema.safeParse(rawBody);
		if (!parsed.success) {
			return c.json(
				{
					error: {
						message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
						type: 'invalid_request_error',
						code: 'invalid_parameters',
					},
				},
				400,
			);
		}

		const payload = parsed.data;
		const router = await resolveRouter(c);
		const auth = c.get('heliosAuth' as never) as OpenAICompatAuthResult | undefined;

		const messages: InferenceMessage[] = payload.messages.map((m) => ({
			role: m.role,
			content: m.content,
			name: m.name,
			toolCallId: m.tool_call_id,
			toolCalls: m.tool_calls,
		}));

		const tools: InferenceToolDefinition[] | undefined = payload.tools?.map((t) => ({
			type: 'function',
			function: t.function,
			replaySafe: t.replay_safe ?? true,
		}));

		const regionHeader = c.req.header('x-helios-region') ?? payload.helios_region;
		const confidentialHeader =
			c.req.header('x-helios-confidential-repo') === 'true' ||
			payload.helios_confidential_repo === true;
		const nonReplayableHeader =
			c.req.header('x-helios-non-replayable') === 'true' ||
			payload.helios_non_replayable_side_effects === true;

		const dataGovernance: DataGovernanceTags = {
			isEeaOrUkOrCh: options.defaultDataGovernance?.isEeaOrUkOrCh ?? false,
			confidentialRepo:
				confidentialHeader || (options.defaultDataGovernance?.confidentialRepo ?? false),
			containsPiiOrSecrets: options.defaultDataGovernance?.containsPiiOrSecrets ?? false,
			allowTrainingOnInputs: options.defaultDataGovernance?.allowTrainingOnInputs ?? false,
			allowPrototypingProviders:
				options.defaultDataGovernance?.allowPrototypingProviders ?? false,
			region: regionHeader ?? options.defaultDataGovernance?.region,
			allowedRegions: options.defaultDataGovernance?.allowedRegions,
		};

		const inferenceRequest: InferenceRequest = {
			requestId: c.req.header('x-request-id') ?? `oai-${crypto.randomUUID()}`,
			userId: auth?.userId ?? payload.user,
			projectId: auth?.projectId ?? c.req.header('x-helios-project-id'),
			taskId: auth?.taskId ?? c.req.header('x-helios-task-id'),
			messages,
			model: payload.model,
			tools,
			toolChoice: payload.tool_choice as InferenceToolChoice | undefined,
			responseFormat: payload.response_format as InferenceResponseFormat | undefined,
			temperature: payload.temperature,
			maxTokens: payload.max_completion_tokens ?? payload.max_tokens,
			stream: payload.stream,
			nonReplayableSideEffects: nonReplayableHeader,
			dataGovernance,
		};

		// Non-streaming JSON response
		if (!payload.stream) {
			try {
				const result = await router.complete(inferenceRequest, {
					signal: c.req.raw.signal,
				});
				const created = Math.floor(Date.parse(result.createdAt) / 1_000);

				return c.json(
					{
						id: result.id,
						object: 'chat.completion',
						created,
						model: `${result.providerId}:${result.modelId}`,
						choices: [
							{
								index: 0,
								message: {
									role: 'assistant',
									content: result.content,
									...(result.toolCalls ? { tool_calls: result.toolCalls } : {}),
								},
								finish_reason: result.finishReason,
							},
						],
						usage: {
							prompt_tokens: result.usage.promptTokens,
							completion_tokens: result.usage.completionTokens,
							total_tokens: result.usage.totalTokens,
						},
					},
					200,
					{
						'X-Helios-Provider': result.providerId,
						'X-Helios-Model': result.modelId,
						'X-Helios-Fallbacks': String(result.fallbackCount),
						'X-Helios-Usage-Source': result.usage.source,
					},
				);
			} catch (error) {
				return mapOpenAIErrorResponse(c, error);
			}
		}

		// Streaming SSE response — prefetch first chunk so pre-stream policy/quota errors
		// return proper HTTP 403/429 JSON responses instead of a broken 200 text/event-stream!
		const streamIterable = router.stream(inferenceRequest, {
			signal: c.req.raw.signal,
		});
		const iterator = streamIterable[Symbol.asyncIterator]();

		let firstStep: IteratorResult<import('../../../shared/helios/intelligence').InferenceStreamChunk>;
		try {
			firstStep = await iterator.next();
		} catch (error) {
			return mapOpenAIErrorResponse(c, error);
		}

		const encoder = new TextEncoder();
		const formatSseChunk = (
			chunk: import('../../../shared/helios/intelligence').InferenceStreamChunk,
		): Uint8Array => {
			const created = Math.floor(Date.parse(chunk.createdAt) / 1_000);
			const ssePayload = {
				id: chunk.id,
				object: 'chat.completion.chunk',
				created,
				model: `${chunk.providerId}:${chunk.modelId}`,
				choices: [
					{
						index: 0,
						delta: {
							...(chunk.sequence === 0 ? { role: 'assistant' } : {}),
							...(chunk.deltaContent !== undefined
								? { content: chunk.deltaContent }
								: {}),
							...(chunk.deltaToolCalls !== undefined
								? { tool_calls: chunk.deltaToolCalls }
								: {}),
						},
						finish_reason: chunk.finishReason ?? null,
					},
				],
				...(chunk.usage
					? {
							usage: {
								prompt_tokens: chunk.usage.promptTokens,
								completion_tokens: chunk.usage.completionTokens,
								total_tokens: chunk.usage.totalTokens,
							},
						}
					: {}),
			};
			return encoder.encode(`data: ${JSON.stringify(ssePayload)}\n\n`);
		};

		const stream = new ReadableStream<Uint8Array>({
			async start(controller) {
				try {
					if (!firstStep.done) {
						controller.enqueue(formatSseChunk(firstStep.value));
					}
					while (true) {
						const next = await iterator.next();
						if (next.done) break;
						controller.enqueue(formatSseChunk(next.value));
					}
					controller.enqueue(encoder.encode('data: [DONE]\n\n'));
					controller.close();
				} catch (err) {
					const errPayload = {
						error: {
							message: err instanceof Error ? err.message : String(err),
							type: 'stream_error',
						},
					};
					controller.enqueue(encoder.encode(`data: ${JSON.stringify(errPayload)}\n\n`));
					controller.enqueue(encoder.encode('data: [DONE]\n\n'));
					controller.close();
				}
			},
			async cancel() {
				if (iterator.return) {
					await iterator.return();
				}
			},
		});

		const firstProvider = !firstStep.done ? firstStep.value.providerId : 'unknown';
		const firstModel = !firstStep.done ? firstStep.value.modelId : 'unknown';

		return new Response(stream, {
			status: 200,
			headers: {
				'Content-Type': 'text/event-stream; charset=utf-8',
				'Cache-Control': 'no-cache, no-transform',
				Connection: 'keep-alive',
				'X-Helios-Provider': firstProvider,
				'X-Helios-Model': firstModel,
			},
		});
	});

	return app;
}
