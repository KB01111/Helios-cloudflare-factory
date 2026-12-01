import React, { useState } from 'react';
import {
	CpuIcon,
	PlusIcon,
	ProhibitIcon,
	ShieldCheckIcon,
	TrashIcon,
} from '@phosphor-icons/react';
import type { ExecutionProviderId, ProjectType } from 'shared/helios';
import {
	useComputeStatus,
	useCreateComputeWorkspace,
	useDeleteComputeWorkspace,
	useHeliosProjects,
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

export function ComputeManagerView() {
	const computeQuery = useComputeStatus();
	const projectsQuery = useHeliosProjects();
	const createWorkspace = useCreateComputeWorkspace();
	const deleteWorkspace = useDeleteComputeWorkspace();

	const [modalOpen, setModalOpen] = useState(false);
	const [projectId, setProjectId] = useState('');
	const [providerId, setProviderId] = useState<ExecutionProviderId>('modal');
	const [projectType, setProjectType] = useState<ProjectType>('cloudflare_fullstack');
	const [branchName, setBranchName] = useState('helios/sandbox-run');
	const [cpuLimit, setCpuLimit] = useState(2);
	const [memoryLimitMiB, setMemoryLimitMiB] = useState(2048);

	const data = computeQuery.data;
	const providers = data?.providers ?? [];
	const workspaces = data?.workspaces ?? [];
	const sessions = data?.sessions ?? [];
	const reservations = data?.reservations ?? [];
	const projects = projectsQuery.data?.projects ?? [];

	const handleProvision = (e: React.FormEvent) => {
		e.preventDefault();
		const targetProject = projectId || projects[0]?.id;
		if (!targetProject) return;
		createWorkspace.mutate(
			{
				projectId: targetProject,
				projectType,
				providerId,
				branchName: branchName.trim() || 'helios/sandbox-run',
				cpuLimit,
				memoryLimitMiB,
			},
			{
				onSuccess: () => setModalOpen(false),
			},
		);
	};

	return (
		<div className="mx-auto max-w-7xl space-y-5">
			<PageHeader
				title="Compute Manager"
				subtitle="Manage zero-cost execution providers (Modal Starter with $0 spend-limit verification, E2B trial-disabled in FREE_ONLY, optional Local WSL2 runner, and GitHub Actions CI), active workspaces, and sandbox sessions."
				actions={
					<HeliosButton
						variant="primary"
						onClick={() => setModalOpen(true)}
						icon={<PlusIcon className="size-3.5" weight="bold" />}
					>
						Provision Workspace
					</HeliosButton>
				}
			/>

			<ApiErrorBanner
				error={computeQuery.error}
				onRetry={() => void computeQuery.refetch()}
			/>

			{/* Execution Providers Grid */}
			<SectionCard
				title="Execution Providers"
				description="Paid Cloudflare Containers & Sandbox bindings are permanently excluded in FREE_ONLY mode."
			>
				{providers.length === 0 ? (
					<EmptyState
						compact
						icon={<CpuIcon className="size-4" />}
						title="No compute provider status loaded"
						description="Connect the Helios backend to inspect Modal Starter ($0 spend limit), E2B trial exclusion, Local WSL2, and GitHub Actions CI allowances."
					/>
				) : (
					<div className="grid grid-cols-1 gap-3 md:grid-cols-2">
						{providers.map((p) => (
							<div
								key={p.providerId}
								className="rounded-xl border border-kumo-line bg-kumo-canvas/50 p-4 space-y-2.5"
							>
								<div className="flex flex-wrap items-start justify-between gap-2">
									<div>
										<h3 className="text-xs font-semibold text-kumo-strong">
											{p.displayName}
										</h3>
										<p className="mt-0.5 text-[11px] text-kumo-subtle">
											{p.monthlyAllowanceLabel}
										</p>
									</div>
									<div className="flex flex-wrap items-center gap-1.5">
										{p.providerId === 'modal' && p.zeroSpendVerified ? (
											<StatusBadge
												tone="success"
												icon={<ShieldCheckIcon className="size-3" weight="fill" />}
											>
												$0 Spend Limit Verified
											</StatusBadge>
										) : null}
										{p.status === 'disabled_free_only' ? (
											<StatusBadge
												tone="danger"
												icon={<ProhibitIcon className="size-3" />}
											>
												Trial Disabled (FREE_ONLY)
											</StatusBadge>
										) : p.status === 'available' ? (
											<StatusBadge tone="success">Available</StatusBadge>
										) : (
											<StatusBadge tone="neutral">Optional / Offline</StatusBadge>
										)}
									</div>
								</div>

								<p className="text-xs text-kumo-subtle">{p.notes}</p>

								<div className="flex flex-wrap items-center justify-between gap-2 border-t border-kumo-line pt-2 text-[11px] tabular-nums">
									<span className="font-mono text-kumo-strong">
										{p.remainingAllowanceLabel}
									</span>
									<span className="text-kumo-subtle">
										Workspaces: {p.activeWorkspaces} / {p.maxConcurrentWorkspaces}
									</span>
								</div>
							</div>
						))}
					</div>
				)}
			</SectionCard>

			{/* Active Workspaces & Resource Reservations */}
			<div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
				<SectionCard
					title="Active Workspaces"
					description="Isolated build environments scoped by tenant and task branch."
					className="lg:col-span-7"
				>
					{workspaces.length === 0 ? (
						<EmptyState
							compact
							icon={<CpuIcon className="size-4" />}
							title="No active workspaces"
							description="Provision a Modal Starter or Local WSL2 workspace when running polyglot builds or OpenCode sandboxes."
						/>
					) : (
						<div className="space-y-2.5">
							{workspaces.map((ws) => (
								<div
									key={ws.id}
									className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 text-xs"
								>
									<div className="min-w-0 space-y-1">
										<div className="flex flex-wrap items-center gap-2">
											<span className="font-mono font-semibold text-kumo-strong">
												{ws.id}
											</span>
											<StatusBadge tone="info">{ws.providerId}</StatusBadge>
											<StatusBadge tone="neutral">{ws.projectType}</StatusBadge>
										</div>
										<div className="font-mono text-[11px] text-kumo-subtle">
											Branch: {ws.branchName} · {ws.cpuLimit} vCPU ·{' '}
											{ws.memoryLimitMiB} MiB · {ws.networkPolicy}
										</div>
									</div>
									<HeliosButton
										size="xs"
										variant="danger"
										disabled={deleteWorkspace.isPending}
										onClick={() => deleteWorkspace.mutate(ws.id)}
										icon={<TrashIcon className="size-3.5" />}
									>
										Terminate
									</HeliosButton>
								</div>
							))}
						</div>
					)}
				</SectionCard>

				<SectionCard
					title="Sandbox Sessions & Reservations"
					description="Live ephemeral containers and reserved CPU/RAM slices."
					className="lg:col-span-5"
				>
					{sessions.length === 0 && reservations.length === 0 ? (
						<EmptyState
							compact
							title="No active sandbox sessions"
							description="Sandbox sessions auto-terminate on idle timeout to conserve monthly free compute credits."
						/>
					) : (
						<div className="space-y-2.5">
							{sessions.map((s) => (
								<div
									key={s.id}
									className="rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 text-xs space-y-1"
								>
									<div className="flex items-center justify-between gap-2">
										<span className="font-mono font-semibold text-kumo-strong">
											{s.externalSandboxId ?? s.id}
										</span>
										<StatusBadge
											tone={
												s.status === 'ready' || s.status === 'executing'
													? 'success'
													: 'neutral'
											}
										>
											{s.status}
										</StatusBadge>
									</div>
									<div className="font-mono text-[11px] text-kumo-subtle tabular-nums">
										{s.providerId} · {s.computeSecondsUsed}s used · est. $
										{s.estimatedCreditUsd.toFixed(2)} free credit
									</div>
								</div>
							))}
							{reservations.map((r) => (
								<div
									key={r.id}
									className="flex items-center justify-between rounded-md border border-kumo-line px-3 py-2 text-[11px]"
								>
									<span className="font-mono text-kumo-strong">
										Res {r.id} ({r.providerId})
									</span>
									<span className="font-mono text-kumo-subtle">
										{r.cpuReserved} vCPU / {r.memoryReservedMiB} MiB · {r.status}
									</span>
								</div>
							))}
						</div>
					)}
				</SectionCard>
			</div>

			{/* Provision Workspace Modal */}
			<HeliosModal
				open={modalOpen}
				onClose={() => setModalOpen(false)}
				title="Provision Zero-Cost Compute Workspace"
				description="Launch an isolated workspace on an eligible FREE_ONLY execution provider."
			>
				<form onSubmit={handleProvision} className="space-y-4">
					<div className="space-y-1">
						<label className="text-xs font-medium text-kumo-strong">Project</label>
						<select
							value={projectId || projects[0]?.id || ''}
							onChange={(e) => setProjectId(e.target.value)}
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
						>
							{projects.length === 0 ? (
								<option value="">Create a project in Mission Control first</option>
							) : (
								projects.map((p) => (
									<option key={p.id} value={p.id}>
										{p.name}
									</option>
								))
							)}
						</select>
					</div>
					<div className="grid grid-cols-2 gap-3">
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Execution Provider
							</label>
							<select
								value={providerId}
								onChange={(e) =>
									setProviderId(e.target.value as ExecutionProviderId)
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 text-xs text-kumo-strong"
							>
								<option value="modal">modal (Starter $0 cap)</option>
								<option value="local_wsl">local_wsl (Local runner)</option>
								<option value="github_actions">github_actions (CI)</option>
							</select>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Project Type
							</label>
							<select
								value={projectType}
								onChange={(e) => setProjectType(e.target.value as ProjectType)}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 text-xs text-kumo-strong"
							>
								<option value="cloudflare_fullstack">cloudflare_fullstack</option>
								<option value="react_vite">react_vite</option>
								<option value="node">node</option>
								<option value="python">python</option>
								<option value="rust">rust</option>
							</select>
						</div>
					</div>
					<div className="grid grid-cols-3 gap-3">
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">Branch</label>
							<input
								type="text"
								value={branchName}
								onChange={(e) => setBranchName(e.target.value)}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 font-mono text-xs text-kumo-strong"
							/>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">vCPU</label>
							<input
								type="number"
								min={1}
								max={4}
								value={cpuLimit}
								onChange={(e) => setCpuLimit(Number(e.target.value))}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 text-xs text-kumo-strong"
							/>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">RAM (MiB)</label>
							<input
								type="number"
								min={512}
								max={4096}
								step={512}
								value={memoryLimitMiB}
								onChange={(e) => setMemoryLimitMiB(Number(e.target.value))}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 text-xs text-kumo-strong"
							/>
						</div>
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
							disabled={createWorkspace.isPending || projects.length === 0}
						>
							{createWorkspace.isPending ? 'Provisioning…' : 'Provision'}
						</HeliosButton>
					</div>
				</form>
			</HeliosModal>
		</div>
	);
}
