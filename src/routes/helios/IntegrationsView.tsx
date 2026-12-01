import React, { useState } from 'react';
import {
	ArrowsClockwiseIcon,
	PlugsConnectedIcon,
	PlusIcon,
	ShieldCheckIcon,
} from '@phosphor-icons/react';
import {
	BUILT_IN_AGENT_ROLES,
	type AgentRoleId,
	type McpPermissionScope,
	type McpServerRegistration,
	type McpTransportType,
} from 'shared/helios';
import {
	useDiscoverMcpCapabilities,
	useMcpServers,
	useRegisterMcpServer,
	useUpdateMcpAllowlist,
} from '@/hooks/use-helios';
import {
	ApiErrorBanner,
	EmptyState,
	HeliosButton,
	HeliosModal,
	PageHeader,
	SectionCard,
	StatusBadge,
} from '@/components/helios/HeliosPrimitives';

const MATRIX_ROLES: AgentRoleId[] = [
	'software_architect',
	'frontend_engineer',
	'backend_engineer',
	'database_engineer',
	'qa_engineer',
	'security_engineer',
	'code_reviewer',
	'devops_engineer',
];

export function IntegrationsView() {
	const mcpQuery = useMcpServers();
	const registerServer = useRegisterMcpServer();
	const updateAllowlist = useUpdateMcpAllowlist();
	const discoverCapabilities = useDiscoverMcpCapabilities();

	const servers = mcpQuery.data?.servers ?? [];

	const [modalOpen, setModalOpen] = useState(false);
	const [name, setName] = useState('');
	const [description, setDescription] = useState('');
	const [transport, setTransport] = useState<McpTransportType>('streamable_http');
	const [endpointUrl, setEndpointUrl] = useState('');
	const [command, setCommand] = useState('');
	const [permission, setPermission] = useState<McpPermissionScope>('read_only');
	const [requiresApproval, setRequiresApproval] = useState(true);

	const handleRegister = (e: React.FormEvent) => {
		e.preventDefault();
		if (!name.trim()) return;
		registerServer.mutate(
			{
				name: name.trim(),
				description: description.trim(),
				transport,
				endpointUrl:
					transport !== 'stdio_sandbox' ? endpointUrl.trim() || undefined : undefined,
				command:
					transport === 'stdio_sandbox' ? command.trim() || undefined : undefined,
				permissions: [permission],
				agentRoleAllowlist: ['software_architect', 'backend_engineer'],
				requiresApproval,
			},
			{
				onSuccess: () => {
					setName('');
					setDescription('');
					setEndpointUrl('');
					setCommand('');
					setModalOpen(false);
				},
			},
		);
	};

	const handleToggleRoleAccess = (
		server: McpServerRegistration,
		roleId: AgentRoleId,
	) => {
		const hasRole = server.agentRoleAllowlist.includes(roleId);
		const nextRoles = hasRole
			? server.agentRoleAllowlist.filter((r) => r !== roleId)
			: [...server.agentRoleAllowlist, roleId];
		updateAllowlist.mutate({
			id: server.id,
			input: {
				agentRoleAllowlist: nextRoles,
				allowedTools: server.allowedTools,
				deniedTools: server.deniedTools,
				requiresApproval: server.requiresApproval,
			},
		});
	};

	return (
		<div className="mx-auto max-w-7xl space-y-5">
			<PageHeader
				title="MCP Integrations & Tool Allowlists"
				subtitle="Register Model Context Protocol servers (GitHub, Cloudflare Docs, Tech Docs, Browser Run, Read-Only DB, External Dev Tools), discover capabilities safely behind SSRF guards, and govern per-agent tool access."
				badge={
					<StatusBadge tone="success" icon={<ShieldCheckIcon className="size-3" weight="fill" />}>
						SSRF & Least-Privilege Guarded
					</StatusBadge>
				}
				actions={
					<HeliosButton
						variant="primary"
						onClick={() => setModalOpen(true)}
						icon={<PlusIcon className="size-3.5" weight="bold" />}
					>
						Register MCP Server
					</HeliosButton>
				}
			/>

			<ApiErrorBanner
				error={mcpQuery.error}
				onRetry={() => void mcpQuery.refetch()}
			/>

			{/* Registered MCP Servers */}
			<SectionCard
				title="Registered MCP Servers"
				description="Endpoints are validated against SSRF policies and require explicit approval for write or destructive tools."
			>
				{servers.length === 0 ? (
					<EmptyState
						compact
						icon={<PlugsConnectedIcon className="size-4" />}
						title="No MCP servers registered"
						description="Register GitHub MCP, Cloudflare Docs MCP, Tech Docs, Browser Run, or Read-Only DB servers to expose controlled capabilities to Helios agents."
						action={
							<HeliosButton
								variant="primary"
								size="xs"
								onClick={() => setModalOpen(true)}
								icon={<PlusIcon className="size-3" />}
							>
								Register MCP Server
							</HeliosButton>
						}
					/>
				) : (
					<div className="grid grid-cols-1 gap-4 md:grid-cols-2">
						{servers.map((server) => (
							<div
								key={server.id}
								className="rounded-xl border border-kumo-line bg-kumo-canvas/50 p-4 space-y-3"
							>
								<div className="flex flex-wrap items-start justify-between gap-2">
									<div>
										<div className="flex items-center gap-2">
											<h3 className="text-sm font-semibold text-kumo-strong">
												{server.name}
											</h3>
											<StatusBadge
												tone={
													server.status === 'active'
														? 'success'
														: server.status === 'error'
															? 'danger'
															: 'neutral'
												}
											>
												{server.status}
											</StatusBadge>
										</div>
										<p className="mt-0.5 font-mono text-[10px] text-kumo-subtle">
											{server.transport} ·{' '}
											{server.endpointUrl ?? server.command ?? 'local'}
										</p>
									</div>
									<HeliosButton
										size="xs"
										variant="secondary"
										disabled={discoverCapabilities.isPending}
										onClick={() => discoverCapabilities.mutate(server.id)}
										icon={<ArrowsClockwiseIcon className="size-3" />}
									>
										Discover Tools
									</HeliosButton>
								</div>

								<p className="text-xs text-kumo-subtle">
									{server.description || 'No description provided.'}
								</p>

								<div className="flex flex-wrap gap-1.5">
									{server.permissions.map((perm) => (
										<StatusBadge key={perm} tone="info">
											{perm}
										</StatusBadge>
									))}
									<StatusBadge
										tone={server.requiresApproval ? 'warning' : 'success'}
									>
										{server.requiresApproval
											? 'Approval Gate ON'
											: 'Read-Only Auto'}
									</StatusBadge>
								</div>

								<div className="space-y-1">
									<div className="text-[10px] font-semibold uppercase tracking-wider text-kumo-subtle">
										Discovered Capabilities ({server.capabilities.length})
									</div>
									<div className="flex flex-wrap gap-1">
										{server.capabilities.length === 0 ? (
											<span className="text-[11px] text-kumo-subtle">
												Click Discover Tools to inspect server capabilities.
											</span>
										) : (
											server.capabilities.map((cap) => (
												<span
													key={cap.name}
													title={cap.description}
													className="rounded bg-kumo-elevated px-1.5 py-0.5 font-mono text-[10px] text-kumo-default"
												>
													{cap.name}
												</span>
											))
										)}
									</div>
								</div>
							</div>
						))}
					</div>
				)}
			</SectionCard>

			{/* Per-Agent Tool Allowlist Matrix */}
			{servers.length > 0 ? (
				<SectionCard
					title="Per-Agent Role Allowlist Matrix"
					description="Click any cell to grant or revoke an agent role's permission to invoke tools from that MCP server."
				>
					<div className="overflow-x-auto">
						<table className="w-full text-left text-xs">
							<thead>
								<tr className="border-b border-kumo-line text-[10px] uppercase tracking-wider text-kumo-subtle">
									<th className="pb-2 pr-3 font-medium">MCP Server</th>
									{MATRIX_ROLES.map((role) => (
										<th
											key={role}
											className="px-2 pb-2 text-center font-mono font-medium"
										>
											{role.replace(/_engineer|_/, ' ').slice(0, 10)}
										</th>
									))}
								</tr>
							</thead>
							<tbody className="divide-y divide-kumo-line/70">
								{servers.map((server) => (
									<tr key={`matrix-${server.id}`}>
										<td className="py-2.5 pr-3 font-medium text-kumo-strong">
											{server.name}
										</td>
										{MATRIX_ROLES.map((role) => {
											const allowed = server.agentRoleAllowlist.includes(role);
											return (
												<td key={role} className="px-2 py-2.5 text-center">
													<button
														type="button"
														disabled={updateAllowlist.isPending}
														onClick={() =>
															handleToggleRoleAccess(server, role)
														}
														aria-label={`Toggle ${role} access to ${server.name}`}
														className={`inline-flex h-6 w-11 items-center justify-center rounded-md border text-[10px] font-semibold transition-colors ${
															allowed
																? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
																: 'border-kumo-line bg-kumo-canvas text-kumo-subtle hover:text-kumo-strong'
														}`}
													>
														{allowed ? 'ALLOW' : 'DENY'}
													</button>
												</td>
											);
										})}
									</tr>
								))}
							</tbody>
						</table>
					</div>
					<p className="mt-2 text-[11px] text-kumo-subtle">
						All {BUILT_IN_AGENT_ROLES.length} built-in roles default to deny-all for
						unlisted MCP servers.
					</p>
				</SectionCard>
			) : null}

			{/* Register MCP Server Modal */}
			<HeliosModal
				open={modalOpen}
				onClose={() => setModalOpen(false)}
				title="Register MCP Server"
				description="Add a Streamable HTTP, SSE, or sandboxed stdio MCP server."
			>
				<form onSubmit={handleRegister} className="space-y-4">
					<div className="space-y-1">
						<label className="text-xs font-medium text-kumo-strong">
							Server Name
						</label>
						<input
							type="text"
							required
							value={name}
							onChange={(e) => setName(e.target.value)}
							placeholder="e.g., Cloudflare Docs MCP"
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
						/>
					</div>
					<div className="space-y-1">
						<label className="text-xs font-medium text-kumo-strong">
							Description
						</label>
						<input
							type="text"
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							placeholder="Official documentation & schema lookup server"
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
						/>
					</div>
					<div className="grid grid-cols-2 gap-3">
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Transport
							</label>
							<select
								value={transport}
								onChange={(e) =>
									setTransport(e.target.value as McpTransportType)
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 text-xs text-kumo-strong"
							>
								<option value="streamable_http">streamable_http</option>
								<option value="sse">sse</option>
								<option value="stdio_sandbox">stdio_sandbox</option>
							</select>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Permission Scope
							</label>
							<select
								value={permission}
								onChange={(e) =>
									setPermission(e.target.value as McpPermissionScope)
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 text-xs text-kumo-strong"
							>
								<option value="read_only">read_only</option>
								<option value="read_write">read_write</option>
								<option value="execute">execute</option>
							</select>
						</div>
					</div>
					{transport === 'stdio_sandbox' ? (
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Sandbox Command
							</label>
							<input
								type="text"
								required
								value={command}
								onChange={(e) => setCommand(e.target.value)}
								placeholder="helios-mcp-readonly-db"
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 font-mono text-xs text-kumo-strong"
							/>
						</div>
					) : (
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								HTTPS Endpoint URL
							</label>
							<input
								type="url"
								required
								value={endpointUrl}
								onChange={(e) => setEndpointUrl(e.target.value)}
								placeholder="https://docs.mcp.cloudflare.com/mcp"
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 font-mono text-xs text-kumo-strong"
							/>
						</div>
					)}
					<label className="flex items-center gap-2 text-xs">
						<input
							type="checkbox"
							checked={requiresApproval}
							onChange={(e) => setRequiresApproval(e.target.checked)}
						/>
						<span>Require explicit human approval before non-read-only tool calls</span>
					</label>
					<div className="flex justify-end gap-2 pt-2">
						<HeliosButton
							variant="secondary"
							onClick={() => setModalOpen(false)}
						>
							Cancel
						</HeliosButton>
						<HeliosButton
							type="submit"
							variant="primary"
							disabled={registerServer.isPending}
						>
							{registerServer.isPending ? 'Registering…' : 'Register Server'}
						</HeliosButton>
					</div>
				</form>
			</HeliosModal>
		</div>
	);
}
