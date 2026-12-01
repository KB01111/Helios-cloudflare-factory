/**
 * Helios Multi-Provider Inference Adapters
 *
 * Normalized provider adapter interface and concrete adapters for:
 * - Groq (`GroqAdapter`)
 * - Cloudflare Workers AI (`WorkersAIAdapter`, strictly excluding the 9 paid frontier models)
 * - OpenRouter (`OpenRouterAdapter`, enforcing `:free` suffix, `allow_fallbacks: false`, HTTP 402 guard)
 * - Google Gemini (`GeminiAdapter`)
 * - NVIDIA NIM (`NvidiaNimAdapter`)
 * - Custom OpenAI-compatible / Ollama (`OpenAICompatibleAdapter`)
 * - Deterministic testing (`DeterministicFakeAdapter`)
 *
 * Always injects `cf-aig-no-wholesale: true` whenever routing through Cloudflare AI Gateway
 * to disable Unified Billing fallback.
 */

import type {
	FallbackReason,
	InferenceFinishReason,
	InferenceMessage,
	InferenceProviderId,
	InferenceRequest,
	InferenceResponse,
	InferenceStreamChunk,
	InferenceToolCall,
	InferenceToolCallDelta,
	InferenceUsage,
	ModelCapabilityProfile,
} from '../../../shared/helios/intelligence';
import {
	isFreeEligibleWorkersAiModel,
	isOpenRouterFreeModel,
	isPaidOnlyWorkersAiModel,
} from '../cost-policy/catalog';
import { estimateNeuronsForModel, estimatePromptTokens } from './registry';

export const AI_GATEWAY_NO_WHOLESALE_HEADER = 'cf-aig-no-wholesale';

export type NormalizedProviderErrorCode =
	| 'rate_limited'
	| 'quota_exhausted'
	| 'context_exceeded'
	| 'auth_failed'
	| 'payment_required'
	| 'provider_error'
	| 'timeout'
	| 'cancelled'
	| 'policy_blocked';

export interface ProviderAdapterErrorOptions {
	code: NormalizedProviderErrorCode;
	providerId: InferenceProviderId;
	modelId: string;
	message: string;
	httpStatus?: number;
	retryAfterMs?: number;
	retryable?: boolean;
	fallbackReason?: FallbackReason;
	providerHeaders?: Record<string, string>;
	cause?: unknown;
}

export class ProviderAdapterError extends Error {
	readonly code: NormalizedProviderErrorCode;
	readonly providerId: InferenceProviderId;
	readonly modelId: string;
	readonly httpStatus?: number;
	readonly retryAfterMs?: number;
	readonly retryable: boolean;
	readonly fallbackReason: FallbackReason;
	readonly providerHeaders?: Record<string, string>;

	constructor(options: ProviderAdapterErrorOptions) {
		super(options.message);
		this.name = 'ProviderAdapterError';
		this.code = options.code;
		this.providerId = options.providerId;
		this.modelId = options.modelId;
		this.httpStatus = options.httpStatus;
		this.retryAfterMs = options.retryAfterMs;
		this.retryable = options.retryable ?? isDefaultRetryable(options.code);
		this.fallbackReason = options.fallbackReason ?? mapErrorCodeToFallbackReason(options.code);
		this.providerHeaders = options.providerHeaders;
		if (options.cause !== undefined) {
			(this as { cause?: unknown }).cause = options.cause;
		}
	}
}

function isDefaultRetryable(code: NormalizedProviderErrorCode): boolean {
	switch (code) {
		case 'rate_limited':
		case 'provider_error':
		case 'timeout':
			return true;
		case 'quota_exhausted':
		case 'context_exceeded':
		case 'auth_failed':
		case 'payment_required':
		case 'cancelled':
		case 'policy_blocked':
			return false;
	}
}

function mapErrorCodeToFallbackReason(code: NormalizedProviderErrorCode): FallbackReason {
	switch (code) {
		case 'rate_limited':
			return 'rate_limited_429';
		case 'quota_exhausted':
			return 'quota_exhausted';
		case 'context_exceeded':
			return 'payload_too_large_413';
		case 'payment_required':
			return 'payment_required_402';
		case 'timeout':
			return 'timeout';
		case 'policy_blocked':
		case 'auth_failed':
			return 'policy_blocked';
		case 'cancelled':
			return 'network_error';
		case 'provider_error':
		default:
			return 'server_error_5xx';
	}
}

export interface AIGatewayRoutingConfig {
	/** Full base URL override, e.g. `https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/{provider}` */
	baseUrl?: string;
	accountId?: string;
	gatewayId?: string;
	/** Optional AI Gateway authentication token (`cf-aig-authorization`). */
	gatewayToken?: string;
	/** Optional BYOK alias (only valid on provider-passthrough endpoints). */
	byokAlias?: string;
}

export interface AdapterCallContext {
	signal?: AbortSignal;
	aiGateway?: AIGatewayRoutingConfig;
	fetchFn?: typeof fetch;
	timeoutMs?: number;
	freeOnly?: boolean;
}

export interface AdapterCompletionResult {
	response: InferenceResponse;
	rawHeaders?: Record<string, string>;
	providerRequestId?: string;
}

export interface InferenceProviderAdapter {
	readonly providerId: InferenceProviderId;
	complete(
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		ctx?: AdapterCallContext,
	): Promise<AdapterCompletionResult>;
	stream(
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		ctx?: AdapterCallContext,
	): AsyncIterable<InferenceStreamChunk>;
}

/**
 * Builds mandatory AI Gateway headers. ALWAYS enforces `cf-aig-no-wholesale: true`
 * so Cloudflare AI Gateway never falls back to Unified Billing.
 */
export function buildAIGatewayHeaders(
	aiGateway?: AIGatewayRoutingConfig,
): Record<string, string> {
	if (!aiGateway) {
		return {};
	}
	const headers: Record<string, string> = {
		[AI_GATEWAY_NO_WHOLESALE_HEADER]: 'true',
	};
	if (aiGateway.gatewayToken) {
		headers['cf-aig-authorization'] = `Bearer ${aiGateway.gatewayToken}`;
	}
	if (aiGateway.byokAlias) {
		headers['cf-aig-byok-alias'] = aiGateway.byokAlias;
	}
	return headers;
}

export function isAIGatewayUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return parsed.hostname === 'gateway.ai.cloudflare.com';
	} catch {
		return false;
	}
}

/**
 * Parses an HTTP `Retry-After` header (either integer seconds or HTTP-date)
 * into milliseconds relative to `nowMs`.
 */
export function parseRetryAfterMs(
	headerValue: string | null | undefined,
	nowMs: number = Date.now(),
): number | undefined {
	if (!headerValue) return undefined;
	const trimmed = headerValue.trim();
	if (!trimmed) return undefined;

	const numericSeconds = Number(trimmed);
	if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
		return Math.ceil(numericSeconds * 1_000);
	}

	const parsedDateMs = Date.parse(trimmed);
	if (Number.isFinite(parsedDateMs)) {
		return Math.max(0, parsedDateMs - nowMs);
	}

	return undefined;
}

export function extractProviderRateLimitHeaders(headers: Headers): Record<string, string> {
	const captured: Record<string, string> = {};
	const interestingPrefixes = ['retry-after', 'x-ratelimit-', 'x-request-id', 'x-aig-', 'cf-aig-'];
	headers.forEach((value, key) => {
		const lower = key.toLowerCase();
		if (interestingPrefixes.some((prefix) => lower.startsWith(prefix))) {
			captured[lower] = value;
		}
	});
	return captured;
}

// ========================================
// OPENAI-COMPATIBLE WIRE TYPES
// ========================================

interface OpenAIWireMessage {
	role: 'system' | 'user' | 'assistant' | 'tool';
	content:
		| string
		| Array<
				| { type: 'text'; text: string }
				| { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }
		  >
		| null;
	name?: string;
	tool_call_id?: string;
	tool_calls?: Array<{
		id: string;
		type: 'function';
		function: { name: string; arguments: string };
	}>;
}

interface OpenAIWireCompletionResponse {
	id?: string;
	model?: string;
	choices?: Array<{
		index?: number;
		finish_reason?: string | null;
		message?: {
			role?: string;
			content?: string | null;
			tool_calls?: Array<{
				id?: string;
				type?: string;
				function?: { name?: string; arguments?: string };
			}>;
		};
	}>;
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
		prompt_tokens_details?: {
			cached_tokens?: number;
		};
	};
}

interface OpenAIWireStreamChunk {
	id?: string;
	model?: string;
	choices?: Array<{
		index?: number;
		finish_reason?: string | null;
		delta?: {
			content?: string | null;
			tool_calls?: Array<{
				index?: number;
				id?: string;
				type?: 'function';
				function?: { name?: string; arguments?: string };
			}>;
		};
	}>;
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
		prompt_tokens_details?: {
			cached_tokens?: number;
		};
	};
}

function toWireMessages(messages: readonly InferenceMessage[]): OpenAIWireMessage[] {
	return messages.map((m) => {
		const wire: OpenAIWireMessage = {
			role: m.role,
			content: m.content,
		};
		if (m.name) wire.name = m.name;
		if (m.toolCallId) wire.tool_call_id = m.toolCallId;
		if (m.toolCalls && m.toolCalls.length > 0) {
			wire.tool_calls = m.toolCalls.map((tc) => ({
				id: tc.id,
				type: 'function',
				function: {
					name: tc.function.name,
					arguments: tc.function.arguments,
				},
			}));
		}
		return wire;
	});
}

function normalizeFinishReason(raw: string | null | undefined): InferenceFinishReason {
	switch (raw) {
		case 'stop':
			return 'stop';
		case 'length':
		case 'max_tokens':
			return 'length';
		case 'tool_calls':
		case 'function_call':
			return 'tool_calls';
		case 'content_filter':
			return 'content_filter';
		default:
			return 'stop';
	}
}

function parseJsonStructuredOutput(
	content: string,
	responseFormat?: InferenceRequest['responseFormat'],
): Record<string, unknown> | undefined {
	if (!responseFormat || responseFormat.type === 'text') {
		return undefined;
	}
	const trimmed = content.trim();
	if (!trimmed) return undefined;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// Leave structuredOutput undefined if provider returned malformed JSON.
	}
	return undefined;
}

function classifyHttpError(
	providerId: InferenceProviderId,
	modelId: string,
	status: number,
	bodyText: string,
	headers: Headers,
): ProviderAdapterError {
	const providerHeaders = extractProviderRateLimitHeaders(headers);
	const retryAfterMs = parseRetryAfterMs(headers.get('retry-after'));
	const lowerBody = bodyText.toLowerCase();

	if (status === 401 || status === 403) {
		return new ProviderAdapterError({
			code: 'auth_failed',
			providerId,
			modelId,
			httpStatus: status,
			message: `Authentication/authorization failed on ${providerId} (${status}): ${bodyText.slice(0, 300)}`,
			retryable: false,
			providerHeaders,
		});
	}

	if (status === 402) {
		return new ProviderAdapterError({
			code: 'payment_required',
			providerId,
			modelId,
			httpStatus: 402,
			message: `Payment required (HTTP 402) on ${providerId}/${modelId} — blocked to preserve $0 spend: ${bodyText.slice(0, 300)}`,
			retryable: false,
			providerHeaders,
		});
	}

	if (
		status === 413 ||
		(status === 400 &&
			(lowerBody.includes('context length') ||
				lowerBody.includes('maximum context') ||
				lowerBody.includes('token limit') ||
				lowerBody.includes('too large')))
	) {
		return new ProviderAdapterError({
			code: 'context_exceeded',
			providerId,
			modelId,
			httpStatus: status,
			message: `Context or payload limit exceeded on ${providerId}/${modelId} (${status}): ${bodyText.slice(0, 300)}`,
			retryable: false,
			providerHeaders,
		});
	}

	if (status === 429) {
		const isQuotaExhausted =
			lowerBody.includes('daily limit') ||
			lowerBody.includes('quota exceeded') ||
			lowerBody.includes('insufficient_quota') ||
			lowerBody.includes('neurons');
		return new ProviderAdapterError({
			code: isQuotaExhausted ? 'quota_exhausted' : 'rate_limited',
			providerId,
			modelId,
			httpStatus: 429,
			retryAfterMs,
			message: `${isQuotaExhausted ? 'Quota exhausted' : 'Rate limited'} on ${providerId}/${modelId} (429): ${bodyText.slice(0, 300)}`,
			retryable: !isQuotaExhausted,
			fallbackReason: isQuotaExhausted ? 'quota_exhausted' : 'rate_limited_429',
			providerHeaders,
		});
	}

	return new ProviderAdapterError({
		code: 'provider_error',
		providerId,
		modelId,
		httpStatus: status,
		retryAfterMs,
		message: `Provider error on ${providerId}/${modelId} (HTTP ${status}): ${bodyText.slice(0, 300)}`,
		retryable: status >= 500 || status === 408,
		fallbackReason: status === 408 ? 'timeout' : 'server_error_5xx',
		providerHeaders,
	});
}

function createAbortControllerWithTimeout(
	externalSignal?: AbortSignal,
	timeoutMs?: number,
): { signal?: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
	if (!externalSignal && !timeoutMs) {
		return { signal: undefined, cleanup: () => {}, didTimeout: () => false };
	}

	const controller = new AbortController();
	let timedOut = false;

	const onExternalAbort = (): void => {
		controller.abort(externalSignal?.reason ?? new Error('Request aborted'));
	};

	if (externalSignal) {
		if (externalSignal.aborted) {
			controller.abort(externalSignal.reason);
		} else {
			externalSignal.addEventListener('abort', onExternalAbort, { once: true });
		}
	}

	const timer =
		timeoutMs && timeoutMs > 0
			? setTimeout(() => {
					timedOut = true;
					controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
				}, timeoutMs)
			: undefined;

	return {
		signal: controller.signal,
		cleanup: () => {
			if (timer !== undefined) clearTimeout(timer);
			if (externalSignal) {
				externalSignal.removeEventListener('abort', onExternalAbort);
			}
		},
		didTimeout: () => timedOut,
	};
}

async function* parseOpenAISseStream(
	body: ReadableStream<Uint8Array>,
	providerId: InferenceProviderId,
	model: ModelCapabilityProfile,
	requestId: string,
): AsyncIterable<InferenceStreamChunk> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let sequence = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });

			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop() ?? '';

			for (const rawLine of lines) {
				const line = rawLine.trim();
				if (!line || line.startsWith(':')) continue;
				if (!line.startsWith('data:')) continue;
				const payload = line.slice(5).trim();
				if (!payload || payload === '[DONE]') {
					continue;
				}

				let parsed: OpenAIWireStreamChunk;
				try {
					parsed = JSON.parse(payload) as OpenAIWireStreamChunk;
				} catch {
					continue;
				}

				const choice = parsed.choices?.[0];
				const delta = choice?.delta;

				const deltaToolCalls: InferenceToolCallDelta[] | undefined =
					delta?.tool_calls && delta.tool_calls.length > 0
						? delta.tool_calls.map((tc, idx) => ({
								index: tc.index ?? idx,
								id: tc.id,
								type: tc.type,
								function: tc.function
									? {
											name: tc.function.name,
											arguments: tc.function.arguments,
										}
									: undefined,
							}))
						: undefined;

				const usage: InferenceUsage | undefined = parsed.usage
					? {
							promptTokens: parsed.usage.prompt_tokens ?? 0,
							completionTokens: parsed.usage.completion_tokens ?? 0,
							totalTokens:
								parsed.usage.total_tokens ??
								(parsed.usage.prompt_tokens ?? 0) +
									(parsed.usage.completion_tokens ?? 0),
							cachedTokens: parsed.usage.prompt_tokens_details?.cached_tokens,
							neuronsUsed:
								providerId === 'workers_ai'
									? estimateNeuronsForModel(
											model,
											parsed.usage.prompt_tokens ?? 0,
											parsed.usage.completion_tokens ?? 0,
										)
									: undefined,
							source: 'live_provider_reported',
						}
					: undefined;

				const finishReason = choice?.finish_reason
					? normalizeFinishReason(choice.finish_reason)
					: undefined;

				if (
					delta?.content !== undefined ||
					deltaToolCalls !== undefined ||
					finishReason !== undefined ||
					usage !== undefined
				) {
					yield {
						id: parsed.id ?? `${requestId}-chunk-${sequence}`,
						requestId,
						providerId,
						modelId: model.modelId,
						deltaContent: delta?.content ?? undefined,
						deltaToolCalls,
						finishReason,
						usage,
						sequence,
						createdAt: new Date().toISOString(),
					};
					sequence += 1;
				}
			}
		}
	} finally {
		reader.releaseLock();
	}
}

// ========================================
// OPENAI-COMPATIBLE ADAPTER
// ========================================

export interface OpenAICompatibleAdapterOptions {
	providerId?: InferenceProviderId;
	baseUrl: string;
	apiKey?: string;
	defaultHeaders?: Record<string, string>;
	aiGateway?: AIGatewayRoutingConfig;
	aiGatewayProviderSlug?: string;
	extraBodyFields?: Record<string, unknown>;
	fetchFn?: typeof fetch;
}

export class OpenAICompatibleAdapter implements InferenceProviderAdapter {
	readonly providerId: InferenceProviderId;
	protected readonly baseUrl: string;
	protected readonly apiKey?: string;
	protected readonly defaultHeaders: Record<string, string>;
	protected readonly aiGateway?: AIGatewayRoutingConfig;
	protected readonly aiGatewayProviderSlug?: string;
	protected readonly extraBodyFields?: Record<string, unknown>;
	protected readonly defaultFetchFn?: typeof fetch;

	constructor(options: OpenAICompatibleAdapterOptions) {
		this.providerId = options.providerId ?? 'openai_compatible';
		this.baseUrl = options.baseUrl.replace(/\/+$/, '');
		this.apiKey = options.apiKey;
		this.defaultHeaders = options.defaultHeaders ?? {};
		this.aiGateway = options.aiGateway;
		this.aiGatewayProviderSlug = options.aiGatewayProviderSlug;
		this.extraBodyFields = options.extraBodyFields;
		this.defaultFetchFn = options.fetchFn;
	}

	protected resolveEndpoint(ctx?: AdapterCallContext): {
		url: string;
		gatewayConfig?: AIGatewayRoutingConfig;
	} {
		const gateway = ctx?.aiGateway ?? this.aiGateway;
		if (gateway?.baseUrl) {
			return {
				url: `${gateway.baseUrl.replace(/\/+$/, '')}/chat/completions`,
				gatewayConfig: gateway,
			};
		}
		if (gateway?.accountId && gateway?.gatewayId && this.aiGatewayProviderSlug) {
			return {
				url: `https://gateway.ai.cloudflare.com/v1/${gateway.accountId}/${gateway.gatewayId}/${this.aiGatewayProviderSlug}/chat/completions`,
				gatewayConfig: gateway,
			};
		}
		return {
			url: `${this.baseUrl}/chat/completions`,
			gatewayConfig: isAIGatewayUrl(this.baseUrl) ? gateway ?? {} : undefined,
		};
	}

	protected buildHeaders(gatewayConfig?: AIGatewayRoutingConfig): Record<string, string> {
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			'User-Agent': 'Helios-Intelligence-Router/1.0',
			...this.defaultHeaders,
		};
		if (this.apiKey) {
			headers['Authorization'] = `Bearer ${this.apiKey}`;
		}
		if (gatewayConfig) {
			Object.assign(headers, buildAIGatewayHeaders(gatewayConfig));
			// Double-enforce no-wholesale header whenever gatewayConfig is present.
			headers[AI_GATEWAY_NO_WHOLESALE_HEADER] = 'true';
		}
		return headers;
	}

	protected buildRequestBody(
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		stream: boolean,
	): Record<string, unknown> {
		const maxTokens =
			request.maxTokens !== undefined
				? Math.min(request.maxTokens, model.maxOutputTokens)
				: undefined;

		const body: Record<string, unknown> = {
			model: model.modelId,
			messages: toWireMessages(request.messages),
			stream,
			...this.extraBodyFields,
		};

		if (request.temperature !== undefined) {
			body.temperature = request.temperature;
		}
		if (maxTokens !== undefined) {
			body.max_tokens = maxTokens;
		}
		if (request.tools && request.tools.length > 0 && model.supportsToolCalls) {
			body.tools = request.tools.map((t) => ({
				type: 'function',
				function: t.function,
			}));
			if (request.toolChoice) {
				body.tool_choice = request.toolChoice;
			}
		}
		if (request.responseFormat && model.supportsStructuredOutput) {
			body.response_format = request.responseFormat;
		}
		if (stream) {
			body.stream_options = { include_usage: true };
		}
		return body;
	}

	protected validateBeforeDispatch(
		_request: InferenceRequest,
		_model: ModelCapabilityProfile,
		_ctx?: AdapterCallContext,
	): void {
		// Subclasses override to enforce provider-specific hard guards.
	}

	async complete(
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		ctx?: AdapterCallContext,
	): Promise<AdapterCompletionResult> {
		this.validateBeforeDispatch(request, model, ctx);
		const startedAt = Date.now();
		const { url, gatewayConfig } = this.resolveEndpoint(ctx);
		const headers = this.buildHeaders(gatewayConfig);
		const body = this.buildRequestBody(request, model, false);
		const fetchImpl = ctx?.fetchFn ?? this.defaultFetchFn ?? fetch;
		const abort = createAbortControllerWithTimeout(ctx?.signal, ctx?.timeoutMs);

		try {
			const res = await fetchImpl(url, {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
				signal: abort.signal,
			});

			const rawHeaders = extractProviderRateLimitHeaders(res.headers);

			if (!res.ok) {
				const errText = await res.text().catch(() => '');
				throw classifyHttpError(this.providerId, model.modelId, res.status, errText, res.headers);
			}

			const payload = (await res.json()) as OpenAIWireCompletionResponse;
			const choice = payload.choices?.[0];
			const content = choice?.message?.content ?? '';

			const toolCalls: InferenceToolCall[] | undefined =
				choice?.message?.tool_calls && choice.message.tool_calls.length > 0
					? choice.message.tool_calls
							.filter((tc): tc is Required<Pick<typeof tc, 'function'>> & typeof tc => Boolean(tc.function?.name))
							.map((tc, idx) => ({
								id: tc.id ?? `call_${idx}`,
								type: 'function' as const,
								function: {
									name: tc.function.name ?? 'unknown_tool',
									arguments: tc.function.arguments ?? '{}',
								},
							}))
					: undefined;

			const hasLiveUsage =
				payload.usage !== undefined &&
				(payload.usage.prompt_tokens !== undefined ||
					payload.usage.completion_tokens !== undefined);

			const promptTokens = hasLiveUsage
				? payload.usage?.prompt_tokens ?? 0
				: estimatePromptTokens(request.messages, request.tools);
			const completionTokens = hasLiveUsage
				? payload.usage?.completion_tokens ?? 0
				: Math.max(1, Math.ceil(content.length / 4));

			const usage: InferenceUsage = {
				promptTokens,
				completionTokens,
				totalTokens: payload.usage?.total_tokens ?? promptTokens + completionTokens,
				cachedTokens: payload.usage?.prompt_tokens_details?.cached_tokens,
				source: hasLiveUsage ? 'live_provider_reported' : 'local_estimate',
			};

			const latencyMs = Math.max(0, Date.now() - startedAt);
			const response: InferenceResponse = {
				id: payload.id ?? `helios-${crypto.randomUUID()}`,
				requestId: request.requestId,
				providerId: this.providerId,
				modelId: model.modelId,
				content,
				toolCalls,
				structuredOutput: parseJsonStructuredOutput(content, request.responseFormat),
				finishReason: normalizeFinishReason(choice?.finish_reason),
				usage,
				latencyMs,
				fallbackCount: 0,
				createdAt: new Date().toISOString(),
			};

			return {
				response,
				rawHeaders,
				providerRequestId: rawHeaders['x-request-id'] ?? payload.id,
			};
		} catch (error) {
			if (error instanceof ProviderAdapterError) {
				throw error;
			}
			if (abort.didTimeout()) {
				throw new ProviderAdapterError({
					code: 'timeout',
					providerId: this.providerId,
					modelId: model.modelId,
					message: `Request to ${this.providerId}/${model.modelId} timed out after ${ctx?.timeoutMs}ms`,
					retryable: true,
					cause: error,
				});
			}
			if (ctx?.signal?.aborted) {
				throw new ProviderAdapterError({
					code: 'cancelled',
					providerId: this.providerId,
					modelId: model.modelId,
					message: `Request to ${this.providerId}/${model.modelId} was cancelled`,
					retryable: false,
					cause: error,
				});
			}
			throw new ProviderAdapterError({
				code: 'provider_error',
				providerId: this.providerId,
				modelId: model.modelId,
				message: `Network/transport error on ${this.providerId}/${model.modelId}: ${error instanceof Error ? error.message : String(error)}`,
				retryable: true,
				fallbackReason: 'network_error',
				cause: error,
			});
		} finally {
			abort.cleanup();
		}
	}

	async *stream(
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		ctx?: AdapterCallContext,
	): AsyncIterable<InferenceStreamChunk> {
		this.validateBeforeDispatch(request, model, ctx);
		const { url, gatewayConfig } = this.resolveEndpoint(ctx);
		const headers = this.buildHeaders(gatewayConfig);
		const body = this.buildRequestBody(request, model, true);
		const fetchImpl = ctx?.fetchFn ?? this.defaultFetchFn ?? fetch;
		const abort = createAbortControllerWithTimeout(ctx?.signal, ctx?.timeoutMs);

		try {
			const res = await fetchImpl(url, {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
				signal: abort.signal,
			});

			if (!res.ok) {
				const errText = await res.text().catch(() => '');
				throw classifyHttpError(this.providerId, model.modelId, res.status, errText, res.headers);
			}

			if (!res.body) {
				throw new ProviderAdapterError({
					code: 'provider_error',
					providerId: this.providerId,
					modelId: model.modelId,
					message: `Streaming response from ${this.providerId}/${model.modelId} had empty body`,
					retryable: true,
				});
			}

			yield* parseOpenAISseStream(res.body, this.providerId, model, request.requestId);
		} catch (error) {
			if (error instanceof ProviderAdapterError) {
				throw error;
			}
			if (abort.didTimeout()) {
				throw new ProviderAdapterError({
					code: 'timeout',
					providerId: this.providerId,
					modelId: model.modelId,
					message: `Stream to ${this.providerId}/${model.modelId} timed out`,
					retryable: true,
					cause: error,
				});
			}
			if (ctx?.signal?.aborted) {
				throw new ProviderAdapterError({
					code: 'cancelled',
					providerId: this.providerId,
					modelId: model.modelId,
					message: `Stream to ${this.providerId}/${model.modelId} was cancelled`,
					retryable: false,
					cause: error,
				});
			}
			throw new ProviderAdapterError({
				code: 'provider_error',
				providerId: this.providerId,
				modelId: model.modelId,
				message: `Stream transport error on ${this.providerId}/${model.modelId}: ${error instanceof Error ? error.message : String(error)}`,
				retryable: true,
				fallbackReason: 'network_error',
				cause: error,
			});
		} finally {
			abort.cleanup();
		}
	}
}

// ========================================
// GROQ ADAPTER
// ========================================

export interface GroqAdapterOptions {
	apiKey: string;
	baseUrl?: string;
	aiGateway?: AIGatewayRoutingConfig;
	fetchFn?: typeof fetch;
}

export class GroqAdapter extends OpenAICompatibleAdapter {
	constructor(options: GroqAdapterOptions) {
		super({
			providerId: 'groq',
			baseUrl: options.baseUrl ?? 'https://api.groq.com/openai/v1',
			apiKey: options.apiKey,
			aiGateway: options.aiGateway,
			aiGatewayProviderSlug: 'groq',
			fetchFn: options.fetchFn,
		});
	}
}

// ========================================
// OPENROUTER ADAPTER (:free + allow_fallbacks:false + 402 guard)
// ========================================

export interface OpenRouterAdapterOptions {
	apiKey: string;
	baseUrl?: string;
	siteUrl?: string;
	appTitle?: string;
	aiGateway?: AIGatewayRoutingConfig;
	fallbackModels?: readonly string[];
	fetchFn?: typeof fetch;
}

export class OpenRouterAdapter extends OpenAICompatibleAdapter {
	private readonly fallbackModels?: readonly string[];

	constructor(options: OpenRouterAdapterOptions) {
		const defaultHeaders: Record<string, string> = {};
		if (options.siteUrl) defaultHeaders['HTTP-Referer'] = options.siteUrl;
		if (options.appTitle) defaultHeaders['X-Title'] = options.appTitle;

		super({
			providerId: 'openrouter',
			baseUrl: options.baseUrl ?? 'https://openrouter.ai/api/v1',
			apiKey: options.apiKey,
			defaultHeaders,
			aiGateway: options.aiGateway,
			aiGatewayProviderSlug: 'openrouter',
			fetchFn: options.fetchFn,
		});
		this.fallbackModels = options.fallbackModels;
	}

	protected override validateBeforeDispatch(
		_request: InferenceRequest,
		model: ModelCapabilityProfile,
		ctx?: AdapterCallContext,
	): void {
		const enforceFree = ctx?.freeOnly ?? true;
		if (enforceFree && !isOpenRouterFreeModel(model.modelId)) {
			throw new ProviderAdapterError({
				code: 'policy_blocked',
				providerId: 'openrouter',
				modelId: model.modelId,
				message: `OpenRouterAdapter refused non-':free' model '${model.modelId}' under FREE_ONLY enforcement.`,
				retryable: false,
				fallbackReason: 'policy_blocked',
			});
		}
		if (enforceFree && this.fallbackModels) {
			for (const candidate of this.fallbackModels) {
				if (!isOpenRouterFreeModel(candidate)) {
					throw new ProviderAdapterError({
						code: 'policy_blocked',
						providerId: 'openrouter',
						modelId: candidate,
						message: `OpenRouterAdapter refused non-':free' fallback model '${candidate}'.`,
						retryable: false,
						fallbackReason: 'policy_blocked',
					});
				}
			}
		}
	}

	protected override buildRequestBody(
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		stream: boolean,
	): Record<string, unknown> {
		const body = super.buildRequestBody(request, model, stream);
		// Triple-lock zero-spend control on OpenRouter:
		// 1. model ends with ':free' (validated above)
		// 2. provider.allow_fallbacks = false (prevents silent routing to paid upstreams)
		// 3. optional models fallback list strictly restricted to ':free'
		body.provider = { allow_fallbacks: false };
		if (this.fallbackModels && this.fallbackModels.length > 0) {
			body.models = [...this.fallbackModels];
		}
		return body;
	}
}

// ========================================
// CLOUDFLARE WORKERS AI ADAPTER
// ========================================

export interface WorkersAIBindingLike {
	run(
		model: string,
		inputs: Record<string, unknown>,
		options?: { gateway?: { id: string; skipCache?: boolean } },
	): Promise<unknown>;
}

export interface WorkersAIAdapterOptions {
	aiBinding?: WorkersAIBindingLike;
	accountId?: string;
	apiToken?: string;
	aiGateway?: AIGatewayRoutingConfig;
	fetchFn?: typeof fetch;
}

interface WorkersAIRawResponse {
	response?: string;
	tool_calls?: Array<{
		id?: string;
		name?: string;
		arguments?: unknown;
		function?: { name?: string; arguments?: string };
	}>;
	choices?: OpenAIWireCompletionResponse['choices'];
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
	};
}

export class WorkersAIAdapter implements InferenceProviderAdapter {
	readonly providerId: InferenceProviderId = 'workers_ai';
	private readonly aiBinding?: WorkersAIBindingLike;
	private readonly accountId?: string;
	private readonly apiToken?: string;
	private readonly aiGateway?: AIGatewayRoutingConfig;
	private readonly defaultFetchFn?: typeof fetch;

	constructor(options: WorkersAIAdapterOptions) {
		this.aiBinding = options.aiBinding;
		this.accountId = options.accountId;
		this.apiToken = options.apiToken;
		this.aiGateway = options.aiGateway;
		this.defaultFetchFn = options.fetchFn;
	}

	private assertFreeModelAllowed(model: ModelCapabilityProfile, ctx?: AdapterCallContext): void {
		const enforceFree = ctx?.freeOnly ?? true;
		if (enforceFree && isPaidOnlyWorkersAiModel(model.modelId)) {
			throw new ProviderAdapterError({
				code: 'policy_blocked',
				providerId: 'workers_ai',
				modelId: model.modelId,
				message: `WorkersAIAdapter refused paid-only frontier model '${model.modelId}'.`,
				retryable: false,
				fallbackReason: 'policy_blocked',
			});
		}
		if (enforceFree && !isFreeEligibleWorkersAiModel(model.modelId)) {
			throw new ProviderAdapterError({
				code: 'policy_blocked',
				providerId: 'workers_ai',
				modelId: model.modelId,
				message: `WorkersAIAdapter refused unallowlisted model '${model.modelId}' under FREE_ONLY.`,
				retryable: false,
				fallbackReason: 'policy_blocked',
			});
		}
	}

	private buildInputs(
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		stream: boolean,
	): Record<string, unknown> {
		const maxTokens =
			request.maxTokens !== undefined
				? Math.min(request.maxTokens, model.maxOutputTokens)
				: undefined;

		const inputs: Record<string, unknown> = {
			messages: toWireMessages(request.messages),
			stream,
		};
		if (request.temperature !== undefined) {
			inputs.temperature = request.temperature;
		}
		if (maxTokens !== undefined) {
			inputs.max_tokens = maxTokens;
		}
		if (request.tools && request.tools.length > 0 && model.supportsToolCalls) {
			inputs.tools = request.tools.map((t) => ({
				type: 'function',
				function: t.function,
			}));
		}
		if (request.responseFormat && model.supportsStructuredOutput) {
			inputs.response_format = request.responseFormat;
		}
		return inputs;
	}

	private normalizeBindingResponse(
		raw: unknown,
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		latencyMs: number,
	): InferenceResponse {
		const data = (raw ?? {}) as WorkersAIRawResponse;
		const choice = data.choices?.[0];
		const content = choice?.message?.content ?? data.response ?? '';

		const rawToolCalls = choice?.message?.tool_calls ?? data.tool_calls;
		const toolCalls: InferenceToolCall[] | undefined =
			rawToolCalls && rawToolCalls.length > 0
				? rawToolCalls.map((tc, idx) => {
						const fnName =
							('function' in tc && tc.function?.name) ||
							('name' in tc && tc.name) ||
							'unknown_tool';
						const rawArgs =
							('function' in tc && tc.function?.arguments) ??
							('arguments' in tc ? tc.arguments : '{}');
						const serializedArgs =
							typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
						return {
							id: tc.id ?? `workers_ai_call_${idx}`,
							type: 'function' as const,
							function: {
								name: fnName,
								arguments: serializedArgs,
							},
						};
					})
				: undefined;

		const hasLiveUsage =
			data.usage !== undefined &&
			(data.usage.prompt_tokens !== undefined || data.usage.completion_tokens !== undefined);

		const promptTokens = hasLiveUsage
			? data.usage?.prompt_tokens ?? 0
			: estimatePromptTokens(request.messages, request.tools);
		const completionTokens = hasLiveUsage
			? data.usage?.completion_tokens ?? 0
			: Math.max(1, Math.ceil(content.length / 4));
		const neuronsUsed = estimateNeuronsForModel(model, promptTokens, completionTokens);

		return {
			id: `workers-ai-${crypto.randomUUID()}`,
			requestId: request.requestId,
			providerId: 'workers_ai',
			modelId: model.modelId,
			content,
			toolCalls,
			structuredOutput: parseJsonStructuredOutput(content, request.responseFormat),
			finishReason: toolCalls && toolCalls.length > 0
				? 'tool_calls'
				: normalizeFinishReason(choice?.finish_reason),
			usage: {
				promptTokens,
				completionTokens,
				totalTokens: data.usage?.total_tokens ?? promptTokens + completionTokens,
				neuronsUsed,
				source: hasLiveUsage ? 'live_provider_reported' : 'local_estimate',
			},
			latencyMs,
			fallbackCount: 0,
			createdAt: new Date().toISOString(),
		};
	}

	async complete(
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		ctx?: AdapterCallContext,
	): Promise<AdapterCompletionResult> {
		this.assertFreeModelAllowed(model, ctx);
		const startedAt = Date.now();

		if (ctx?.signal?.aborted) {
			throw new ProviderAdapterError({
				code: 'cancelled',
				providerId: 'workers_ai',
				modelId: model.modelId,
				message: 'Workers AI request aborted prior to dispatch',
				retryable: false,
			});
		}

		if (this.aiBinding) {
			try {
				const gatewayId = ctx?.aiGateway?.gatewayId ?? this.aiGateway?.gatewayId;
				const raw = await this.aiBinding.run(
					model.modelId,
					this.buildInputs(request, model, false),
					gatewayId ? { gateway: { id: gatewayId } } : undefined,
				);
				return {
					response: this.normalizeBindingResponse(
						raw,
						request,
						model,
						Math.max(0, Date.now() - startedAt),
					),
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const lower = message.toLowerCase();
				const isNeuronsExhausted =
					lower.includes('neuron') || lower.includes('daily') || lower.includes('quota');
				const isRateLimit = lower.includes('429') || lower.includes('rate limit');
				throw new ProviderAdapterError({
					code: isNeuronsExhausted
						? 'quota_exhausted'
						: isRateLimit
							? 'rate_limited'
							: 'provider_error',
					providerId: 'workers_ai',
					modelId: model.modelId,
					message: `Workers AI binding error on ${model.modelId}: ${message}`,
					retryable: isRateLimit || !isNeuronsExhausted,
					cause: error,
				});
			}
		}

		// REST / AI Gateway fallback when native binding isn't injected
		const gateway = ctx?.aiGateway ?? this.aiGateway;
		const accountId = gateway?.accountId ?? this.accountId;
		if (!accountId || !this.apiToken) {
			throw new ProviderAdapterError({
				code: 'auth_failed',
				providerId: 'workers_ai',
				modelId: model.modelId,
				message: 'WorkersAIAdapter requires either an env.AI binding or accountId + apiToken.',
				retryable: false,
			});
		}

		const restAdapter = new OpenAICompatibleAdapter({
			providerId: 'workers_ai',
			baseUrl: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`,
			apiKey: this.apiToken,
			aiGateway: gateway,
			aiGatewayProviderSlug: 'workers-ai/v1',
			fetchFn: ctx?.fetchFn ?? this.defaultFetchFn,
		});

		const result = await restAdapter.complete(request, model, ctx);
		const neuronsUsed = estimateNeuronsForModel(
			model,
			result.response.usage.promptTokens,
			result.response.usage.completionTokens,
		);
		result.response.usage.neuronsUsed = neuronsUsed;
		return result;
	}

	async *stream(
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		ctx?: AdapterCallContext,
	): AsyncIterable<InferenceStreamChunk> {
		this.assertFreeModelAllowed(model, ctx);

		if (this.aiBinding) {
			const gatewayId = ctx?.aiGateway?.gatewayId ?? this.aiGateway?.gatewayId;
			const raw = await this.aiBinding.run(
				model.modelId,
				this.buildInputs(request, model, true),
				gatewayId ? { gateway: { id: gatewayId } } : undefined,
			);
			if (raw instanceof ReadableStream) {
				yield* parseOpenAISseStream(
					raw as ReadableStream<Uint8Array>,
					'workers_ai',
					model,
					request.requestId,
				);
				return;
			}
			// Fallback if binding returned a buffered response
			const normalized = this.normalizeBindingResponse(raw, request, model, 0);
			yield {
				id: normalized.id,
				requestId: request.requestId,
				providerId: 'workers_ai',
				modelId: model.modelId,
				deltaContent: normalized.content,
				finishReason: normalized.finishReason,
				usage: normalized.usage,
				sequence: 0,
				createdAt: normalized.createdAt,
			};
			return;
		}

		const gateway = ctx?.aiGateway ?? this.aiGateway;
		const accountId = gateway?.accountId ?? this.accountId;
		if (!accountId || !this.apiToken) {
			throw new ProviderAdapterError({
				code: 'auth_failed',
				providerId: 'workers_ai',
				modelId: model.modelId,
				message: 'WorkersAIAdapter requires either an env.AI binding or accountId + apiToken.',
				retryable: false,
			});
		}

		const restAdapter = new OpenAICompatibleAdapter({
			providerId: 'workers_ai',
			baseUrl: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`,
			apiKey: this.apiToken,
			aiGateway: gateway,
			aiGatewayProviderSlug: 'workers-ai/v1',
			fetchFn: ctx?.fetchFn ?? this.defaultFetchFn,
		});
		yield* restAdapter.stream(request, model, ctx);
	}
}

// ========================================
// GOOGLE GEMINI ADAPTER
// ========================================

export interface GeminiAdapterOptions {
	apiKey: string;
	baseUrl?: string;
	aiGateway?: AIGatewayRoutingConfig;
	fetchFn?: typeof fetch;
}

export class GeminiAdapter extends OpenAICompatibleAdapter {
	constructor(options: GeminiAdapterOptions) {
		super({
			providerId: 'gemini',
			baseUrl:
				options.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta/openai',
			apiKey: options.apiKey,
			aiGateway: options.aiGateway,
			aiGatewayProviderSlug: 'google-ai-studio/v1beta/openai',
			fetchFn: options.fetchFn,
		});
	}
}

// ========================================
// NVIDIA NIM ADAPTER (Prototyping-Only)
// ========================================

export interface NvidiaNimAdapterOptions {
	apiKey: string;
	baseUrl?: string;
	aiGateway?: AIGatewayRoutingConfig;
	fetchFn?: typeof fetch;
}

export class NvidiaNimAdapter extends OpenAICompatibleAdapter {
	constructor(options: NvidiaNimAdapterOptions) {
		super({
			providerId: 'nvidia_nim',
			baseUrl: options.baseUrl ?? 'https://integrate.api.nvidia.com/v1',
			apiKey: options.apiKey,
			aiGateway: options.aiGateway,
			aiGatewayProviderSlug: 'nvidia',
			fetchFn: options.fetchFn,
		});
	}
}

// ========================================
// DETERMINISTIC FAKE ADAPTER (For Unit & Integration Tests)
// ========================================

export interface FakeAdapterScriptEntry {
	content?: string;
	toolCalls?: InferenceToolCall[];
	structuredOutput?: Record<string, unknown>;
	finishReason?: InferenceFinishReason;
	usage?: Partial<InferenceUsage>;
	/** If true, omit usage to test conservative reconciliation on missing usage reports. */
	omitUsage?: boolean;
	chunks?: string[];
	/** If set, fail mid-stream after emitting this many chunks. */
	failAfterChunks?: number;
	error?: ProviderAdapterError | Omit<ProviderAdapterErrorOptions, 'providerId' | 'modelId'>;
	latencyMs?: number;
	rawHeaders?: Record<string, string>;
}

export interface RecordedAdapterCall {
	mode: 'complete' | 'stream';
	request: InferenceRequest;
	model: ModelCapabilityProfile;
	ctx?: AdapterCallContext;
	timestampMs: number;
}

export class DeterministicFakeAdapter implements InferenceProviderAdapter {
	readonly providerId: InferenceProviderId;
	readonly calls: RecordedAdapterCall[] = [];
	private readonly queue: FakeAdapterScriptEntry[] = [];
	private defaultBehavior: FakeAdapterScriptEntry;

	constructor(
		providerId: InferenceProviderId,
		options: {
			script?: FakeAdapterScriptEntry[];
			defaultBehavior?: FakeAdapterScriptEntry;
		} = {},
	) {
		this.providerId = providerId;
		if (options.script) {
			this.queue.push(...options.script);
		}
		this.defaultBehavior = options.defaultBehavior ?? {
			content: `Deterministic response from ${providerId}`,
			finishReason: 'stop',
		};
	}

	enqueue(...entries: FakeAdapterScriptEntry[]): void {
		this.queue.push(...entries);
	}

	setDefaultBehavior(entry: FakeAdapterScriptEntry): void {
		this.defaultBehavior = entry;
	}

	private nextEntry(): FakeAdapterScriptEntry {
		return this.queue.shift() ?? this.defaultBehavior;
	}

	private toError(
		err: NonNullable<FakeAdapterScriptEntry['error']>,
		model: ModelCapabilityProfile,
	): ProviderAdapterError {
		if (err instanceof ProviderAdapterError) {
			return err;
		}
		return new ProviderAdapterError({
			...err,
			providerId: this.providerId,
			modelId: model.modelId,
		});
	}

	async complete(
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		ctx?: AdapterCallContext,
	): Promise<AdapterCompletionResult> {
		this.calls.push({
			mode: 'complete',
			request,
			model,
			ctx,
			timestampMs: Date.now(),
		});

		if (ctx?.signal?.aborted) {
			throw new ProviderAdapterError({
				code: 'cancelled',
				providerId: this.providerId,
				modelId: model.modelId,
				message: 'Aborted before fake completion',
				retryable: false,
			});
		}

		const entry = this.nextEntry();
		if (entry.error) {
			throw this.toError(entry.error, model);
		}

		const content = entry.content ?? `Deterministic response from ${this.providerId}`;
		const promptTokens =
			entry.usage?.promptTokens ??
			(entry.omitUsage ? 0 : estimatePromptTokens(request.messages, request.tools));
		const completionTokens =
			entry.usage?.completionTokens ??
			(entry.omitUsage ? 0 : Math.max(1, Math.ceil(content.length / 4)));
		const totalTokens = entry.usage?.totalTokens ?? promptTokens + completionTokens;

		const usage: InferenceUsage = {
			promptTokens,
			completionTokens,
			totalTokens,
			cachedTokens: entry.usage?.cachedTokens,
			neuronsUsed:
				entry.usage?.neuronsUsed ??
				(this.providerId === 'workers_ai'
					? estimateNeuronsForModel(model, promptTokens, completionTokens)
					: undefined),
			source: entry.omitUsage
				? 'local_estimate'
				: entry.usage?.source ?? 'live_provider_reported',
		};

		const response: InferenceResponse = {
			id: `fake-${this.providerId}-${this.calls.length}`,
			requestId: request.requestId,
			providerId: this.providerId,
			modelId: model.modelId,
			content,
			toolCalls: entry.toolCalls,
			structuredOutput:
				entry.structuredOutput ?? parseJsonStructuredOutput(content, request.responseFormat),
			finishReason:
				entry.finishReason ??
				(entry.toolCalls && entry.toolCalls.length > 0 ? 'tool_calls' : 'stop'),
			usage,
			latencyMs: entry.latencyMs ?? 12,
			fallbackCount: 0,
			createdAt: new Date().toISOString(),
		};

		return {
			response,
			rawHeaders: entry.rawHeaders,
			providerRequestId: response.id,
		};
	}

	async *stream(
		request: InferenceRequest,
		model: ModelCapabilityProfile,
		ctx?: AdapterCallContext,
	): AsyncIterable<InferenceStreamChunk> {
		this.calls.push({
			mode: 'stream',
			request,
			model,
			ctx,
			timestampMs: Date.now(),
		});

		const entry = this.nextEntry();
		if (entry.error && entry.failAfterChunks === undefined) {
			throw this.toError(entry.error, model);
		}

		const chunks =
			entry.chunks ??
			(entry.content ? [entry.content] : [`Deterministic stream from ${this.providerId}`]);

		for (let i = 0; i < chunks.length; i += 1) {
			if (ctx?.signal?.aborted) {
				throw new ProviderAdapterError({
					code: 'cancelled',
					providerId: this.providerId,
					modelId: model.modelId,
					message: 'Stream cancelled',
					retryable: false,
				});
			}

			if (entry.failAfterChunks !== undefined && i >= entry.failAfterChunks && entry.error) {
				throw this.toError(entry.error, model);
			}

			const isLast = i === chunks.length - 1;
			const fullText = chunks.join('');
			const promptTokens =
				entry.usage?.promptTokens ?? estimatePromptTokens(request.messages, request.tools);
			const completionTokens =
				entry.usage?.completionTokens ?? Math.max(1, Math.ceil(fullText.length / 4));

			yield {
				id: `fake-stream-${this.providerId}-${this.calls.length}-${i}`,
				requestId: request.requestId,
				providerId: this.providerId,
				modelId: model.modelId,
				deltaContent: chunks[i],
				deltaToolCalls:
					isLast && entry.toolCalls
						? entry.toolCalls.map((tc, idx) => ({
								index: idx,
								id: tc.id,
								type: 'function' as const,
								function: {
									name: tc.function.name,
									arguments: tc.function.arguments,
								},
							}))
						: undefined,
				finishReason: isLast ? (entry.finishReason ?? 'stop') : undefined,
				usage: isLast
					? {
							promptTokens,
							completionTokens,
							totalTokens: entry.usage?.totalTokens ?? promptTokens + completionTokens,
							neuronsUsed:
								entry.usage?.neuronsUsed ??
								(this.providerId === 'workers_ai'
									? estimateNeuronsForModel(model, promptTokens, completionTokens)
									: undefined),
							source: entry.omitUsage
								? 'local_estimate'
								: entry.usage?.source ?? 'live_provider_reported',
						}
					: undefined,
				sequence: i,
				createdAt: new Date().toISOString(),
			};
		}
	}
}
