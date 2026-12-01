import type { AgentRoleId } from '../../../shared/helios/agents';
import type {
	McpPermissionScope,
	McpServerRegistration,
	McpServerStatus,
	McpToolCapability,
	McpToolInvocationRecord,
	McpTransportType,
	SecretRedactionReport,
} from '../../../shared/helios/github-mcp-security';
import type { UntrustedInputAssessment } from '../security/untrusted-input';

export type {
	AgentRoleId,
	McpPermissionScope,
	McpServerRegistration,
	McpServerStatus,
	McpToolCapability,
	McpToolInvocationRecord,
	McpTransportType,
};

// ========================================
// JSON-RPC 2.0 STREAMABLE HTTP PROTOCOL
// ========================================

export type JsonRpcId = string | number;

export interface JsonRpcRequest<TParams = Record<string, unknown>> {
	readonly jsonrpc: '2.0';
	readonly id: JsonRpcId;
	readonly method: string;
	readonly params?: TParams;
}

export interface JsonRpcNotification<TParams = Record<string, unknown>> {
	readonly jsonrpc: '2.0';
	readonly method: string;
	readonly params?: TParams;
}

export interface JsonRpcErrorObject {
	readonly code: number;
	readonly message: string;
	readonly data?: unknown;
}

export interface JsonRpcSuccessResponse<TResult = unknown> {
	readonly jsonrpc: '2.0';
	readonly id: JsonRpcId;
	readonly result: TResult;
}

export interface JsonRpcErrorResponse {
	readonly jsonrpc: '2.0';
	readonly id: JsonRpcId | null;
	readonly error: JsonRpcErrorObject;
}

export type JsonRpcResponse<TResult = unknown> =
	| JsonRpcSuccessResponse<TResult>
	| JsonRpcErrorResponse;

// ========================================
// MCP PROTOCOL MESSAGES (WORKERS-SAFE)
// ========================================

export type McpProtocolVersion = '2025-03-26' | '2024-11-05';

export interface McpClientInfo {
	readonly name: string;
	readonly version: string;
}

export interface McpServerInfo {
	readonly name: string;
	readonly version: string;
}

export interface McpInitializeParams {
	readonly protocolVersion: McpProtocolVersion;
	readonly capabilities: {
		readonly tools?: Record<string, unknown>;
		readonly sampling?: Record<string, unknown>;
	};
	readonly clientInfo: McpClientInfo;
}

export interface McpInitializeResult {
	readonly protocolVersion: string;
	readonly capabilities: {
		readonly tools?: { readonly listChanged?: boolean };
		readonly resources?: { readonly subscribe?: boolean; readonly listChanged?: boolean };
		readonly prompts?: { readonly listChanged?: boolean };
	};
	readonly serverInfo: McpServerInfo;
	readonly instructions?: string;
}

export interface McpRemoteToolAnnotations {
	readonly title?: string;
	readonly readOnlyHint?: boolean;
	readonly destructiveHint?: boolean;
	readonly idempotentHint?: boolean;
	readonly openWorldHint?: boolean;
}

export interface McpRemoteToolDefinition {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema: Record<string, unknown>;
	readonly annotations?: McpRemoteToolAnnotations;
}

export interface McpToolsListResult {
	readonly tools: McpRemoteToolDefinition[];
	readonly nextCursor?: string;
}

export interface McpToolCallParams {
	readonly name: string;
	readonly arguments?: Record<string, unknown>;
}

export type McpContentBlock =
	| {
			readonly type: 'text';
			readonly text: string;
	  }
	| {
			readonly type: 'image';
			readonly data: string;
			readonly mimeType: string;
	  }
	| {
			readonly type: 'resource';
			readonly resource: {
				readonly uri: string;
				readonly mimeType?: string;
				readonly text?: string;
			};
	  };

export interface McpToolCallResult {
	readonly content: McpContentBlock[];
	readonly isError?: boolean;
	readonly structuredContent?: Record<string, unknown>;
}

export interface SanitizedMcpToolCallResult {
	readonly serverId: string;
	readonly serverName: string;
	readonly toolName: string;
	readonly isError: boolean;
	readonly content: McpContentBlock[];
	readonly structuredContent?: Record<string, unknown>;
	readonly framedOutput: string;
	readonly redactionReport: SecretRedactionReport;
	readonly injectionAssessment: UntrustedInputAssessment;
	readonly durationMs: number;
}

// ========================================
// LOCAL HANDLER & CATALOG DEFINITIONS
// ========================================

export interface McpToolExecutionContext {
	readonly serverId: string;
	readonly userId: string;
	readonly projectId?: string;
	readonly taskId?: string;
	readonly agentId: string;
	readonly roleId: AgentRoleId;
	readonly approvalId?: string;
	readonly authHeaders?: Readonly<Record<string, string>>;
}

export type McpLocalToolHandler = (
	toolName: string,
	args: Readonly<Record<string, unknown>>,
	context: McpToolExecutionContext,
) => Promise<McpToolCallResult>;

export interface McpServerCatalogEntry {
	readonly id: string;
	readonly category:
		| 'github'
		| 'cloudflare_docs'
		| 'tech_docs'
		| 'browser_automation'
		| 'database_inspection'
		| 'external_developer_tool';
	readonly registration: McpServerRegistration;
	readonly freeTierNote: string;
	readonly egressAllowedDomains: ReadonlyArray<string>;
	readonly localHandler?: McpLocalToolHandler;
}

export interface AgentMcpPolicy {
	readonly roleId: AgentRoleId;
	/**
	 * Explicit map of serverId -> allowed tool names for this agent role.
	 * Deny-by-default: a tool not listed here is never exposed to the agent.
	 */
	readonly allowedToolsByServer: Readonly<Record<string, ReadonlyArray<string>>>;
	readonly deniedTools?: ReadonlyArray<string>;
}
