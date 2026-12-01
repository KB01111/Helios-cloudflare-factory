import type {
	McpServerRegistration,
	McpToolCapability,
	SecretRedactionMatch,
	SecretRedactionReport,
} from '../../../shared/helios/github-mcp-security';
import { SecretRedactor } from '../security/secret-redactor';
import { SsrfGuard } from '../security/ssrf-guard';
import { UntrustedInputGuard } from '../security/untrusted-input';
import type {
	JsonRpcNotification,
	JsonRpcRequest,
	JsonRpcResponse,
	McpClientInfo,
	McpContentBlock,
	McpInitializeParams,
	McpInitializeResult,
	McpProtocolVersion,
	McpRemoteToolDefinition,
	McpToolCallParams,
	McpToolCallResult,
	McpToolsListResult,
	SanitizedMcpToolCallResult,
} from './types';

export interface McpClientOptions {
	readonly ssrfGuard?: SsrfGuard;
	readonly secretRedactor?: SecretRedactor;
	readonly untrustedInputGuard?: UntrustedInputGuard;
	readonly fetchFn?: typeof fetch;
	readonly clientInfo?: McpClientInfo;
	readonly protocolVersion?: McpProtocolVersion;
	readonly defaultTimeoutMs?: number;
}

export interface McpRequestOptions {
	readonly authHeaders?: Readonly<Record<string, string>>;
	readonly timeoutMs?: number;
	readonly ssrfGuardOverride?: SsrfGuard;
}

export class McpClientError extends Error {
	public readonly code:
		| 'MISSING_ENDPOINT'
		| 'UNSUPPORTED_TRANSPORT'
		| 'SSRF_BLOCKED'
		| 'HTTP_ERROR'
		| 'TIMEOUT'
		| 'INVALID_JSON_RPC'
		| 'RPC_ERROR';
	public readonly statusCode?: number;
	public readonly rpcCode?: number;

	constructor(params: {
		readonly code: McpClientError['code'];
		readonly message: string;
		readonly statusCode?: number;
		readonly rpcCode?: number;
	}) {
		super(params.message);
		this.name = 'McpClientError';
		this.code = params.code;
		this.statusCode = params.statusCode;
		this.rpcCode = params.rpcCode;
	}
}

function isJsonRpcErrorResponse(
	response: JsonRpcResponse<unknown>,
): response is {
	readonly jsonrpc: '2.0';
	readonly id: string | number | null;
	readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
} {
	return 'error' in response && response.error !== undefined;
}

function parseSseJsonRpcPayloads(rawText: string): JsonRpcResponse<unknown>[] {
	const results: JsonRpcResponse<unknown>[] = [];
	const blocks = rawText.split(/\r?\n\r?\n/);

	for (const block of blocks) {
		const dataLines = block
			.split(/\r?\n/)
			.filter((line) => line.startsWith('data:'))
			.map((line) => line.slice(5).trim())
			.filter((line) => line.length > 0 && line !== '[DONE]');

		if (dataLines.length === 0) {
			continue;
		}
		const payloadText = dataLines.join('\n');
		try {
			const parsed: unknown = JSON.parse(payloadText);
			if (parsed !== null && typeof parsed === 'object' && 'jsonrpc' in parsed) {
				results.push(parsed as JsonRpcResponse<unknown>);
			}
		} catch {
			// Skip non-JSON SSE keepalive/comment frames
		}
	}
	return results;
}

function mapRemoteToolToCapability(
	remote: McpRemoteToolDefinition,
	serverRequiresApproval: boolean,
): McpToolCapability {
	const readOnly = remote.annotations?.readOnlyHint ?? true;
	const destructive = remote.annotations?.destructiveHint ?? false;
	return {
		name: remote.name,
		description: remote.description ?? '',
		inputSchema: remote.inputSchema ?? {},
		readOnly,
		destructive,
		requiresApproval: serverRequiresApproval || destructive || !readOnly,
	};
}

export function sanitizeMcpToolResult(params: {
	readonly serverId: string;
	readonly serverName: string;
	readonly toolName: string;
	readonly rawResult: McpToolCallResult;
	readonly durationMs: number;
	readonly secretRedactor: SecretRedactor;
	readonly untrustedInputGuard: UntrustedInputGuard;
}): SanitizedMcpToolCallResult {
	const {
		serverId,
		serverName,
		toolName,
		rawResult,
		durationMs,
		secretRedactor,
		untrustedInputGuard,
	} = params;

	const matches: SecretRedactionMatch[] = [];
	let totalScannedBytes = 0;
	const textSegmentsForFraming: string[] = [];

	const sanitizedContent: McpContentBlock[] = rawResult.content.map((block, index) => {
		if (block.type === 'text') {
			const redaction = secretRedactor.redact(block.text, {
				targetContext: 'tool_output',
				fieldPath: `${serverId}.${toolName}.content[${index}].text`,
			});
			totalScannedBytes += redaction.report.scannedBytes;
			matches.push(...redaction.report.matches);
			textSegmentsForFraming.push(redaction.redactedText);
			return {
				type: 'text',
				text: redaction.redactedText,
			};
		}

		if (block.type === 'resource') {
			if (block.resource.text !== undefined) {
				const redaction = secretRedactor.redact(block.resource.text, {
					targetContext: 'tool_output',
					fieldPath: `${serverId}.${toolName}.content[${index}].resource.text`,
				});
				totalScannedBytes += redaction.report.scannedBytes;
				matches.push(...redaction.report.matches);
				textSegmentsForFraming.push(redaction.redactedText);
				return {
					type: 'resource',
					resource: {
						...block.resource,
						text: redaction.redactedText,
					},
				};
			}
			textSegmentsForFraming.push(`[resource:${block.resource.uri}]`);
			return block;
		}

		textSegmentsForFraming.push(`[image:${block.mimeType}]`);
		return block;
	});

	let sanitizedStructuredContent: Record<string, unknown> | undefined;
	if (rawResult.structuredContent) {
		const objRedaction = secretRedactor.redactObject(rawResult.structuredContent, {
			targetContext: 'tool_output',
			fieldPath: `${serverId}.${toolName}.structuredContent`,
		});
		sanitizedStructuredContent = objRedaction.redactedValue;
		totalScannedBytes += objRedaction.report.scannedBytes;
		matches.push(...objRedaction.report.matches);
		textSegmentsForFraming.push(JSON.stringify(objRedaction.redactedValue));
	}

	const combinedText = textSegmentsForFraming.join('\n');
	// Frame with UntrustedInputGuard (secrets already redacted above; disable duplicate redaction)
	const framed = untrustedInputGuard.frame(combinedText, {
		sourceType: 'mcp_tool_output',
		sourceLabel: `${serverName}:${toolName}`,
		redactSecrets: false,
	});

	const redactionReport: SecretRedactionReport = {
		redacted: matches.length > 0,
		matchCount: matches.length,
		matches,
		scannedBytes: totalScannedBytes,
		targetContext: 'tool_output',
		scannedAt: new Date().toISOString(),
	};

	return {
		serverId,
		serverName,
		toolName,
		isError: Boolean(rawResult.isError),
		content: sanitizedContent,
		...(sanitizedStructuredContent
			? { structuredContent: sanitizedStructuredContent }
			: {}),
		framedOutput: framed.framedContent,
		redactionReport,
		injectionAssessment: framed.assessment,
		durationMs,
	};
}

export class McpStreamableHttpClient {
	private readonly ssrfGuard: SsrfGuard;
	private readonly secretRedactor: SecretRedactor;
	private readonly untrustedInputGuard: UntrustedInputGuard;
	private readonly fetchFn: typeof fetch;
	private readonly clientInfo: McpClientInfo;
	private readonly protocolVersion: McpProtocolVersion;
	private readonly defaultTimeoutMs: number;
	private readonly sessionIds = new Map<string, string>();
	private requestSequence = 0;

	constructor(options?: McpClientOptions) {
		this.ssrfGuard = options?.ssrfGuard ?? new SsrfGuard();
		this.secretRedactor = options?.secretRedactor ?? new SecretRedactor();
		this.untrustedInputGuard =
			options?.untrustedInputGuard ??
			new UntrustedInputGuard({ secretRedactor: this.secretRedactor });
		this.fetchFn = options?.fetchFn ?? ((input, init) => fetch(input, init));
		this.clientInfo = options?.clientInfo ?? {
			name: 'helios-mcp-client',
			version: '1.0.0',
		};
		this.protocolVersion = options?.protocolVersion ?? '2025-03-26';
		this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 30_000;
	}

	public getSessionId(serverId: string): string | undefined {
		return this.sessionIds.get(serverId);
	}

	public clearSession(serverId: string): void {
		this.sessionIds.delete(serverId);
	}

	public async initialize(
		server: McpServerRegistration,
		options?: McpRequestOptions,
	): Promise<McpInitializeResult> {
		const params: McpInitializeParams = {
			protocolVersion: this.protocolVersion,
			capabilities: {
				tools: {},
			},
			clientInfo: this.clientInfo,
		};

		const result = await this.sendJsonRpcRequest<McpInitializeResult>(
			server,
			'initialize',
			params as unknown as Record<string, unknown>,
			options,
		);

		// Best-effort notifications/initialized per Streamable HTTP MCP spec
		await this.sendJsonRpcNotification(
			server,
			'notifications/initialized',
			{},
			options,
		);

		return result;
	}

	public async listTools(
		server: McpServerRegistration,
		options?: McpRequestOptions,
	): Promise<McpToolCapability[]> {
		const allCapabilities: McpToolCapability[] = [];
		let cursor: string | undefined;
		const maxPages = 10;

		for (let page = 0; page < maxPages; page += 1) {
			const params: Record<string, unknown> = cursor ? { cursor } : {};
			const result = await this.sendJsonRpcRequest<McpToolsListResult>(
				server,
				'tools/list',
				params,
				options,
			);
			const tools = Array.isArray(result.tools) ? result.tools : [];
			for (const tool of tools) {
				allCapabilities.push(
					mapRemoteToolToCapability(tool, server.requiresApproval),
				);
			}
			if (!result.nextCursor) {
				break;
			}
			cursor = result.nextCursor;
		}

		return allCapabilities;
	}

	public async callTool(
		server: McpServerRegistration,
		params: McpToolCallParams,
		options?: McpRequestOptions,
	): Promise<SanitizedMcpToolCallResult> {
		const startedAt = Date.now();
		const rawResult = await this.sendJsonRpcRequest<McpToolCallResult>(
			server,
			'tools/call',
			{
				name: params.name,
				arguments: params.arguments ?? {},
			},
			options,
		);
		const durationMs = Math.max(0, Date.now() - startedAt);

		const normalizedResult: McpToolCallResult = {
			content: Array.isArray(rawResult.content) ? rawResult.content : [],
			isError: Boolean(rawResult.isError),
			...(rawResult.structuredContent
				? { structuredContent: rawResult.structuredContent }
				: {}),
		};

		return sanitizeMcpToolResult({
			serverId: server.id,
			serverName: server.name,
			toolName: params.name,
			rawResult: normalizedResult,
			durationMs,
			secretRedactor: this.secretRedactor,
			untrustedInputGuard: this.untrustedInputGuard,
		});
	}

	private validateEndpoint(
		server: McpServerRegistration,
		ssrfOverride?: SsrfGuard,
	): string {
		if (server.transport !== 'streamable_http' && server.transport !== 'sse') {
			throw new McpClientError({
				code: 'UNSUPPORTED_TRANSPORT',
				message: `McpStreamableHttpClient does not support transport "${server.transport}".`,
			});
		}
		if (!server.endpointUrl) {
			throw new McpClientError({
				code: 'MISSING_ENDPOINT',
				message: `MCP server "${server.id}" is missing an endpointUrl.`,
			});
		}

		const guard = ssrfOverride ?? this.ssrfGuard;
		const ssrfResult = guard.validate(server.endpointUrl);
		if (!ssrfResult.allowed || !ssrfResult.normalizedUrl) {
			throw new McpClientError({
				code: 'SSRF_BLOCKED',
				message: `MCP server "${server.id}" URL blocked by SSRF guard: ${ssrfResult.reason ?? 'disallowed URL'}.`,
			});
		}

		return ssrfResult.normalizedUrl;
	}

	private buildHeaders(
		server: McpServerRegistration,
		authHeaders?: Readonly<Record<string, string>>,
	): Record<string, string> {
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			'MCP-Protocol-Version': this.protocolVersion,
		};

		const existingSessionId = this.sessionIds.get(server.id);
		if (existingSessionId) {
			headers['Mcp-Session-Id'] = existingSessionId;
		}

		if (authHeaders) {
			for (const [key, value] of Object.entries(authHeaders)) {
				headers[key] = value;
			}
		}

		return headers;
	}

	private async sendJsonRpcRequest<TResult>(
		server: McpServerRegistration,
		method: string,
		params: Record<string, unknown>,
		options?: McpRequestOptions,
	): Promise<TResult> {
		const url = this.validateEndpoint(server, options?.ssrfGuardOverride);
		this.requestSequence += 1;
		const requestId = `helios-mcp-${this.requestSequence}`;

		const body: JsonRpcRequest = {
			jsonrpc: '2.0',
			id: requestId,
			method,
			params,
		};

		const timeoutMs =
			options?.timeoutMs ?? server.timeoutMs ?? this.defaultTimeoutMs;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);

		let response: Response;
		try {
			response = await this.fetchFn(url, {
				method: 'POST',
				headers: this.buildHeaders(server, options?.authHeaders),
				body: JSON.stringify(body),
				signal: controller.signal,
			});
		} catch (error) {
			const isAbort =
				error instanceof Error &&
				(error.name === 'AbortError' ||
					error.message.toLowerCase().includes('abort'));
			if (isAbort) {
				throw new McpClientError({
					code: 'TIMEOUT',
					message: `MCP request "${method}" to "${server.id}" timed out after ${timeoutMs}ms.`,
				});
			}
			throw new McpClientError({
				code: 'HTTP_ERROR',
				message: `MCP network error calling "${method}" on "${server.id}": ${error instanceof Error ? error.message : String(error)}`,
			});
		} finally {
			clearTimeout(timer);
		}

		const responseSessionId = response.headers.get('Mcp-Session-Id');
		if (responseSessionId) {
			this.sessionIds.set(server.id, responseSessionId);
		}

		if (!response.ok) {
			const rawErrorBody = await response.text().catch(() => '');
			const redactedError = this.secretRedactor.redact(rawErrorBody.slice(0, 500), {
				targetContext: 'log',
			}).redactedText;
			throw new McpClientError({
				code: 'HTTP_ERROR',
				statusCode: response.status,
				message: `MCP server "${server.id}" returned HTTP ${response.status}: ${redactedError}`,
			});
		}

		const contentType = (response.headers.get('Content-Type') ?? '').toLowerCase();
		let rpcResponse: JsonRpcResponse<TResult> | undefined;

		if (contentType.includes('text/event-stream')) {
			const sseBody = await response.text();
			const parsedMessages = parseSseJsonRpcPayloads(sseBody);
			rpcResponse = parsedMessages.find(
				(msg) => msg.id === requestId,
			) as JsonRpcResponse<TResult> | undefined;
			if (!rpcResponse && parsedMessages.length > 0) {
				rpcResponse = parsedMessages[parsedMessages.length - 1] as JsonRpcResponse<TResult>;
			}
		} else {
			let parsed: unknown;
			try {
				parsed = await response.json();
			} catch {
				throw new McpClientError({
					code: 'INVALID_JSON_RPC',
					message: `MCP server "${server.id}" returned non-JSON response.`,
				});
			}
			if (parsed !== null && typeof parsed === 'object' && 'jsonrpc' in parsed) {
				rpcResponse = parsed as JsonRpcResponse<TResult>;
			}
		}

		if (!rpcResponse) {
			throw new McpClientError({
				code: 'INVALID_JSON_RPC',
				message: `MCP server "${server.id}" returned an empty or malformed JSON-RPC response.`,
			});
		}

		if (isJsonRpcErrorResponse(rpcResponse)) {
			throw new McpClientError({
				code: 'RPC_ERROR',
				rpcCode: rpcResponse.error.code,
				message: `MCP RPC error (${rpcResponse.error.code}) from "${server.id}": ${rpcResponse.error.message}`,
			});
		}

		return rpcResponse.result;
	}

	private async sendJsonRpcNotification(
		server: McpServerRegistration,
		method: string,
		params: Record<string, unknown>,
		options?: McpRequestOptions,
	): Promise<void> {
		const url = this.validateEndpoint(server, options?.ssrfGuardOverride);
		const body: JsonRpcNotification = {
			jsonrpc: '2.0',
			method,
			params,
		};

		const timeoutMs = Math.min(
			options?.timeoutMs ?? server.timeoutMs ?? this.defaultTimeoutMs,
			10_000,
		);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);

		try {
			await this.fetchFn(url, {
				method: 'POST',
				headers: this.buildHeaders(server, options?.authHeaders),
				body: JSON.stringify(body),
				signal: controller.signal,
			});
		} catch {
			// Notifications are best-effort; do not fail initialization if server returns 202/closes
		} finally {
			clearTimeout(timer);
		}
	}
}
