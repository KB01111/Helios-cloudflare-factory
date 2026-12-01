import React, { useState } from 'react';
import {
	ArrowCounterClockwiseIcon,
	ArrowSquareOutIcon,
	BrowserIcon,
	CheckCircleIcon,
	MagnifyingGlassIcon,
	RocketLaunchIcon,
	TrashIcon,
	WarningCircleIcon,
} from '@phosphor-icons/react';
import type {
	DeploymentCompatibilityReport,
	DeploymentTarget,
	ProjectType,
} from 'shared/helios';
import {
	useAnalyzeCompatibility,
	useApproveDeployment,
	useCreateDeployment,
	useDeletePreview,
	useDeployments,
	useHeliosProjects,
	usePreviews,
	useRollbackDeployment,
} from '@/hooks/use-helios';
import {
	ApiErrorBanner,
	EmptyState,
	HeliosButton,
	PageHeader,
	SectionCard,
	StatusBadge,
} from '@/components/helios/HeliosPrimitives';

const PROJECT_TYPES: ProjectType[] = [
	'static',
	'react_vite',
	'cloudflare_worker',
	'cloudflare_fullstack',
	'node',
	'python',
	'nextjs',
	'rust',
	'dotnet',
	'tauri',
	'electron',
	'swift_ios',
];

const DEPLOYMENT_TARGETS: DeploymentTarget[] = [
	'cloudflare_workers_assets',
	'cloudflare_pages',
	'github_pages',
	'source_export_blocked',
];

export function DeploymentsView() {
	const deploymentsQuery = useDeployments();
	const previewsQuery = usePreviews();
	const projectsQuery = useHeliosProjects();
	const analyzeCompatibility = useAnalyzeCompatibility();
	const createDeployment = useCreateDeployment();
	const approveDeployment = useApproveDeployment();
	const rollbackDeployment = useRollbackDeployment();
	const deletePreview = useDeletePreview();

	// Compatibility analyzer inputs
	const [analyzeType, setAnalyzeType] = useState<ProjectType>('cloudflare_fullstack');
	const [requestedTarget, setRequestedTarget] = useState<DeploymentTarget>(
		'cloudflare_workers_assets',
	);
	const [hasNativeDeps, setHasNativeDeps] = useState(false);
	const [hasDynamicServer, setHasDynamicServer] = useState(false);
	const [report, setReport] = useState<DeploymentCompatibilityReport | null>(null);

	const deployments = deploymentsQuery.data?.deployments ?? [];
	const previews = previewsQuery.data?.previews ?? [];
	const projects = projectsQuery.data?.projects ?? [];

	const handleRunAnalyzer = (e: React.FormEvent) => {
		e.preventDefault();
		analyzeCompatibility.mutate(
			{
				projectType: analyzeType,
				requestedTarget,
				hasNativeDependencies: hasNativeDeps,
				hasDynamicServerRuntime: hasDynamicServer,
			},
			{
				onSuccess: (res) => setReport(res),
			},
		);
	};

	const handleRequestDeploy = () => {
		const targetProject = projects[0];
		if (!targetProject) return;
		createDeployment.mutate({
			projectId: targetProject.id,
			projectType: analyzeType,
			target: report?.recommendedTarget ?? requestedTarget,
			environment: 'preview',
		});
	};

	return (
		<div className="mx-auto max-w-7xl space-y-5">
			<PageHeader
				title="Deployments & Compatibility"
				subtitle="Evaluate project compatibility against zero-cost targets (Cloudflare Workers Static Assets, Cloudflare Pages, GitHub Pages), manage tiered previews, approve releases, and roll back safely."
				badge={<StatusBadge tone="success">Zero-Cost Targets Only</StatusBadge>}
			/>

			<ApiErrorBanner
				error={deploymentsQuery.error ?? previewsQuery.error}
				onRetry={() => {
					void deploymentsQuery.refetch();
					void previewsQuery.refetch();
				}}
			/>

			{/* Interactive Project Compatibility Analyzer */}
			<SectionCard
				title="Interactive Project Compatibility Analyzer"
				description="Validates runtime constraints against FREE_ONLY targets and honestly blocks unsupported runtimes (desktop/iOS/native binaries) into source export."
			>
				<div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
					<form onSubmit={handleRunAnalyzer} className="space-y-3 lg:col-span-5">
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Project Type
							</label>
							<select
								value={analyzeType}
								onChange={(e) => setAnalyzeType(e.target.value as ProjectType)}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 font-mono text-xs text-kumo-strong"
							>
								{PROJECT_TYPES.map((pt) => (
									<option key={pt} value={pt}>
										{pt}
									</option>
								))}
							</select>
						</div>

						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Requested Target
							</label>
							<select
								value={requestedTarget}
								onChange={(e) =>
									setRequestedTarget(e.target.value as DeploymentTarget)
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 font-mono text-xs text-kumo-strong"
							>
								{DEPLOYMENT_TARGETS.map((dt) => (
									<option key={dt} value={dt}>
										{dt}
									</option>
								))}
							</select>
						</div>

						<div className="flex flex-wrap gap-4 pt-1 text-xs">
							<label className="flex items-center gap-2">
								<input
									type="checkbox"
									checked={hasDynamicServer}
									onChange={(e) => setHasDynamicServer(e.target.checked)}
								/>
								<span>Long-running Node/Python server</span>
							</label>
							<label className="flex items-center gap-2">
								<input
									type="checkbox"
									checked={hasNativeDeps}
									onChange={(e) => setHasNativeDeps(e.target.checked)}
								/>
								<span>Native OS binaries</span>
							</label>
						</div>

						<div className="flex items-center gap-2 pt-1">
							<HeliosButton
								type="submit"
								variant="primary"
								disabled={analyzeCompatibility.isPending}
								icon={<MagnifyingGlassIcon className="size-3.5" />}
							>
								{analyzeCompatibility.isPending
									? 'Analyzing…'
									: 'Analyze Compatibility'}
							</HeliosButton>
							{report?.compatible && projects.length > 0 ? (
								<HeliosButton
									variant="secondary"
									disabled={createDeployment.isPending}
									onClick={handleRequestDeploy}
									icon={<RocketLaunchIcon className="size-3.5" />}
								>
									Request Deploy
								</HeliosButton>
							) : null}
						</div>
					</form>

					<div className="lg:col-span-7">
						{!report ? (
							<EmptyState
								compact
								icon={<MagnifyingGlassIcon className="size-4" />}
								title="Run compatibility analysis"
								description="Select a project type and target to generate a DeploymentCompatibilityReport with recommended free target, build command, and any blocking reasons."
							/>
						) : (
							<div className="rounded-xl border border-kumo-line bg-kumo-canvas/50 p-4 space-y-3 text-xs">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex items-center gap-2">
										<StatusBadge
											tone={report.compatible ? 'success' : 'danger'}
										>
											{report.compatible ? 'COMPATIBLE' : 'BLOCKED / SOURCE EXPORT'}
										</StatusBadge>
										<StatusBadge
											tone={report.freeOnlyEligible ? 'success' : 'warning'}
										>
											Recommended: {report.recommendedTarget}
										</StatusBadge>
									</div>
									<span className="font-mono text-[10px] text-kumo-subtle">
										{report.projectType}
									</span>
								</div>

								<div className="flex flex-wrap gap-1.5">
									{report.supportedFreeTargets.map((t) => (
										<span
											key={t}
											className="rounded border border-kumo-line bg-kumo-base px-2 py-0.5 font-mono text-[10px]"
										>
											{t}
										</span>
									))}
								</div>

								{report.requiredBuildCommand ? (
									<div className="font-mono text-[11px] text-kumo-subtle">
										Build: <strong className="text-kumo-strong">{report.requiredBuildCommand}</strong>
										{report.outputDirectory ? ` → ${report.outputDirectory}` : ''}
									</div>
								) : null}

								{report.blockingReasons.length > 0 ? (
									<div className="rounded-lg border border-red-500/35 bg-red-500/10 p-2.5 text-red-700 dark:text-red-300 space-y-1">
										<div className="flex items-center gap-1.5 font-semibold">
											<WarningCircleIcon className="size-3.5" weight="fill" />
											Blocking Reasons
										</div>
										<ul className="list-disc pl-4 space-y-0.5">
											{report.blockingReasons.map((r) => (
												<li key={r}>{r}</li>
											))}
										</ul>
									</div>
								) : null}

								{report.warnings.length > 0 ? (
									<div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 text-amber-800 dark:text-amber-200 space-y-0.5">
										{report.warnings.map((w) => (
											<div key={w}>• {w}</div>
										))}
									</div>
								) : null}
							</div>
						)}
					</div>
				</div>
			</SectionCard>

			{/* Deployment History & Approval Gate */}
			<SectionCard
				title="Deployment History & Approval Gate"
				description="Production releases require passing verification evidence and explicit human approval; every live release supports one-click rollback."
			>
				{deployments.length === 0 ? (
					<EmptyState
						compact
						icon={<RocketLaunchIcon className="size-4" />}
						title="No deployments recorded"
						description="Approved zero-cost deployments to Cloudflare Workers Static Assets, Pages, or GitHub Pages appear here with logs and rollback controls."
					/>
				) : (
					<div className="divide-y divide-kumo-line">
						{deployments.map((dep) => (
							<div
								key={dep.id}
								className="flex flex-wrap items-start justify-between gap-4 py-3 first:pt-0 last:pb-0 text-xs"
							>
								<div className="min-w-0 flex-1 space-y-1">
									<div className="flex flex-wrap items-center gap-2">
										<span className="font-mono font-semibold text-kumo-strong">
											{dep.projectId}
										</span>
										<StatusBadge tone="info">{dep.target}</StatusBadge>
										<StatusBadge tone="neutral">{dep.environment}</StatusBadge>
										<StatusBadge
											tone={
												dep.status === 'live'
													? 'success'
													: dep.status === 'failed' ||
														  dep.status === 'blocked' ||
														  dep.status === 'rolled_back'
														? 'danger'
														: 'warning'
											}
										>
											{dep.status}
										</StatusBadge>
									</div>
									{dep.logsSummary ? (
										<p className="text-[11px] text-kumo-subtle">
											{dep.logsSummary}
										</p>
									) : null}
									<div className="flex flex-wrap items-center gap-3 font-mono text-[10px] text-kumo-subtle">
										{dep.branchName ? <span>Branch: {dep.branchName}</span> : null}
										{dep.commitSha ? (
											<span>SHA: {dep.commitSha.slice(0, 8)}</span>
										) : null}
										{dep.deploymentUrl ? (
											<a
												href={dep.deploymentUrl}
												target="_blank"
												rel="noreferrer"
												className="inline-flex items-center gap-1 text-orange-600 hover:underline dark:text-orange-400"
											>
												{dep.deploymentUrl}
												<ArrowSquareOutIcon className="size-3" />
											</a>
										) : null}
									</div>
								</div>

								<div className="flex items-center gap-2 shrink-0">
									{dep.status === 'pending' ? (
										<HeliosButton
											size="xs"
											variant="primary"
											disabled={approveDeployment.isPending}
											onClick={() =>
												approveDeployment.mutate({
													id: dep.id,
													comment: 'Approved in Deployments view',
												})
											}
											icon={<CheckCircleIcon className="size-3.5" />}
										>
											Approve Release
										</HeliosButton>
									) : null}
									{dep.status === 'live' ? (
										<HeliosButton
											size="xs"
											variant="danger"
											disabled={rollbackDeployment.isPending}
											onClick={() =>
												rollbackDeployment.mutate({
													id: dep.id,
													reason: 'Operator initiated rollback',
												})
											}
											icon={<ArrowCounterClockwiseIcon className="size-3.5" />}
										>
											Rollback
										</HeliosButton>
									) : null}
								</div>
							</div>
						))}
					</div>
				)}
			</SectionCard>

			{/* Active Tiered Previews */}
			<SectionCard
				title="Tiered Preview Environments"
				description="Active Tier 1–4 zero-cost preview sessions."
			>
				{previews.length === 0 ? (
					<EmptyState
						compact
						icon={<BrowserIcon className="size-4" />}
						title="No active preview sessions"
						description="Launch a Tier 1 Browser Sandbox or Tier 2–4 preview from the IDE Workspace."
					/>
				) : (
					<div className="grid grid-cols-1 gap-3 md:grid-cols-2">
						{previews.map((p) => (
							<div
								key={p.id}
								className="flex items-center justify-between gap-3 rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 text-xs"
							>
								<div className="min-w-0 space-y-1">
									<div className="flex items-center gap-2">
										<StatusBadge tone="brand">{p.tier}</StatusBadge>
										<StatusBadge
											tone={p.status === 'live' ? 'success' : 'neutral'}
										>
											{p.status}
										</StatusBadge>
									</div>
									<div className="truncate font-mono text-[11px] text-kumo-subtle">
										{p.url ?? `Project ${p.projectId} (local sandbox)`}
									</div>
								</div>
								<HeliosButton
									size="xs"
									variant="ghost"
									disabled={deletePreview.isPending}
									onClick={() => deletePreview.mutate(p.id)}
									icon={<TrashIcon className="size-3.5" />}
								>
									Stop
								</HeliosButton>
							</div>
						))}
					</div>
				)}
			</SectionCard>
		</div>
	);
}
