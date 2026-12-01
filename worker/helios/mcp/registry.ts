import type { AgentRoleId } from '../../../shared/helios/agents';
import {
	McpServerRegistrationSchema,
	type McpServerRegistration,
	type McpToolCapability,
	type McpToolInvocationRecord,
} from '../../../shared/helios/github-mcp-security';
import { SecretRedactor } from '../security/secret-redactor';
import { SsrfGuard } from '../security/ssrf-guard';
import { TenantIsolationGuard } from '../security/tenant-guard';
import { UntrustedInputGuard } from '../security/untrusted-input';
import {
	McpClientError,
	McpStreamableHttpClient,
	sanitizeMcpToolResult,
	type McpRequestOptions,
} from './client';
import type {
	AgentMcpPolicy,
	McpLocalToolHandler,
	SanitizedMcpToolCallResult,
} from './types';

export interface CapabilityCacheEntry {
	readonly capabilities: McpToolCapability[];
	readonly discoveredAtMs: number;
	readonly expiresAtMs: number;
}

export type McpAuthDenialCode =
	| 'SERVER_NOT_FOUND'
	| 'SERVER_INACTIVE'
	| 'FREE_ONLY_NOT_APPROVED'
	| 'TENANT_ISOLATION_DENIED'
	| 'ROLE_NOT_ALLOWED_ON_SERVER'
	| 'AGENT_POLICY_MISSING'
	| 'TOOL_DENIED_BY_SERVER'
	| 'TOOL_NOT_IN_SERVER_ALLOWLIST'
	| 'TOOL_DENIED_BY_AGENT_POLICY'
	| 'TOOL_NOT_IN_AGENT_ALLOWLIST'
	| 'APPROVAL_REQUIRED';

export interface McpAuthorizationRequest {
	readonly serverId: string;
	readonly toolName: string;
	readonly userId: string;
	readonly projectId?: string;
	readonly roleId: AgentRoleId;
	readonly approvalId?: string;
	readonly freeOnly?: boolean;
}

export interface McpAuthorizationDecision {
	readonly allowed: boolean;
	readonly requiresApproval: boolean;
	readonly code?: McpAuthDenialCode;
	readonly reason?: string;
	readonly capability?: McpToolCapability;
}

export interface AuthorizedMcpTool {
	readonly serverId: string;
	readonly serverName: string;
	readonly toolName: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
	readonly readOnly: boolean;
	readonly destructive: boolean;
	readonly requiresApproval: boolean;
}

export interface McpInvokeToolRequest {
	readonly serverId: string;
	readonly toolName: string;
	readonly arguments?: Record<string, unknown>;
	readonly userId: string;
	readonly projectId?: string;
	readonly taskId?: string;
	readonly agentId: string;
	readonly roleId: AgentRoleId;
	readonly approvalId?: string;
	readonly freeOnly?: boolean;
	readonly authHeaders?: Readonly<Record<string, string>>;
}

export interface McpInvokeToolOutcome {
	readonly result?: SanitizedMcpToolCallResult;
	readonly record: McpToolInvocationRecord;
	readonly authorization: McpAuthorizationDecision;
}

export interface McpPermissionRegistryOptions {
	readonly client?: McpStreamableHttpClient;
	readonly ssrfGuard?: SsrfGuard;
	readonly tenantGuard?: TenantIsolationGuard;
	readonly secretRedactor?: SecretRedactor;
	readonly untrustedInputGuard?: UntrustedInputGuard;
	readonly capabilityCacheTtlMs?: number;
	readonly freeOnlyDefault?: boolean;
}

export class McpPermissionRegistry {
	private readonly servers = new Map<string, McpServerRegistration>();
	private readonly localHandlers = new Map<string, McpLocalToolHandler>();
	private readonly serverEgressDomains = new Map<string, ReadonlyArray<string>>();
	private readonly capabilityCache = new Map<string, CapabilityCacheEntry>();
	private readonly agentPolicies = new Map<AgentRoleId, AgentMcpPolicy>();
	private readonly invocationHistory: McpToolInvocationRecord[] = [];

	private readonly client: McpStreamableHttpClient;
	private readonly ssrfGuard: SsrfGuard;
	private readonly tenantGuard: TenantIsolationGuard;
	private readonly secretRedactor: SecretRedactor;
	private readonly untrustedInputGuard: UntrustedInputGuard;
	private readonly capabilityCacheTtlMs: number;
	private readonly freeOnlyDefault: boolean;

	constructor(options?: McpPermissionRegistryOptions) {
		this.ssrfGuard = options?.ssrfGuard ?? new SsrfGuard();
		this.tenantGuard = options?.tenantGuard ?? new TenantIsolationGuard();
		this.secretRedactor = options?.secretRedactor ?? new SecretRedactor();
		this.untrustedInputGuard =
			options?.untrustedInputGuard ??
			new UntrustedInputGuard({ secretRedactor: this.secretRedactor });
		this.client =
			options?.client ??
			new McpStreamableHttpClient({
				ssrfGuard: this.ssrfGuard,
				secretRedactor: this.secretRedactor,
				untrustedInputGuard: this.untrustedInputGuard,
			});
		this.capabilityCacheTtlMs = options?.capabilityCacheTtlMs ?? 5 * 60 * 1000;
		this.freeOnlyDefault = options?.freeOnlyDefault ?? true;
	}

	public registerServer(
		registration: McpServerRegistration,
		options?: {
			readonly localHandler?: McpLocalToolHandler;
			readonly egressAllowedDomains?: ReadonlyArray<string>;
			readonly validateEndpoint?: boolean;
		},
	): McpServerRegistration {
		const validated = McpServerRegistrationSchema.parse(registration);

		if (
			(options?.validateEndpoint ?? true) &&
			validated.endpointUrl &&
			(validated.transport === 'streamable_http' || validated.transport === 'sse')
		) {
			const guard = options?.egressAllowedDomains?.length
				? new SsrfGuard({ allowedDomains: options.egressAllowedDomains })
				: this.ssrfGuard;
			const ssrf = guard.validate(validated.endpointUrl);
			if (!ssrf.allowed) {
				throw new McpClientError({
					code: 'SSRF_BLOCKED',
					message: `Cannot register MCP server "${validated.id}": ${ssrf.reason ?? 'endpoint blocked by SSRF guard'}.`,
				});
			}
		}

		this.servers.set(validated.id, validated);
		if (options?.localHandler) {
			this.localHandlers.set(validated.id, options.localHandler);
		}
		if (options?.egressAllowedDomains) {
			this.serverEgressDomains.set(validated.id, options.egressAllowedDomains);
		}
		if (validated.capabilities.length > 0) {
			this.cacheCapabilities(validated.id, validated.capabilities);
		}

		return validated;
	}

	public unregisterServer(serverId: string): boolean {
		this.localHandlers.delete(serverId);
		this.serverEgressDomains.delete(serverId);
		this.capabilityCache.delete(serverId);
		return this.servers.delete(serverId);
	}

	public getServer(serverId: string): McpServerRegistration | undefined {
		return this.servers.get(serverId);
	}

	public listServersForContext(context: {
		readonly userId: string;
		readonly projectId?: string;
	}): McpServerRegistration[] {
		const out: McpServerRegistration[] = [];
		for (const server of this.servers.values()) {
			const check = this.tenantGuard.checkTenantMatch(
				{ userId: context.userId, projectId: context.projectId },
				{
					resourceType: 'mcp_server',
					resourceId: server.id,
					ownerUserId: server.userId,
					projectId: server.projectId,
				},
			);
			if (check.allowed) {
				out.push(server);
			}
		}
		return out;
	}

	/**
	 * Sets the strict per-agent allowlist policy.
	 * Prevents exposing every connected MCP server/tool to every agent.
	 */
	public setAgentPolicy(policy: AgentMcpPolicy): void {
		this.agentPolicies.set(policy.roleId, policy);
	}

	public getAgentPolicy(roleId: AgentRoleId): AgentMcpPolicy | undefined {
		return this.agentPolicies.get(roleId);
	}

	public cacheCapabilities(
		serverId: string,
		capabilities: ReadonlyArray<McpToolCapability>,
		nowMs = Date.now(),
	): void {
		this.capabilityCache.set(serverId, {
			capabilities: [...capabilities],
			discoveredAtMs: nowMs,
			expiresAtMs: nowMs + this.capabilityCacheTtlMs,
		});
	}

	public getCachedCapabilities(
		serverId: string,
		nowMs = Date.now(),
	): McpToolCapability[] | undefined {
		const entry = this.capabilityCache.get(serverId);
		if (!entry) {
			return undefined;
		}
		if (nowMs > entry.expiresAtMs) {
			this.capabilityCache.delete(serverId);
			return undefined;
		}
		return [...entry.capabilities];
	}

	public invalidateCapabilities(serverId: string): void {
		this.capabilityCache.delete(serverId);
	}

	public async discoverCapabilities(
		serverId: string,
		options?: McpRequestOptions & { readonly forceRefresh?: boolean },
	): Promise<McpToolCapability[]> {
		const server = this.servers.get(serverId);
		if (!server) {
			throw new McpClientError({
				code: 'MISSING_ENDPOINT',
				message: `MCP server "${serverId}" is not registered.`,
			});
		}

		if (!options?.forceRefresh) {
			const cached = this.getCachedCapabilities(serverId);
			if (cached) {
				return cached;
			}
		}

		// Local built-in servers declare their static capabilities directly
		if (this.localHandlers.has(serverId) && !server.endpointUrl) {
			this.cacheCapabilities(serverId, server.capabilities);
			return [...server.capabilities];
		}

		const allowedDomains = this.serverEgressDomains.get(serverId);
		const ssrfGuardOverride =
			options?.ssrfGuardOverride ??
			(allowedDomains?.length
				? new SsrfGuard({ allowedDomains })
				: undefined);

		await this.client.initialize(server, {
			...options,
			ssrfGuardOverride,
		});
		const capabilities = await this.client.listTools(server, {
			...options,
			ssrfGuardOverride,
		});
		this.cacheCapabilities(serverId, capabilities);
		this.servers.set(serverId, {
			...server,
			capabilities,
			lastHealthCheckAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		});
		return capabilities;
	}

	/**
	 * Returns ONLY the tools explicitly permitted for a specific agent role within
	 * the tenant/project context. Never exposes all connected tools to every agent.
	 */
	public getToolsForAgent(context: {
		readonly userId: string;
		readonly projectId?: string;
		readonly roleId: AgentRoleId;
		readonly freeOnly?: boolean;
	}): AuthorizedMcpTool[] {
		const policy = this.agentPolicies.get(context.roleId);
		if (!policy) {
			return [];
		}

		const authorized: AuthorizedMcpTool[] = [];
		const accessibleServers = this.listServersForContext({
			userId: context.userId,
			projectId: context.projectId,
		});

		for (const server of accessibleServers) {
			if (server.status !== 'active') {
				continue;
			}
			const freeOnly = context.freeOnly ?? this.freeOnlyDefault;
			if (freeOnly && !server.freeOnlyApproved) {
				continue;
			}
			if (!server.agentRoleAllowlist.includes(context.roleId)) {
				continue;
			}

			const agentAllowedTools = policy.allowedToolsByServer[server.id];
			if (!agentAllowedTools || agentAllowedTools.length === 0) {
				continue;
			}

			const capabilities =
				this.getCachedCapabilities(server.id) ?? server.capabilities;
			const capabilityByName = new Map(capabilities.map((c) => [c.name, c]));

			for (const toolName of agentAllowedTools) {
				if (server.deniedTools.includes(toolName)) {
					continue;
				}
				if (
					server.allowedTools.length > 0 &&
					!server.allowedTools.includes(toolName)
				) {
					continue;
				}
				if (
					policy.deniedTools?.includes(toolName) ||
					policy.deniedTools?.includes(`${server.id}:${toolName}`)
				) {
					continue;
				}

				const cap = capabilityByName.get(toolName);
				authorized.push({
					serverId: server.id,
					serverName: server.name,
					toolName,
					description: cap?.description ?? '',
					inputSchema: cap?.inputSchema ?? {},
					readOnly: cap?.readOnly ?? true,
					destructive: cap?.destructive ?? false,
					requiresApproval:
						server.requiresApproval ||
						Boolean(cap?.requiresApproval) ||
						Boolean(cap?.destructive),
				});
			}
		}

		return authorized;
	}

	public authorizeToolCall(
		request: McpAuthorizationRequest,
	): McpAuthorizationDecision {
		const server = this.servers.get(request.serverId);
		if (!server) {
			return {
				allowed: false,
				requiresApproval: false,
				code: 'SERVER_NOT_FOUND',
				reason: `MCP server "${request.serverId}" is not registered.`,
			};
		}

		if (server.status !== 'active') {
			return {
				allowed: false,
				requiresApproval: false,
				code: 'SERVER_INACTIVE',
				reason: `MCP server "${server.id}" is not active (status: ${server.status}).`,
			};
		}

		const freeOnly = request.freeOnly ?? this.freeOnlyDefault;
		if (freeOnly && !server.freeOnlyApproved) {
			return {
				allowed: false,
				requiresApproval: false,
				code: 'FREE_ONLY_NOT_APPROVED',
				reason: `MCP server "${server.id}" is not approved for FREE_ONLY mode.`,
			};
		}

		const tenantResult = this.tenantGuard.checkTenantMatch(
			{ userId: request.userId, projectId: request.projectId },
			{
				resourceType: 'mcp_server',
				resourceId: server.id,
				ownerUserId: server.userId,
				projectId: server.projectId,
			},
		);
		if (!tenantResult.allowed) {
			return {
				allowed: false,
				requiresApproval: false,
				code: 'TENANT_ISOLATION_DENIED',
				reason: tenantResult.reason ?? 'Tenant isolation check failed.',
			};
		}

		// Server-level role allowlist (deny-by-default if empty)
		if (!server.agentRoleAllowlist.includes(request.roleId)) {
			return {
				allowed: false,
				requiresApproval: false,
				code: 'ROLE_NOT_ALLOWED_ON_SERVER',
				reason: `Agent role "${request.roleId}" is not in server "${server.id}" agentRoleAllowlist.`,
			};
		}

		if (server.deniedTools.includes(request.toolName)) {
			return {
				allowed: false,
				requiresApproval: false,
				code: 'TOOL_DENIED_BY_SERVER',
				reason: `Tool "${request.toolName}" is explicitly denied on server "${server.id}".`,
			};
		}

		if (
			server.allowedTools.length > 0 &&
			!server.allowedTools.includes(request.toolName)
		) {
			return {
				allowed: false,
				requiresApproval: false,
				code: 'TOOL_NOT_IN_SERVER_ALLOWLIST',
				reason: `Tool "${request.toolName}" is not in server "${server.id}" allowedTools.`,
			};
		}

		// Strict per-agent tool allowlist
		const policy = this.agentPolicies.get(request.roleId);
		if (!policy) {
			return {
				allowed: false,
				requiresApproval: false,
				code: 'AGENT_POLICY_MISSING',
				reason: `No per-agent MCP allowlist policy is configured for role "${request.roleId}".`,
			};
		}

		if (
			policy.deniedTools?.includes(request.toolName) ||
			policy.deniedTools?.includes(`${server.id}:${request.toolName}`)
		) {
			return {
				allowed: false,
				requiresApproval: false,
				code: 'TOOL_DENIED_BY_AGENT_POLICY',
				reason: `Tool "${request.toolName}" is explicitly denied by agent policy for "${request.roleId}".`,
			};
		}

		const permittedTools = policy.allowedToolsByServer[server.id] ?? [];
		if (!permittedTools.includes(request.toolName)) {
			return {
				allowed: false,
				requiresApproval: false,
				code: 'TOOL_NOT_IN_AGENT_ALLOWLIST',
				reason: `Agent role "${request.roleId}" is not granted tool "${request.toolName}" on server "${server.id}".`,
			};
		}

		const capabilities =
			this.getCachedCapabilities(server.id) ?? server.capabilities;
		const capability = capabilities.find((c) => c.name === request.toolName);
		const needsApproval =
			server.requiresApproval ||
			Boolean(capability?.requiresApproval) ||
			Boolean(capability?.destructive);

		if (needsApproval && !request.approvalId) {
			return {
				allowed: false,
				requiresApproval: true,
				code: 'APPROVAL_REQUIRED',
				reason: `Tool "${request.toolName}" on "${server.id}" requires explicit user approval before invocation.`,
				...(capability ? { capability } : {}),
			};
		}

		return {
			allowed: true,
			requiresApproval: needsApproval,
			...(capability ? { capability } : {}),
		};
	}

	public async invokeTool(
		request: McpInvokeToolRequest,
	): Promise<McpInvokeToolOutcome> {
		const startedAt = Date.now();
		const authorization = this.authorizeToolCall({
			serverId: request.serverId,
			toolName: request.toolName,
			userId: request.userId,
			projectId: request.projectId,
			roleId: request.roleId,
			approvalId: request.approvalId,
			freeOnly: request.freeOnly,
		});

		if (!authorization.allowed) {
			const record: McpToolInvocationRecord = {
				id: crypto.randomUUID(),
				serverId: request.serverId,
				...(request.projectId ? { projectId: request.projectId } : {}),
				...(request.taskId ? { taskId: request.taskId } : {}),
				agentId: request.agentId,
				roleId: request.roleId,
				toolName: request.toolName,
				approved: Boolean(request.approvalId),
				...(request.approvalId ? { approvalId: request.approvalId } : {}),
				status: 'blocked',
				durationMs: Math.max(0, Date.now() - startedAt),
				errorMessage: authorization.reason,
				invokedAt: new Date().toISOString(),
			};
			this.invocationHistory.push(record);
			return { authorization, record };
		}

		const server = this.servers.get(request.serverId)!;
		const localHandler = this.localHandlers.get(request.serverId);

		try {
			let result: SanitizedMcpToolCallResult;
			if (localHandler) {
				const rawLocalResult = await localHandler(
					request.toolName,
					request.arguments ?? {},
					{
						serverId: server.id,
						userId: request.userId,
						projectId: request.projectId,
						taskId: request.taskId,
						agentId: request.agentId,
						roleId: request.roleId,
						approvalId: request.approvalId,
						authHeaders: request.authHeaders,
					},
				);
				result = sanitizeMcpToolResult({
					serverId: server.id,
					serverName: server.name,
					toolName: request.toolName,
					rawResult: rawLocalResult,
					durationMs: Math.max(0, Date.now() - startedAt),
					secretRedactor: this.secretRedactor,
					untrustedInputGuard: this.untrustedInputGuard,
				});
			} else {
				const allowedDomains = this.serverEgressDomains.get(server.id);
				const ssrfGuardOverride = allowedDomains?.length
					? new SsrfGuard({ allowedDomains })
					: undefined;
				result = await this.client.callTool(
					server,
					{
						name: request.toolName,
						arguments: request.arguments ?? {},
					},
					{
						authHeaders: request.authHeaders,
						ssrfGuardOverride,
					},
				);
			}

			const record: McpToolInvocationRecord = {
				id: crypto.randomUUID(),
				serverId: server.id,
				...(request.projectId ? { projectId: request.projectId } : {}),
				...(request.taskId ? { taskId: request.taskId } : {}),
				agentId: request.agentId,
				roleId: request.roleId,
				toolName: request.toolName,
				approved: true,
				...(request.approvalId ? { approvalId: request.approvalId } : {}),
				status: result.isError ? 'failed' : 'succeeded',
				durationMs: result.durationMs,
				...(result.isError ? { errorMessage: 'Tool returned error content.' } : {}),
				invokedAt: new Date().toISOString(),
			};
			this.invocationHistory.push(record);

			return {
				result,
				record,
				authorization,
			};
		} catch (error) {
			const isTimeout =
				error instanceof McpClientError && error.code === 'TIMEOUT';
			const record: McpToolInvocationRecord = {
				id: crypto.randomUUID(),
				serverId: server.id,
				...(request.projectId ? { projectId: request.projectId } : {}),
				...(request.taskId ? { taskId: request.taskId } : {}),
				agentId: request.agentId,
				roleId: request.roleId,
				toolName: request.toolName,
				approved: true,
				...(request.approvalId ? { approvalId: request.approvalId } : {}),
				status: isTimeout ? 'timed_out' : 'failed',
				durationMs: Math.max(0, Date.now() - startedAt),
				errorMessage: error instanceof Error ? error.message : String(error),
				invokedAt: new Date().toISOString(),
			};
			this.invocationHistory.push(record);
			return {
				record,
				authorization,
			};
		}
	}

	public getInvocationHistory(): ReadonlyArray<McpToolInvocationRecord> {
		return [...this.invocationHistory];
	}
}
