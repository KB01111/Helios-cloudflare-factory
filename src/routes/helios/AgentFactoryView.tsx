import React, { useState } from 'react';
import {
	PencilSimpleIcon,
	PlusIcon,
	RobotIcon,
	ShieldCheckIcon,
} from '@phosphor-icons/react';
import {
	BUILT_IN_AGENT_ROLES,
	type AgentDefinition,
	type HarnessType,
	type ModelTaskCategory,
	type WorkspacePermissionLevel,
} from 'shared/helios';
import {
	useCreateHeliosAgent,
	useHeliosAgents,
	useUpdateHeliosAgent,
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

const HARNESS_OPTIONS: HarnessType[] = [
	'pi_durable',
	'cloudflare_think',
	'opencode_sandbox',
];

const PERMISSION_OPTIONS: WorkspacePermissionLevel[] = [
	'none',
	'read_only',
	'read_write_branch',
	'read_write_sandbox',
	'deploy_approved',
];

const TASK_CATEGORIES: ModelTaskCategory[] = [
	'planning',
	'architecture',
	'coding',
	'debugging',
	'review',
	'security',
	'documentation',
	'summarization',
	'fast_utility',
];

interface AgentFormState {
	editingId: string | null;
	name: string;
	slug: string;
	description: string;
	systemInstructions: string;
	harnessPreference: HarnessType;
	workspacePermissions: WorkspacePermissionLevel;
	taskCategory: ModelTaskCategory;
	minContextWindow: number;
	requiresToolCalls: boolean;
	allowedToolsCsv: string;
	maxExecutionSteps: number;
	tokenBudget: number;
	retryBudget: number;
	requireApprovalForDeploy: boolean;
	requireApprovalForDestructiveGit: boolean;
	requireApprovalForExternalMcp: boolean;
}

const INITIAL_FORM: AgentFormState = {
	editingId: null,
	name: '',
	slug: '',
	description: '',
	systemInstructions: '',
	harnessPreference: 'pi_durable',
	workspacePermissions: 'read_write_branch',
	taskCategory: 'coding',
	minContextWindow: 16384,
	requiresToolCalls: true,
	allowedToolsCsv: 'read_file, search_code, edit_file, run_tests',
	maxExecutionSteps: 40,
	tokenBudget: 120000,
	retryBudget: 3,
	requireApprovalForDeploy: true,
	requireApprovalForDestructiveGit: true,
	requireApprovalForExternalMcp: true,
};

export function AgentFactoryView() {
	const agentsQuery = useHeliosAgents();
	const createAgent = useCreateHeliosAgent();
	const updateAgent = useUpdateHeliosAgent();

	const [filter, setFilter] = useState<'all' | 'built_in' | 'custom'>('all');
	const [modalOpen, setModalOpen] = useState(false);
	const [form, setForm] = useState<AgentFormState>(INITIAL_FORM);

	const agents = agentsQuery.data?.agents ?? [];
	const filteredAgents = agents.filter((a) => {
		if (filter === 'built_in') return !a.isCustom;
		if (filter === 'custom') return a.isCustom;
		return true;
	});

	const openCreate = () => {
		setForm(INITIAL_FORM);
		setModalOpen(true);
	};

	const openEdit = (agent: AgentDefinition) => {
		setForm({
			editingId: agent.id,
			name: agent.name,
			slug: String(agent.roleId).replace(/^custom:/, ''),
			description: agent.description,
			systemInstructions: agent.systemInstructions,
			harnessPreference: agent.harnessPreference,
			workspacePermissions: agent.workspacePermissions,
			taskCategory: agent.modelRequirements.taskCategory,
			minContextWindow: agent.modelRequirements.minContextWindow,
			requiresToolCalls: agent.modelRequirements.requiresToolCalls,
			allowedToolsCsv: agent.allowedTools.join(', '),
			maxExecutionSteps: agent.maxExecutionSteps,
			tokenBudget: agent.tokenBudget,
			retryBudget: agent.retryBudget,
			requireApprovalForDeploy: agent.approvalRequirements.requireApprovalForDeploy,
			requireApprovalForDestructiveGit:
				agent.approvalRequirements.requireApprovalForDestructiveGit,
			requireApprovalForExternalMcp:
				agent.approvalRequirements.requireApprovalForExternalMcp,
		});
		setModalOpen(true);
	};

	const handleSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		const allowedTools = form.allowedToolsCsv
			.split(',')
			.map((t) => t.trim())
			.filter(Boolean);

		const payload = {
			name: form.name.trim(),
			description: form.description.trim(),
			systemInstructions: form.systemInstructions.trim(),
			harnessPreference: form.harnessPreference,
			workspacePermissions: form.workspacePermissions,
			allowedTools,
			maxExecutionSteps: Number(form.maxExecutionSteps) || 40,
			tokenBudget: Number(form.tokenBudget) || 120000,
			retryBudget: Number(form.retryBudget) || 3,
			modelRequirements: {
				taskCategory: form.taskCategory,
				minContextWindow: Number(form.minContextWindow) || 16384,
				requiresToolCalls: form.requiresToolCalls,
				requiresStructuredOutput: false,
				requiresVision: false,
			},
			approvalRequirements: {
				requireApprovalForDeploy: form.requireApprovalForDeploy,
				requireApprovalForDestructiveGit: form.requireApprovalForDestructiveGit,
				requireApprovalForExternalMcp: form.requireApprovalForExternalMcp,
				requireApprovalForSecretsAccess: true,
				requireApprovalBeforeCompletion: false,
				customApprovalTriggers: [],
			},
		};

		if (form.editingId) {
			updateAgent.mutate(
				{ id: form.editingId, input: payload },
				{ onSuccess: () => setModalOpen(false) },
			);
		} else {
			const cleanSlug = (form.slug || form.name)
				.toLowerCase()
				.replace(/[^a-z0-9_-]+/g, '-')
				.replace(/^-+|-+$/g, '')
				.slice(0, 40);
			createAgent.mutate(
				{
					...payload,
					roleId: cleanSlug ? (`custom:${cleanSlug}` as const) : 'custom',
				},
				{ onSuccess: () => setModalOpen(false) },
			);
		}
	};

	return (
		<div className="mx-auto max-w-7xl space-y-5">
			<PageHeader
				title="Agent Factory"
				subtitle="Manage all 12 built-in software engineering roles and author custom agents with least-privilege workspace permissions, harness preferences, and explicit token/step budgets."
				badge={
					<StatusBadge tone="info">
						{BUILT_IN_AGENT_ROLES.length} Built-In Roles
					</StatusBadge>
				}
				actions={
					<HeliosButton
						variant="primary"
						onClick={openCreate}
						icon={<PlusIcon className="size-3.5" weight="bold" />}
					>
						Create Custom Agent
					</HeliosButton>
				}
			/>

			<ApiErrorBanner
				error={agentsQuery.error}
				onRetry={() => void agentsQuery.refetch()}
			/>

			{/* Filter Tabs */}
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="inline-flex rounded-lg border border-kumo-line bg-kumo-base p-0.5 text-xs">
					{(
						[
							{ id: 'all', label: `All (${agents.length})` },
							{
								id: 'built_in',
								label: `Built-In (${agents.filter((a) => !a.isCustom).length})`,
							},
							{
								id: 'custom',
								label: `Custom (${agents.filter((a) => a.isCustom).length})`,
							},
						] as const
					).map((tab) => (
						<button
							key={tab.id}
							type="button"
							onClick={() => setFilter(tab.id)}
							className={`rounded-md px-3 py-1 font-medium transition-colors ${
								filter === tab.id
									? 'bg-orange-500/12 text-orange-600 dark:text-orange-300'
									: 'text-kumo-subtle hover:text-kumo-strong'
							}`}
						>
							{tab.label}
						</button>
					))}
				</div>
				<span className="text-xs text-kumo-subtle">
					Independent Code Review enforced: authoring role cannot approve its own diff.
				</span>
			</div>

			{filteredAgents.length === 0 ? (
				<SectionCard>
					<EmptyState
						icon={<RobotIcon className="size-5" />}
						title="No agents returned by API"
						description="Sign in or connect the Helios backend to load the 12 built-in software engineering roles and custom agent registry."
						action={
							<HeliosButton
								variant="primary"
								onClick={openCreate}
								icon={<PlusIcon className="size-3.5" />}
							>
								Create Custom Agent
							</HeliosButton>
						}
					/>
				</SectionCard>
			) : (
				<div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
					{filteredAgents.map((agent) => (
						<div
							key={agent.id}
							className="flex flex-col justify-between rounded-xl border border-kumo-line bg-kumo-base p-4"
						>
							<div className="space-y-3">
								<div className="flex items-start justify-between gap-2">
									<div className="min-w-0">
										<div className="flex flex-wrap items-center gap-1.5">
											<h3 className="text-sm font-semibold text-kumo-strong">
												{agent.name}
											</h3>
											{agent.isCustom ? (
												<StatusBadge tone="brand">Custom</StatusBadge>
											) : (
												<StatusBadge tone="neutral">Built-in</StatusBadge>
											)}
										</div>
										<p className="mt-0.5 font-mono text-[11px] text-kumo-subtle">
											{agent.roleId}
										</p>
									</div>
									<button
										type="button"
										onClick={() => openEdit(agent)}
										title="Edit agent configuration"
										className="rounded-md border border-kumo-line p-1.5 text-kumo-subtle hover:bg-kumo-elevated hover:text-kumo-strong"
									>
										<PencilSimpleIcon className="size-3.5" />
									</button>
								</div>

								<p className="text-xs leading-5 text-kumo-subtle">
									{agent.description}
								</p>

								<div className="flex flex-wrap gap-1.5">
									<StatusBadge tone="info">
										{agent.harnessPreference}
									</StatusBadge>
									<StatusBadge tone="neutral">
										{agent.workspacePermissions}
									</StatusBadge>
									<StatusBadge tone="success">
										{agent.modelRequirements.taskCategory}
									</StatusBadge>
								</div>

								<div className="grid grid-cols-3 gap-2 rounded-lg border border-kumo-line bg-kumo-canvas/50 p-2 text-center tabular-nums">
									<div>
										<div className="text-[10px] text-kumo-subtle">Steps</div>
										<div className="text-xs font-semibold text-kumo-strong">
											{agent.maxExecutionSteps}
										</div>
									</div>
									<div>
										<div className="text-[10px] text-kumo-subtle">Tokens</div>
										<div className="text-xs font-semibold text-kumo-strong">
											{Math.round(agent.tokenBudget / 1000)}k
										</div>
									</div>
									<div>
										<div className="text-[10px] text-kumo-subtle">Retries</div>
										<div className="text-xs font-semibold text-kumo-strong">
											{agent.retryBudget}
										</div>
									</div>
								</div>

								<div className="space-y-1">
									<div className="text-[10px] font-semibold uppercase tracking-wider text-kumo-subtle">
										Allowed Tools ({agent.allowedTools.length})
									</div>
									<div className="flex flex-wrap gap-1">
										{agent.allowedTools.slice(0, 6).map((tool) => (
											<span
												key={tool}
												className="rounded bg-kumo-elevated px-1.5 py-0.5 font-mono text-[10px] text-kumo-default"
											>
												{tool}
											</span>
										))}
										{agent.allowedTools.length > 6 ? (
											<span className="text-[10px] text-kumo-subtle">
												+{agent.allowedTools.length - 6} more
											</span>
										) : null}
									</div>
								</div>
							</div>

							<div className="mt-4 flex items-center justify-between border-t border-kumo-line pt-2.5 text-[11px]">
								<span className="inline-flex items-center gap-1 text-kumo-subtle">
									<ShieldCheckIcon className="size-3.5 text-emerald-500" />
									{agent.approvalRequirements.requireApprovalForDeploy
										? 'Deploy gate ON'
										: 'Deploy gate OFF'}
								</span>
								<button
									type="button"
									onClick={() =>
										updateAgent.mutate({
											id: agent.id,
											input: { enabled: !agent.enabled },
										})
									}
									className={`font-medium ${
										agent.enabled
											? 'text-emerald-600 dark:text-emerald-400'
											: 'text-kumo-subtle'
									}`}
								>
									{agent.enabled ? 'Enabled' : 'Disabled'}
								</button>
							</div>
						</div>
					))}
				</div>
			)}

			{/* Agent Creator / Editor Modal */}
			<HeliosModal
				open={modalOpen}
				onClose={() => setModalOpen(false)}
				title={form.editingId ? 'Edit Engineering Agent' : 'Create Custom Agent'}
				description="Configure system instructions, free-tier model requirements, harness preference, tool allowlist, and execution budgets."
				maxWidthClass="max-w-2xl"
			>
				<form onSubmit={handleSubmit} className="space-y-4">
					<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Agent Name
							</label>
							<input
								type="text"
								required
								value={form.name}
								onChange={(e) => setForm({ ...form, name: e.target.value })}
								placeholder="e.g., Accessibility Auditor"
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
							/>
						</div>
						{!form.editingId ? (
							<div className="space-y-1">
								<label className="text-xs font-medium text-kumo-strong">
									Custom Role Slug
								</label>
								<input
									type="text"
									value={form.slug}
									onChange={(e) => setForm({ ...form, slug: e.target.value })}
									placeholder="a11y-auditor"
									className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 font-mono text-xs text-kumo-strong"
								/>
							</div>
						) : null}
					</div>

					<div className="space-y-1">
						<label className="text-xs font-medium text-kumo-strong">
							Role Description
						</label>
						<input
							type="text"
							value={form.description}
							onChange={(e) => setForm({ ...form, description: e.target.value })}
							placeholder="Concise summary of this agent's engineering ownership"
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
						/>
					</div>

					<div className="space-y-1">
						<label className="text-xs font-medium text-kumo-strong">
							System Instructions
						</label>
						<textarea
							rows={4}
							required
							value={form.systemInstructions}
							onChange={(e) =>
								setForm({ ...form, systemInstructions: e.target.value })
							}
							placeholder="Define coding standards, verification obligations, and boundaries..."
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 font-mono text-xs text-kumo-strong"
						/>
					</div>

					<div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Harness Preference
							</label>
							<select
								value={form.harnessPreference}
								onChange={(e) =>
									setForm({
										...form,
										harnessPreference: e.target.value as HarnessType,
									})
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 text-xs text-kumo-strong"
							>
								{HARNESS_OPTIONS.map((h) => (
									<option key={h} value={h}>
										{h}
									</option>
								))}
							</select>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Workspace Permissions
							</label>
							<select
								value={form.workspacePermissions}
								onChange={(e) =>
									setForm({
										...form,
										workspacePermissions: e.target
											.value as WorkspacePermissionLevel,
									})
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 text-xs text-kumo-strong"
							>
								{PERMISSION_OPTIONS.map((p) => (
									<option key={p} value={p}>
										{p}
									</option>
								))}
							</select>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Model Task Category
							</label>
							<select
								value={form.taskCategory}
								onChange={(e) =>
									setForm({
										...form,
										taskCategory: e.target.value as ModelTaskCategory,
									})
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 text-xs text-kumo-strong"
							>
								{TASK_CATEGORIES.map((c) => (
									<option key={c} value={c}>
										{c}
									</option>
								))}
							</select>
						</div>
					</div>

					<div className="grid grid-cols-3 gap-3">
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Max Steps
							</label>
							<input
								type="number"
								min={1}
								max={500}
								value={form.maxExecutionSteps}
								onChange={(e) =>
									setForm({
										...form,
										maxExecutionSteps: Number(e.target.value),
									})
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
							/>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Token Budget
							</label>
							<input
								type="number"
								min={4000}
								step={4000}
								value={form.tokenBudget}
								onChange={(e) =>
									setForm({ ...form, tokenBudget: Number(e.target.value) })
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
							/>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Retry Budget
							</label>
							<input
								type="number"
								min={0}
								max={10}
								value={form.retryBudget}
								onChange={(e) =>
									setForm({ ...form, retryBudget: Number(e.target.value) })
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
							/>
						</div>
					</div>

					<div className="space-y-1">
						<label className="text-xs font-medium text-kumo-strong">
							Allowed Tools (comma-separated)
						</label>
						<input
							type="text"
							value={form.allowedToolsCsv}
							onChange={(e) =>
								setForm({ ...form, allowedToolsCsv: e.target.value })
							}
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 font-mono text-xs text-kumo-strong"
						/>
					</div>

					<div className="grid grid-cols-1 gap-2 rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 sm:grid-cols-3 text-xs">
						<label className="flex items-center gap-2">
							<input
								type="checkbox"
								checked={form.requireApprovalForDeploy}
								onChange={(e) =>
									setForm({
										...form,
										requireApprovalForDeploy: e.target.checked,
									})
								}
							/>
							<span>Approve Deploys</span>
						</label>
						<label className="flex items-center gap-2">
							<input
								type="checkbox"
								checked={form.requireApprovalForDestructiveGit}
								onChange={(e) =>
									setForm({
										...form,
										requireApprovalForDestructiveGit: e.target.checked,
									})
								}
							/>
							<span>Approve Destructive Git</span>
						</label>
						<label className="flex items-center gap-2">
							<input
								type="checkbox"
								checked={form.requireApprovalForExternalMcp}
								onChange={(e) =>
									setForm({
										...form,
										requireApprovalForExternalMcp: e.target.checked,
									})
								}
							/>
							<span>Approve External MCP</span>
						</label>
					</div>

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
							disabled={createAgent.isPending || updateAgent.isPending}
						>
							{form.editingId ? 'Save Changes' : 'Create Agent'}
						</HeliosButton>
					</div>
				</form>
			</HeliosModal>
		</div>
	);
}
