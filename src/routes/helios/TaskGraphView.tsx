import { useMemo, useState } from 'react';
import {
	Background,
	Controls,
	Handle,
	MarkerType,
	MiniMap,
	Position,
	ReactFlow,
	type Edge,
	type Node,
	type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
	CheckCircleIcon,
	GraphIcon,
	PlayIcon,
	ProhibitIcon,
	RobotIcon,
	WarningCircleIcon,
	XCircleIcon,
} from '@phosphor-icons/react';
import type { TaskNode, TaskState } from 'shared/helios';
import {
	useHeliosProjects,
	useHeliosTasks,
	useTaskAction,
} from '@/hooks/use-helios';
import {
	ApiErrorBanner,
	EmptyState,
	HeliosButton,
	StatusBadge,
	TaskStateBadge,
} from '@/components/helios/HeliosPrimitives';

type HeliosTaskFlowData = {
	task: TaskNode;
	isBlocked: boolean;
	selected: boolean;
};

type HeliosFlowNode = Node<HeliosTaskFlowData, 'heliosTask'>;

const STATE_BORDER_CLASS: Record<TaskState, string> = {
	DRAFT: 'border-kumo-line',
	READY: 'border-sky-500/50',
	QUEUED: 'border-sky-500/60',
	RUNNING: 'border-sky-500 ring-2 ring-sky-500/20',
	WAITING_FOR_QUOTA: 'border-amber-500 ring-2 ring-amber-500/20',
	WAITING_FOR_COMPUTE: 'border-amber-500 ring-2 ring-amber-500/20',
	WAITING_FOR_APPROVAL: 'border-orange-500 ring-2 ring-orange-500/25',
	VERIFYING: 'border-violet-500 ring-2 ring-violet-500/20',
	COMPLETED: 'border-emerald-500/70',
	FAILED: 'border-red-500 ring-2 ring-red-500/20',
	CANCELLED: 'border-kumo-line opacity-70',
};

function HeliosTaskNodeCard({ data }: NodeProps<HeliosFlowNode>) {
	const { task, isBlocked, selected } = data;
	return (
		<div
			className={`w-64 rounded-xl border bg-kumo-base p-3 shadow-sm transition-all ${
				STATE_BORDER_CLASS[task.state]
			} ${selected ? 'shadow-md outline-2 outline-orange-500/70' : ''}`}
		>
			<Handle
				type="target"
				position={Position.Left}
				className="!size-2.5 !border-2 !border-kumo-base !bg-orange-500"
			/>
			<div className="flex items-start justify-between gap-2">
				<TaskStateBadge state={task.state} />
				{isBlocked ? (
					<span
						title="Waiting on upstream dependency or external gate"
						className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
					>
						<WarningCircleIcon className="size-3" weight="fill" />
						Blocked
					</span>
				) : null}
			</div>
			<div className="mt-2 line-clamp-2 text-xs font-semibold text-kumo-strong">
				{task.title}
			</div>
			<div className="mt-2 flex items-center justify-between gap-2 border-t border-kumo-line/70 pt-2 text-[10px] text-kumo-subtle">
				<span className="inline-flex items-center gap-1 truncate font-mono">
					<RobotIcon className="size-3 shrink-0 text-orange-500" />
					{task.assignedRoleId ?? 'unassigned'}
				</span>
				<span className="font-mono">{task.sdlcStage}</span>
			</div>
			<Handle
				type="source"
				position={Position.Right}
				className="!size-2.5 !border-2 !border-kumo-base !bg-orange-500"
			/>
		</div>
	);
}

const NODE_TYPES = {
	heliosTask: HeliosTaskNodeCard,
};

export function TaskGraphView() {
	const projectsQuery = useHeliosProjects();
	const projects = projectsQuery.data?.projects ?? [];
	const [projectFilter, setProjectFilter] = useState<string>('');
	const tasksQuery = useHeliosTasks(projectFilter || undefined);
	const taskAction = useTaskAction();

	const tasks = useMemo(
		() => tasksQuery.data?.tasks ?? [],
		[tasksQuery.data?.tasks],
	);
	const dependencies = useMemo(
		() => tasksQuery.data?.dependencies ?? [],
		[tasksQuery.data?.dependencies],
	);

	const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
	const selectedTask =
		tasks.find((t) => t.id === selectedTaskId) ?? tasks[0] ?? null;

	const blockedTaskIds = useMemo(() => {
		const byId = new Map(tasks.map((t) => [t.id, t]));
		const blocked = new Set<string>();
		for (const task of tasks) {
			if (
				task.state === 'WAITING_FOR_QUOTA' ||
				task.state === 'WAITING_FOR_COMPUTE' ||
				task.state === 'WAITING_FOR_APPROVAL'
			) {
				blocked.add(task.id);
			}
		}
		for (const dep of dependencies) {
			const upstream = byId.get(dep.dependsOnTaskId);
			if (upstream && upstream.state !== 'COMPLETED') {
				blocked.add(dep.taskId);
			}
		}
		return blocked;
	}, [tasks, dependencies]);

	const flowNodes: HeliosFlowNode[] = useMemo(() => {
		return tasks.map((task, idx) => ({
			id: task.id,
			type: 'heliosTask',
			position: task.position ?? {
				x: (idx % 4) * 300 + 40,
				y: Math.floor(idx / 4) * 160 + 40,
			},
			data: {
				task,
				isBlocked: blockedTaskIds.has(task.id),
				selected: selectedTask?.id === task.id,
			},
		}));
	}, [tasks, blockedTaskIds, selectedTask?.id]);

	const flowEdges: Edge[] = useMemo(() => {
		return dependencies.map((dep) => ({
			id: dep.id,
			source: dep.dependsOnTaskId,
			target: dep.taskId,
			label: dep.dependencyType === 'approval_gate' ? 'approval gate' : undefined,
			animated: dep.dependencyType === 'artifact_handoff',
			markerEnd: {
				type: MarkerType.ArrowClosed,
				width: 16,
				height: 16,
			},
			style: {
				stroke:
					dep.dependencyType === 'approval_gate'
						? '#f59e0b'
						: 'var(--build-chat-colors-brand-primary, #d1450f)',
				strokeWidth: 1.75,
			},
		}));
	}, [dependencies]);

	const upstreamDeps = useMemo(() => {
		if (!selectedTask) return [];
		return dependencies.filter((d) => d.taskId === selectedTask.id);
	}, [dependencies, selectedTask]);

	return (
		<div className="flex h-full min-h-0 flex-col bg-kumo-canvas">
			{/* Top Graph Toolbar */}
			<div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-line bg-kumo-base px-4 py-2.5">
				<div className="flex flex-wrap items-center gap-2.5">
					<span className="text-xs font-semibold text-kumo-strong">
						Deterministic Task DAG
					</span>
					<select
						aria-label="Filter DAG by project"
						value={projectFilter}
						onChange={(e) => setProjectFilter(e.target.value)}
						className="h-7 rounded-md border border-kumo-line bg-kumo-canvas px-2 text-xs text-kumo-strong"
					>
						<option value="">All Projects ({tasks.length} nodes)</option>
						{projects.map((p) => (
							<option key={p.id} value={p.id}>
								{p.name}
							</option>
						))}
					</select>
				</div>
				<div className="flex flex-wrap items-center gap-1.5 text-[10px]">
					<StatusBadge tone="info">RUNNING</StatusBadge>
					<StatusBadge tone="warning">WAITING QUOTA / COMPUTE / APPROVAL</StatusBadge>
					<StatusBadge tone="brand">VERIFYING</StatusBadge>
					<StatusBadge tone="success">COMPLETED</StatusBadge>
					<StatusBadge tone="danger">FAILED</StatusBadge>
				</div>
			</div>

			{tasksQuery.error ? (
				<div className="p-3">
					<ApiErrorBanner
						error={tasksQuery.error}
						onRetry={() => void tasksQuery.refetch()}
					/>
				</div>
			) : null}

			{/* Canvas + Side Inspector */}
			<div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-12">
				<div className="relative min-h-[380px] lg:col-span-8 xl:col-span-9">
					{flowNodes.length === 0 ? (
						<div className="flex h-full items-center justify-center p-6">
							<EmptyState
								icon={<GraphIcon className="size-5" />}
								title="No tasks in DAG graph"
								description="Create a project and submit a requirement in Mission Control to visualize the live React Flow task dependency graph."
							/>
						</div>
					) : (
						<ReactFlow
							nodes={flowNodes}
							edges={flowEdges}
							nodeTypes={NODE_TYPES}
							fitView
							onNodeClick={(_event, node) => setSelectedTaskId(node.id)}
							proOptions={{ hideAttribution: true }}
						>
							<Background gap={18} size={1} />
							<Controls />
							<MiniMap
								pannable
								zoomable
								nodeStrokeWidth={2}
								className="!bg-kumo-base !border !border-kumo-line !rounded-lg"
							/>
						</ReactFlow>
					)}
				</div>

				{/* Side Inspector Panel */}
				<aside className="flex min-h-0 flex-col border-t border-kumo-line bg-kumo-base lg:col-span-4 lg:border-l lg:border-t-0 xl:col-span-3">
					<div className="border-b border-kumo-line px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-kumo-strong">
						Task Node Inspector
					</div>
					<div className="flex-1 overflow-y-auto p-4">
						{!selectedTask ? (
							<EmptyState
								compact
								title="Select a task node"
								description="Click any node in the DAG to inspect dependencies, assigned agent, waiting reason, and execute actions."
							/>
						) : (
							<div className="space-y-4">
								<div className="space-y-1.5">
									<div className="flex flex-wrap items-center gap-2">
										<TaskStateBadge state={selectedTask.state} />
										<StatusBadge tone="neutral">
											Priority {selectedTask.priority}
										</StatusBadge>
									</div>
									<h3 className="text-sm font-semibold text-kumo-strong">
										{selectedTask.title}
									</h3>
									<p className="text-xs leading-5 text-kumo-subtle">
										{selectedTask.description || 'No description provided.'}
									</p>
								</div>

								<dl className="grid grid-cols-2 gap-2 rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 text-[11px]">
									<div>
										<dt className="text-kumo-subtle">SDLC Stage</dt>
										<dd className="font-mono font-medium text-kumo-strong">
											{selectedTask.sdlcStage}
										</dd>
									</div>
									<div>
										<dt className="text-kumo-subtle">Assigned Role</dt>
										<dd className="font-mono font-medium text-kumo-strong">
											{selectedTask.assignedRoleId ?? 'unassigned'}
										</dd>
									</div>
									<div>
										<dt className="text-kumo-subtle">Harness</dt>
										<dd className="font-mono font-medium text-kumo-strong">
											{selectedTask.harness ?? 'auto'}
										</dd>
									</div>
									<div>
										<dt className="text-kumo-subtle">Retries</dt>
										<dd className="font-mono font-medium text-kumo-strong">
											{selectedTask.retryCount} / {selectedTask.maxRetries}
										</dd>
									</div>
									<div className="col-span-2">
										<dt className="text-kumo-subtle">Tokens Used</dt>
										<dd className="font-mono font-medium text-kumo-strong">
											{selectedTask.tokensUsed.toLocaleString()}
											{selectedTask.tokenBudget
												? ` / ${selectedTask.tokenBudget.toLocaleString()}`
												: ''}
										</dd>
									</div>
								</dl>

								{selectedTask.waitingReason ? (
									<div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200">
										<div className="font-semibold">Blocking / Wait Reason</div>
										<p className="mt-1">{selectedTask.waitingReason}</p>
										{selectedTask.resumeAfter ? (
											<p className="mt-1 font-mono text-[10px]">
												Earliest resume: {selectedTask.resumeAfter}
											</p>
										) : null}
									</div>
								) : null}

								{selectedTask.errorMessage ? (
									<div className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300">
										<div className="font-semibold">Last Error</div>
										<p className="mt-1 font-mono text-[11px]">
											{selectedTask.errorMessage}
										</p>
									</div>
								) : null}

								<div className="space-y-1.5">
									<div className="text-[11px] font-semibold uppercase tracking-wider text-kumo-subtle">
										Upstream Dependencies ({upstreamDeps.length})
									</div>
									{upstreamDeps.length === 0 ? (
										<p className="text-xs text-kumo-subtle">
											Root DAG node (no upstream blockers).
										</p>
									) : (
										<ul className="space-y-1">
											{upstreamDeps.map((dep) => {
												const parent = tasks.find(
													(t) => t.id === dep.dependsOnTaskId,
												);
												return (
													<li
														key={dep.id}
														className="flex items-center justify-between gap-2 rounded-md border border-kumo-line px-2.5 py-1.5 text-[11px]"
													>
														<span className="truncate font-medium text-kumo-strong">
															{parent?.title ?? dep.dependsOnTaskId}
														</span>
														<span className="font-mono text-[10px] text-kumo-subtle">
															{parent?.state ?? dep.dependencyType}
														</span>
													</li>
												);
											})}
										</ul>
									)}
								</div>

								{/* Actions */}
								<div className="flex flex-wrap gap-2 border-t border-kumo-line pt-3">
									<HeliosButton
										size="xs"
										variant="primary"
										disabled={taskAction.isPending}
										onClick={() =>
											taskAction.mutate({
												taskId: selectedTask.id,
												action: 'approve',
											})
										}
										icon={<CheckCircleIcon className="size-3.5" />}
									>
										Approve
									</HeliosButton>
									<HeliosButton
										size="xs"
										variant="secondary"
										disabled={taskAction.isPending}
										onClick={() =>
											taskAction.mutate({
												taskId: selectedTask.id,
												action: 'resume',
											})
										}
										icon={<PlayIcon className="size-3.5" />}
									>
										Resume
									</HeliosButton>
									<HeliosButton
										size="xs"
										variant="danger"
										disabled={taskAction.isPending}
										onClick={() =>
											taskAction.mutate({
												taskId: selectedTask.id,
												action: 'reject',
											})
										}
										icon={<XCircleIcon className="size-3.5" />}
									>
										Reject
									</HeliosButton>
									<HeliosButton
										size="xs"
										variant="ghost"
										disabled={taskAction.isPending}
										onClick={() =>
											taskAction.mutate({
												taskId: selectedTask.id,
												action: 'cancel',
											})
										}
										icon={<ProhibitIcon className="size-3.5" />}
									>
										Cancel
									</HeliosButton>
								</div>
							</div>
						)}
					</div>
				</aside>
			</div>
		</div>
	);
}
