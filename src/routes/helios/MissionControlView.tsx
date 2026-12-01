import React, { useState } from 'react';
import { useNavigate } from 'react-router';
import {
	CheckCircleIcon,
	FolderOpenIcon,
	ListChecksIcon,
	PaperPlaneTiltIcon,
	PlusIcon,
	RobotIcon,
	ShieldCheckIcon,
	SparkleIcon,
	TrashIcon,
	WarningCircleIcon,
	XCircleIcon,
} from '@phosphor-icons/react';
import type { ProjectType, SdlcStage } from 'shared/helios';
import {
	useCreateHeliosProject,
	useCreateHeliosTask,
	useDeleteHeliosProject,
	useHeliosOverview,
	useHeliosProjects,
	useTaskAction,
} from '@/hooks/use-helios';
import {
	ApiErrorBanner,
	EmptyState,
	HeliosButton,
	HeliosModal,
	PageHeader,
	ProgressBar,
	SectionCard,
	StatTile,
	StatusBadge,
	TaskStateBadge,
} from '@/components/helios/HeliosPrimitives';

const PROJECT_TYPE_OPTIONS: Array<{ value: ProjectType; label: string }> = [
	{ value: 'cloudflare_fullstack', label: 'Cloudflare Fullstack (Worker + Assets + D1)' },
	{ value: 'cloudflare_worker', label: 'Cloudflare Worker API' },
	{ value: 'react_vite', label: 'React + Vite Static App' },
	{ value: 'static', label: 'Static HTML/CSS/JS' },
	{ value: 'node', label: 'Node.js Service' },
	{ value: 'python', label: 'Python Service' },
	{ value: 'nextjs', label: 'Next.js App' },
	{ value: 'rust', label: 'Rust Crate / CLI' },
	{ value: 'dotnet', label: '.NET Service' },
	{ value: 'tauri', label: 'Tauri Desktop App' },
	{ value: 'electron', label: 'Electron Desktop App' },
	{ value: 'swift_ios', label: 'Swift / iOS Spec & CI' },
	{ value: 'existing_github', label: 'Existing GitHub Repository' },
];

export function MissionControlView() {
	const navigate = useNavigate();
	const overviewQuery = useHeliosOverview();
	const projectsQuery = useHeliosProjects();
	const createProject = useCreateHeliosProject();
	const deleteProject = useDeleteHeliosProject();
	const createTask = useCreateHeliosTask();
	const taskAction = useTaskAction();

	const [newProjectOpen, setNewProjectOpen] = useState(false);
	const [requirementOpen, setRequirementOpen] = useState(false);

	// New project form state
	const [projectName, setProjectName] = useState('');
	const [projectDesc, setProjectDesc] = useState('');
	const [projectType, setProjectType] = useState<ProjectType>('cloudflare_fullstack');
	const [repoFullName, setRepoFullName] = useState('');

	// Submit requirement form state
	const [reqProjectId, setReqProjectId] = useState('');
	const [reqTitle, setReqTitle] = useState('');
	const [reqDescription, setReqDescription] = useState('');
	const [reqStage, setReqStage] = useState<SdlcStage>('requirements');

	const overview = overviewQuery.data;
	const projects = projectsQuery.data?.projects ?? overview?.activeProjects ?? [];
	const recentTasks = overview?.recentTasks ?? [];
	const runningSessions = overview?.runningSessions ?? [];
	const pendingApprovals = overview?.pendingApprovals ?? [];

	const handleCreateProject = (e: React.FormEvent) => {
		e.preventDefault();
		if (!projectName.trim()) return;
		createProject.mutate(
			{
				name: projectName.trim(),
				description: projectDesc.trim(),
				projectType,
				repoFullName: repoFullName.trim() || undefined,
			},
			{
				onSuccess: () => {
					setProjectName('');
					setProjectDesc('');
					setRepoFullName('');
					setNewProjectOpen(false);
				},
			},
		);
	};

	const handleSubmitRequirement = (e: React.FormEvent) => {
		e.preventDefault();
		const targetProjectId = reqProjectId || projects[0]?.id;
		if (!targetProjectId || !reqTitle.trim()) return;
		createTask.mutate(
			{
				projectId: targetProjectId,
				input: {
					title: reqTitle.trim(),
					description: reqDescription.trim(),
					sdlcStage: reqStage,
					priority: 80,
				},
			},
			{
				onSuccess: () => {
					setReqTitle('');
					setReqDescription('');
					setRequirementOpen(false);
				},
			},
		);
	};

	return (
		<div className="mx-auto max-w-7xl space-y-5">
			<PageHeader
				title="Mission Control"
				subtitle="Live orchestration status across active engineering projects, durable agent sessions, pending human approvals, and zero-cost guardrails."
				badge={
					<StatusBadge tone="success" icon={<ShieldCheckIcon className="size-3" weight="fill" />}>
						$0.00 Out-of-Pocket Enforced
					</StatusBadge>
				}
				actions={
					<>
						<HeliosButton
							variant="secondary"
							onClick={() => setRequirementOpen(true)}
							icon={<PaperPlaneTiltIcon className="size-3.5" />}
						>
							Submit Requirement
						</HeliosButton>
						<HeliosButton
							variant="primary"
							onClick={() => setNewProjectOpen(true)}
							icon={<PlusIcon className="size-3.5" weight="bold" />}
						>
							New Project
						</HeliosButton>
					</>
				}
			/>

			<ApiErrorBanner
				error={overviewQuery.error ?? projectsQuery.error}
				onRetry={() => {
					void overviewQuery.refetch();
					void projectsQuery.refetch();
				}}
			/>

			{/* Key Operational Stats */}
			<div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
				<StatTile
					label="Projects"
					value={overview?.counts.projects ?? projects.length}
					hint="Tenant-isolated"
					icon={<FolderOpenIcon className="size-4" />}
				/>
				<StatTile
					label="Active Tasks"
					value={overview?.counts.activeTasks ?? 0}
					hint="In durable DAG"
					tone="info"
					icon={<ListChecksIcon className="size-4" />}
				/>
				<StatTile
					label="Running Agents"
					value={overview?.counts.runningAgents ?? runningSessions.length}
					hint="Pi / Think / OpenCode"
					tone="brand"
					icon={<RobotIcon className="size-4" />}
				/>
				<StatTile
					label="Pending Approvals"
					value={overview?.counts.pendingApprovals ?? pendingApprovals.length}
					hint="Human-in-the-loop gates"
					tone={pendingApprovals.length > 0 ? 'warning' : 'neutral'}
					icon={<WarningCircleIcon className="size-4" />}
				/>
				<StatTile
					label="Completed Tasks"
					value={overview?.counts.completedTasks ?? 0}
					hint="With real verification"
					tone="success"
					icon={<CheckCircleIcon className="size-4" />}
				/>
				<StatTile
					label="Est. Out-of-Pocket"
					value={`$${(overview?.usageSummary.estimatedOutOfPocketUsd ?? 0).toFixed(2)}`}
					hint={
						overview
							? `${overview.usageSummary.liveProviderSnapshots} live · ${overview.usageSummary.localEstimateSnapshots} est.`
							: 'FREE_ONLY active'
					}
					tone="success"
					icon={<ShieldCheckIcon className="size-4" />}
				/>
			</div>

			{/* Pending Approvals Queue */}
			<SectionCard
				title="Pending Human Approvals"
				description="High-impact actions (production deployments, protected Git operations, external MCP tools) pause safely until explicitly approved."
				action={
					pendingApprovals.length > 0 ? (
						<StatusBadge tone="warning">
							{pendingApprovals.length} awaiting review
						</StatusBadge>
					) : null
				}
			>
				{pendingApprovals.length === 0 ? (
					<EmptyState
						compact
						icon={<CheckCircleIcon className="size-4" />}
						title="No pending approvals"
						description="Tasks requiring human sign-off (deployments, destructive Git actions, or stage gates) will appear here with inline Approve / Reject controls."
					/>
				) : (
					<div className="divide-y divide-kumo-line">
						{pendingApprovals.map((approval) => (
							<div
								key={approval.id}
								className="flex flex-wrap items-start justify-between gap-4 py-3 first:pt-0 last:pb-0"
							>
								<div className="min-w-0 flex-1 space-y-1">
									<div className="flex flex-wrap items-center gap-2">
										<span className="text-xs font-semibold text-kumo-strong">
											{approval.title}
										</span>
										<StatusBadge
											tone={
												approval.riskLevel === 'critical' ||
												approval.riskLevel === 'high'
													? 'danger'
													: 'warning'
											}
										>
											{approval.riskLevel.toUpperCase()} RISK
										</StatusBadge>
										<StatusBadge tone="neutral">
											{approval.actionType}
										</StatusBadge>
									</div>
									<p className="text-xs text-kumo-subtle">
										{approval.description}
									</p>
									<p className="font-mono text-[11px] text-kumo-subtle">
										Requested by {approval.requestedBy}
										{approval.taskId ? ` · task ${approval.taskId}` : ''}
									</p>
								</div>
								<div className="flex items-center gap-2 shrink-0">
									<HeliosButton
										size="xs"
										variant="primary"
										disabled={taskAction.isPending || !approval.taskId}
										onClick={() => {
											if (!approval.taskId) return;
											taskAction.mutate({
												taskId: approval.taskId,
												action: 'approve',
												comment: 'Approved via Mission Control',
											});
										}}
										icon={<CheckCircleIcon className="size-3.5" />}
									>
										Approve
									</HeliosButton>
									<HeliosButton
										size="xs"
										variant="danger"
										disabled={taskAction.isPending || !approval.taskId}
										onClick={() => {
											if (!approval.taskId) return;
											taskAction.mutate({
												taskId: approval.taskId,
												action: 'reject',
												reason: 'Rejected via Mission Control',
											});
										}}
										icon={<XCircleIcon className="size-3.5" />}
									>
										Reject
									</HeliosButton>
								</div>
							</div>
						))}
					</div>
				)}
			</SectionCard>

			<div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
				{/* Active Projects */}
				<SectionCard
					title="Active Projects"
					description="Zero-cost repositories & software factory workspaces."
					className="lg:col-span-5"
					action={
						<HeliosButton
							size="xs"
							variant="ghost"
							onClick={() => navigate('/helios/workspace')}
						>
							Open IDE
						</HeliosButton>
					}
				>
					{projects.length === 0 ? (
						<EmptyState
							compact
							icon={<FolderOpenIcon className="size-4" />}
							title="No Helios projects yet"
							description="Create your first project to decompose requirements across Helios agents and zero-cost Cloudflare Workers."
							action={
								<HeliosButton
									variant="primary"
									size="xs"
									onClick={() => setNewProjectOpen(true)}
									icon={<PlusIcon className="size-3" />}
								>
									Create Project
								</HeliosButton>
							}
						/>
					) : (
						<div className="space-y-2.5">
							{projects.map((project) => (
								<div
									key={project.id}
									className="rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 transition-colors hover:border-orange-500/35"
								>
									<div className="flex items-start justify-between gap-2">
										<div className="min-w-0">
											<div className="flex items-center gap-2">
												<h3 className="truncate text-xs font-semibold text-kumo-strong">
													{project.name}
												</h3>
												<StatusBadge tone="info">
													{project.projectType}
												</StatusBadge>
											</div>
											<p className="mt-1 line-clamp-2 text-[11px] text-kumo-subtle">
												{project.description || 'No description provided.'}
											</p>
										</div>
										<button
											type="button"
											title="Delete project"
											onClick={() => deleteProject.mutate(project.id)}
											className="rounded p-1 text-kumo-subtle hover:bg-red-500/10 hover:text-red-500"
										>
											<TrashIcon className="size-3.5" />
										</button>
									</div>
									<div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-kumo-line/60 pt-2 text-[11px] text-kumo-subtle">
										<span className="font-mono">
											Stage: {project.currentStage}
										</span>
										<div className="flex items-center gap-2">
											<button
												type="button"
												onClick={() => navigate('/helios/task-graph')}
												className="text-orange-600 hover:underline dark:text-orange-400"
											>
												Task Graph
											</button>
											<button
												type="button"
												onClick={() => navigate('/helios/workspace')}
												className="text-kumo-strong hover:underline"
											>
												Workspace
											</button>
										</div>
									</div>
								</div>
							))}
						</div>
					)}
				</SectionCard>

				{/* Engineering Tasks & Running Agents */}
				<div className="space-y-5 lg:col-span-7">
					<SectionCard
						title="Engineering Tasks"
						description="Deterministic 11-state execution pipeline with verification gates."
						action={
							<HeliosButton
								size="xs"
								variant="ghost"
								onClick={() => navigate('/helios/task-graph')}
							>
								View DAG Graph
							</HeliosButton>
						}
					>
						{recentTasks.length === 0 ? (
							<EmptyState
								compact
								icon={<ListChecksIcon className="size-4" />}
								title="No engineering tasks recorded"
								description="Submit a requirement to launch the deterministic 19-stage SDLC pipeline."
							/>
						) : (
							<div className="overflow-x-auto">
								<table className="w-full text-left text-xs">
									<thead>
										<tr className="border-b border-kumo-line text-[10px] uppercase tracking-wider text-kumo-subtle">
											<th className="pb-2 pr-3 font-medium">Task</th>
											<th className="pb-2 pr-3 font-medium">Stage / Role</th>
											<th className="pb-2 pr-3 font-medium">State</th>
											<th className="pb-2 text-right font-medium">Actions</th>
										</tr>
									</thead>
									<tbody className="divide-y divide-kumo-line/70">
										{recentTasks.map((task) => (
											<tr key={task.id} className="align-top">
												<td className="py-2.5 pr-3">
													<div className="font-medium text-kumo-strong">
														{task.title}
													</div>
													{task.waitingReason ? (
														<div className="mt-0.5 text-[11px] text-amber-600 dark:text-amber-400">
															{task.waitingReason}
														</div>
													) : null}
												</td>
												<td className="py-2.5 pr-3 font-mono text-[11px] text-kumo-subtle">
													<div>{task.sdlcStage}</div>
													<div>{task.assignedRoleId ?? 'unassigned'}</div>
												</td>
												<td className="py-2.5 pr-3">
													<TaskStateBadge state={task.state} />
												</td>
												<td className="py-2.5 text-right">
													<div className="inline-flex items-center gap-1">
														{task.state === 'WAITING_FOR_APPROVAL' ? (
															<>
																<HeliosButton
																	size="xs"
																	variant="primary"
																	onClick={() =>
																		taskAction.mutate({
																			taskId: task.id,
																			action: 'approve',
																		})
																	}
																>
																	Approve
																</HeliosButton>
																<HeliosButton
																	size="xs"
																	variant="danger"
																	onClick={() =>
																		taskAction.mutate({
																			taskId: task.id,
																			action: 'reject',
																		})
																	}
																>
																	Reject
																</HeliosButton>
															</>
														) : null}
														{task.state === 'WAITING_FOR_QUOTA' ||
														task.state === 'WAITING_FOR_COMPUTE' ? (
															<HeliosButton
																size="xs"
																variant="secondary"
																onClick={() =>
																	taskAction.mutate({
																		taskId: task.id,
																		action: 'resume',
																	})
																}
															>
																Resume
															</HeliosButton>
														) : null}
														{task.state === 'RUNNING' ||
														task.state === 'QUEUED' ? (
															<HeliosButton
																size="xs"
																variant="ghost"
																onClick={() =>
																	taskAction.mutate({
																		taskId: task.id,
																		action: 'cancel',
																	})
																}
															>
																Cancel
															</HeliosButton>
														) : null}
													</div>
												</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>
						)}
					</SectionCard>

					<SectionCard
						title="Running Agent Sessions"
						description="Active Pi Durable, Cloudflare Think, and OpenCode Sandbox workers."
					>
						{runningSessions.length === 0 ? (
							<EmptyState
								compact
								icon={<SparkleIcon className="size-4" />}
								title="No active agent sessions"
								description="Agents spin up on demand when tasks enter RUNNING and checkpoint safely to Durable Object SQLite."
							/>
						) : (
							<div className="space-y-3">
								{runningSessions.map((session) => {
									const tokenPct = Math.round(
										(session.tokensUsed / Math.max(1, session.tokenBudget)) * 100,
									);
									return (
										<div
											key={session.id}
											className="rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 space-y-2"
										>
											<div className="flex flex-wrap items-center justify-between gap-2">
												<div className="flex items-center gap-2">
													<RobotIcon className="size-4 text-orange-500" weight="duotone" />
													<span className="text-xs font-semibold text-kumo-strong">
														{session.roleId}
													</span>
													<StatusBadge tone="brand">{session.harness}</StatusBadge>
												</div>
												<span className="font-mono text-[11px] text-kumo-subtle">
													Step {session.currentStep}/{session.maxSteps} ·{' '}
													{session.activeProviderId ?? 'routing'}{' '}
													{session.activeModelId ? `(${session.activeModelId})` : ''}
												</span>
											</div>
											<div className="space-y-1">
												<div className="flex justify-between text-[11px] text-kumo-subtle tabular-nums">
													<span>Token Budget</span>
													<span>
														{session.tokensUsed.toLocaleString()} /{' '}
														{session.tokenBudget.toLocaleString()} ({tokenPct}%)
													</span>
												</div>
												<ProgressBar
													percent={tokenPct}
													tone={tokenPct > 85 ? 'warning' : 'info'}
												/>
											</div>
										</div>
									);
								})}
							</div>
						)}
					</SectionCard>
				</div>
			</div>

			{/* New Project Modal */}
			<HeliosModal
				open={newProjectOpen}
				onClose={() => setNewProjectOpen(false)}
				title="Create Helios Engineering Project"
				description="Provision a tenant-isolated project workspace under strict FREE_ONLY ($0) guardrails."
			>
				<form onSubmit={handleCreateProject} className="space-y-4">
					<div className="space-y-1.5">
						<label className="block text-xs font-medium text-kumo-strong">
							Project Name
						</label>
						<input
							type="text"
							required
							value={projectName}
							onChange={(e) => setProjectName(e.target.value)}
							placeholder="e.g., Edge Telemetry API"
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 text-xs text-kumo-strong"
						/>
					</div>
					<div className="space-y-1.5">
						<label className="block text-xs font-medium text-kumo-strong">
							Project Type
						</label>
						<select
							value={projectType}
							onChange={(e) => setProjectType(e.target.value as ProjectType)}
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 text-xs text-kumo-strong"
						>
							{PROJECT_TYPE_OPTIONS.map((opt) => (
								<option key={opt.value} value={opt.value}>
									{opt.label}
								</option>
							))}
						</select>
					</div>
					<div className="space-y-1.5">
						<label className="block text-xs font-medium text-kumo-strong">
							Description & Architecture Goals
						</label>
						<textarea
							rows={3}
							value={projectDesc}
							onChange={(e) => setProjectDesc(e.target.value)}
							placeholder="Describe what Helios agents should architect, build, and verify..."
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 text-xs text-kumo-strong"
						/>
					</div>
					<div className="space-y-1.5">
						<label className="block text-xs font-medium text-kumo-strong">
							GitHub Repository (Optional)
						</label>
						<input
							type="text"
							value={repoFullName}
							onChange={(e) => setRepoFullName(e.target.value)}
							placeholder="owner/repository"
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 font-mono text-xs text-kumo-strong"
						/>
					</div>
					<div className="flex justify-end gap-2 pt-2">
						<HeliosButton
							variant="secondary"
							onClick={() => setNewProjectOpen(false)}
						>
							Cancel
						</HeliosButton>
						<HeliosButton
							type="submit"
							variant="primary"
							disabled={createProject.isPending || !projectName.trim()}
						>
							{createProject.isPending ? 'Creating…' : 'Create Project'}
						</HeliosButton>
					</div>
				</form>
			</HeliosModal>

			{/* Submit Requirement Modal */}
			<HeliosModal
				open={requirementOpen}
				onClose={() => setRequirementOpen(false)}
				title="Submit Engineering Requirement"
				description="Queue a requirement into the deterministic 19-stage SDLC pipeline."
			>
				<form onSubmit={handleSubmitRequirement} className="space-y-4">
					<div className="space-y-1.5">
						<label className="block text-xs font-medium text-kumo-strong">
							Target Project
						</label>
						<select
							value={reqProjectId || projects[0]?.id || ''}
							onChange={(e) => setReqProjectId(e.target.value)}
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 text-xs text-kumo-strong"
						>
							{projects.length === 0 ? (
								<option value="">Create a project first</option>
							) : (
								projects.map((p) => (
									<option key={p.id} value={p.id}>
										{p.name} ({p.projectType})
									</option>
								))
							)}
						</select>
					</div>
					<div className="space-y-1.5">
						<label className="block text-xs font-medium text-kumo-strong">
							Requirement Title
						</label>
						<input
							type="text"
							required
							value={reqTitle}
							onChange={(e) => setReqTitle(e.target.value)}
							placeholder="e.g., Implement webhook signature verifier and unit tests"
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 text-xs text-kumo-strong"
						/>
					</div>
					<div className="space-y-1.5">
						<label className="block text-xs font-medium text-kumo-strong">
							Starting SDLC Stage
						</label>
						<select
							value={reqStage}
							onChange={(e) => setReqStage(e.target.value as SdlcStage)}
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 font-mono text-xs text-kumo-strong"
						>
							<option value="requirements">requirements</option>
							<option value="architecture">architecture</option>
							<option value="implementation">implementation</option>
							<option value="automated_testing">automated_testing</option>
							<option value="security_audit">security_audit</option>
						</select>
					</div>
					<div className="space-y-1.5">
						<label className="block text-xs font-medium text-kumo-strong">
							Detailed Acceptance Criteria
						</label>
						<textarea
							rows={4}
							value={reqDescription}
							onChange={(e) => setReqDescription(e.target.value)}
							placeholder="Specify endpoints, schemas, edge cases, and verification requirements..."
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 text-xs text-kumo-strong"
						/>
					</div>
					<div className="flex justify-end gap-2 pt-2">
						<HeliosButton
							variant="secondary"
							onClick={() => setRequirementOpen(false)}
						>
							Cancel
						</HeliosButton>
						<HeliosButton
							type="submit"
							variant="primary"
							disabled={
								createTask.isPending ||
								projects.length === 0 ||
								!reqTitle.trim()
							}
						>
							{createTask.isPending ? 'Submitting…' : 'Queue Task'}
						</HeliosButton>
					</div>
				</form>
			</HeliosModal>
		</div>
	);
}
