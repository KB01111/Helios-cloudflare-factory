import type {
	TaskDependency,
	TaskGraphStatus,
	TaskNode,
	TaskState,
} from '../../../shared/helios/orchestration';

/**
 * Helios Deterministic Task DAG Scheduler
 *
 * Validates strictly acyclic task graphs (rejecting cycles, self-loops, and
 * dangling references), computes deterministic parallel topological waves,
 * selects runnable READY tasks respecting priority and concurrency caps, and
 * propagates failures or cancellations deterministically across downstream tasks.
 */

export interface DagValidationResult {
	valid: boolean;
	cycles: string[][];
	selfLoops: string[];
	missingReferences: Array<{ dependencyId: string; missingTaskId: string; field: 'taskId' | 'dependsOnTaskId' }>;
	duplicateNodeIds: string[];
	errors: string[];
}

export interface TaskWave {
	waveIndex: number;
	taskIds: string[];
	tasks: TaskNode[];
}

export interface RunnableTaskSelectionOptions {
	maxConcurrent?: number;
	activeRunningCount?: number;
	includeDraftWithSatisfiedDeps?: boolean;
}

export interface PropagationItem {
	taskId: string;
	previousState: TaskState;
	targetState: 'CANCELLED';
	reason: string;
	causedByTaskId: string;
}

export interface PropagationPlan {
	sourceTaskId: string;
	propagationType: 'failure' | 'cancellation';
	affectedTaskIds: string[];
	items: PropagationItem[];
}

export class DagCycleError extends Error {
	readonly cyclePath: string[];

	constructor(cyclePath: string[]) {
		super(`Task DAG contains a cycle: ${cyclePath.join(' -> ')}`);
		this.name = 'DagCycleError';
		this.cyclePath = cyclePath;
	}
}

export class DagValidationError extends Error {
	readonly validation: DagValidationResult;

	constructor(validation: DagValidationResult) {
		super(`Invalid Task DAG: ${validation.errors.join('; ')}`);
		this.name = 'DagValidationError';
		this.validation = validation;
	}
}

const TERMINAL_STATES = new Set<TaskState>(['COMPLETED', 'FAILED', 'CANCELLED']);
const ACTIVE_STATES = new Set<TaskState>(['QUEUED', 'RUNNING', 'VERIFYING']);
const WAITING_STATES = new Set<TaskState>([
	'WAITING_FOR_QUOTA',
	'WAITING_FOR_COMPUTE',
	'WAITING_FOR_APPROVAL',
]);

export function isBlockingDependency(dep: TaskDependency): boolean {
	return dep.dependencyType !== 'soft_context';
}

function compareTaskPriorityDeterministic(a: TaskNode, b: TaskNode): number {
	if (b.priority !== a.priority) {
		return b.priority - a.priority;
	}
	if (a.createdAt !== b.createdAt) {
		return a.createdAt < b.createdAt ? -1 : 1;
	}
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export class TaskDagScheduler {
	/**
	 * Validates graph integrity and detects any directed cycle via 3-color DFS.
	 * Edge direction for execution order: `dependsOnTaskId -> taskId`.
	 */
	validateGraph(
		nodes: readonly TaskNode[],
		dependencies: readonly TaskDependency[],
	): DagValidationResult {
		const nodeMap = new Map<string, TaskNode>();
		const duplicateNodeIds: string[] = [];
		const errors: string[] = [];

		for (const node of nodes) {
			if (nodeMap.has(node.id)) {
				duplicateNodeIds.push(node.id);
				errors.push(`Duplicate task node id "${node.id}".`);
			} else {
				nodeMap.set(node.id, node);
			}
		}

		const selfLoops: string[] = [];
		const missingReferences: DagValidationResult['missingReferences'] = [];
		const adjacency = new Map<string, string[]>();
		for (const id of nodeMap.keys()) {
			adjacency.set(id, []);
		}

		for (const dep of dependencies) {
			if (!nodeMap.has(dep.taskId)) {
				missingReferences.push({
					dependencyId: dep.id,
					missingTaskId: dep.taskId,
					field: 'taskId',
				});
				errors.push(`Dependency "${dep.id}" references missing taskId "${dep.taskId}".`);
				continue;
			}
			if (!nodeMap.has(dep.dependsOnTaskId)) {
				missingReferences.push({
					dependencyId: dep.id,
					missingTaskId: dep.dependsOnTaskId,
					field: 'dependsOnTaskId',
				});
				errors.push(`Dependency "${dep.id}" references missing dependsOnTaskId "${dep.dependsOnTaskId}".`);
				continue;
			}
			if (dep.taskId === dep.dependsOnTaskId) {
				selfLoops.push(dep.taskId);
				errors.push(`Task "${dep.taskId}" cannot depend on itself.`);
				continue;
			}
			const list = adjacency.get(dep.dependsOnTaskId);
			if (list && !list.includes(dep.taskId)) {
				list.push(dep.taskId);
			}
		}

		// Sort adjacency lists for deterministic cycle reporting
		for (const list of adjacency.values()) {
			list.sort();
		}

		// 3-color DFS: 0 = unvisited, 1 = visiting (on stack), 2 = visited
		const color = new Map<string, 0 | 1 | 2>();
		const sortedIds = [...nodeMap.keys()].sort();
		for (const id of sortedIds) {
			color.set(id, 0);
		}

		const cycles: string[][] = [];
		const stack: string[] = [];

		const dfs = (u: string): void => {
			color.set(u, 1);
			stack.push(u);

			const neighbors = adjacency.get(u) ?? [];
			for (const v of neighbors) {
				const vColor = color.get(v) ?? 0;
				if (vColor === 1) {
					const cycleStartIdx = stack.indexOf(v);
					const cycle = [...stack.slice(cycleStartIdx), v];
					cycles.push(cycle);
					errors.push(`Cycle detected: ${cycle.join(' -> ')}.`);
				} else if (vColor === 0) {
					dfs(v);
				}
			}

			stack.pop();
			color.set(u, 2);
		};

		for (const id of sortedIds) {
			if (color.get(id) === 0) {
				dfs(id);
			}
		}

		return {
			valid:
				duplicateNodeIds.length === 0 &&
				selfLoops.length === 0 &&
				missingReferences.length === 0 &&
				cycles.length === 0,
			cycles,
			selfLoops,
			missingReferences,
			duplicateNodeIds,
			errors,
		};
	}

	assertAcyclic(nodes: readonly TaskNode[], dependencies: readonly TaskDependency[]): void {
		const validation = this.validateGraph(nodes, dependencies);
		if (!validation.valid) {
			if (validation.cycles.length > 0) {
				throw new DagCycleError(validation.cycles[0]);
			}
			if (validation.selfLoops.length > 0) {
				const loopId = validation.selfLoops[0];
				throw new DagCycleError([loopId, loopId]);
			}
			throw new DagValidationError(validation);
		}
	}

	/**
	 * Computes deterministic parallel topological waves using Kahn's algorithm.
	 * Tasks in the same wave have zero dependencies on one another and can run in parallel.
	 */
	computeTopologicalWaves(
		nodes: readonly TaskNode[],
		dependencies: readonly TaskDependency[],
	): TaskWave[] {
		this.assertAcyclic(nodes, dependencies);

		const nodeMap = new Map<string, TaskNode>();
		const inDegree = new Map<string, number>();
		const dependents = new Map<string, Set<string>>();

		for (const node of nodes) {
			nodeMap.set(node.id, node);
			inDegree.set(node.id, 0);
			dependents.set(node.id, new Set<string>());
		}

		for (const dep of dependencies) {
			const children = dependents.get(dep.dependsOnTaskId);
			if (children && !children.has(dep.taskId)) {
				children.add(dep.taskId);
				inDegree.set(dep.taskId, (inDegree.get(dep.taskId) ?? 0) + 1);
			}
		}

		const waves: TaskWave[] = [];
		let remaining = nodes.length;
		let currentFrontier = nodes
			.filter((n) => (inDegree.get(n.id) ?? 0) === 0)
			.sort(compareTaskPriorityDeterministic);

		let waveIndex = 0;
		while (currentFrontier.length > 0) {
			waves.push({
				waveIndex,
				taskIds: currentFrontier.map((t) => t.id),
				tasks: [...currentFrontier],
			});
			remaining -= currentFrontier.length;

			const nextFrontier: TaskNode[] = [];
			for (const task of currentFrontier) {
				const children = dependents.get(task.id);
				if (!children) continue;
				for (const childId of children) {
					const nextDeg = (inDegree.get(childId) ?? 0) - 1;
					inDegree.set(childId, nextDeg);
					if (nextDeg === 0) {
						const childNode = nodeMap.get(childId);
						if (childNode) nextFrontier.push(childNode);
					}
				}
			}

			nextFrontier.sort(compareTaskPriorityDeterministic);
			currentFrontier = nextFrontier;
			waveIndex += 1;
		}

		if (remaining > 0) {
			throw new DagCycleError(['unknown-cycle']);
		}

		return waves;
	}

	/**
	 * Checks whether all blocking dependencies of `taskId` are `COMPLETED`.
	 */
	areBlockingDependenciesSatisfied(
		taskId: string,
		nodes: readonly TaskNode[],
		dependencies: readonly TaskDependency[],
	): boolean {
		const nodeMap = new Map<string, TaskNode>(nodes.map((n) => [n.id, n]));
		for (const dep of dependencies) {
			if (dep.taskId !== taskId) continue;
			if (!isBlockingDependency(dep)) continue;
			const upstream = nodeMap.get(dep.dependsOnTaskId);
			if (!upstream || upstream.state !== 'COMPLETED') {
				return false;
			}
		}
		return true;
	}

	/**
	 * Returns `DRAFT` tasks whose blocking upstream dependencies have all `COMPLETED`,
	 * ordered deterministically by priority DESC, createdAt ASC, id ASC.
	 */
	getNewlyReadyTasks(
		nodes: readonly TaskNode[],
		dependencies: readonly TaskDependency[],
	): TaskNode[] {
		return nodes
			.filter(
				(node) =>
					node.state === 'DRAFT' &&
					this.areBlockingDependenciesSatisfied(node.id, nodes, dependencies),
			)
			.sort(compareTaskPriorityDeterministic);
	}

	/**
	 * Selects runnable `READY` tasks respecting dependencies, deterministic priority
	 * ordering, and optional concurrency limits.
	 */
	getRunnableTasks(
		nodes: readonly TaskNode[],
		dependencies: readonly TaskDependency[],
		options: RunnableTaskSelectionOptions = {},
	): TaskNode[] {
		const eligibleStates = new Set<TaskState>(
			options.includeDraftWithSatisfiedDeps ? ['READY', 'DRAFT'] : ['READY'],
		);

		const candidates = nodes
			.filter(
				(node) =>
					eligibleStates.has(node.state) &&
					this.areBlockingDependenciesSatisfied(node.id, nodes, dependencies),
			)
			.sort(compareTaskPriorityDeterministic);

		if (options.maxConcurrent !== undefined) {
			const activeCount =
				options.activeRunningCount ??
				nodes.filter((n) => ACTIVE_STATES.has(n.state)).length;
			const availableSlots = Math.max(0, options.maxConcurrent - activeCount);
			return candidates.slice(0, availableSlots);
		}

		return candidates;
	}

	/**
	 * Deterministically computes all non-terminal downstream tasks that must be
	 * cancelled when `failedTaskId` enters terminal `FAILED`.
	 */
	propagateFailure(
		nodes: readonly TaskNode[],
		dependencies: readonly TaskDependency[],
		failedTaskId: string,
		reason?: string,
	): PropagationPlan {
		return this.propagateTerminalStop(
			nodes,
			dependencies,
			failedTaskId,
			'failure',
			reason ?? `Upstream dependency "${failedTaskId}" failed.`,
		);
	}

	/**
	 * Deterministically computes all non-terminal downstream tasks that must be
	 * cancelled when `cancelledTaskId` is cancelled.
	 */
	propagateCancellation(
		nodes: readonly TaskNode[],
		dependencies: readonly TaskDependency[],
		cancelledTaskId: string,
		reason?: string,
	): PropagationPlan {
		return this.propagateTerminalStop(
			nodes,
			dependencies,
			cancelledTaskId,
			'cancellation',
			reason ?? `Upstream dependency "${cancelledTaskId}" was cancelled.`,
		);
	}

	private propagateTerminalStop(
		nodes: readonly TaskNode[],
		dependencies: readonly TaskDependency[],
		sourceTaskId: string,
		propagationType: 'failure' | 'cancellation',
		reason: string,
	): PropagationPlan {
		const nodeMap = new Map<string, TaskNode>(nodes.map((n) => [n.id, n]));
		const blockingChildren = new Map<string, string[]>();

		for (const dep of dependencies) {
			if (!isBlockingDependency(dep)) continue;
			const list = blockingChildren.get(dep.dependsOnTaskId) ?? [];
			if (!list.includes(dep.taskId)) {
				list.push(dep.taskId);
			}
			blockingChildren.set(dep.dependsOnTaskId, list);
		}
		for (const list of blockingChildren.values()) {
			list.sort();
		}

		const visited = new Set<string>([sourceTaskId]);
		const queue: string[] = [sourceTaskId];
		const items: PropagationItem[] = [];

		while (queue.length > 0) {
			const current = queue.shift()!;
			const children = blockingChildren.get(current) ?? [];
			for (const childId of children) {
				if (visited.has(childId)) continue;
				visited.add(childId);
				queue.push(childId);

				const childNode = nodeMap.get(childId);
				if (!childNode || TERMINAL_STATES.has(childNode.state)) continue;

				items.push({
					taskId: childId,
					previousState: childNode.state,
					targetState: 'CANCELLED',
					reason,
					causedByTaskId: sourceTaskId,
				});
			}
		}

		return {
			sourceTaskId,
			propagationType,
			affectedTaskIds: items.map((item) => item.taskId),
			items,
		};
	}

	/**
	 * Computes the aggregate `TaskGraphStatus` from all task node states.
	 */
	computeOverallGraphStatus(nodes: readonly TaskNode[]): TaskGraphStatus {
		if (nodes.length === 0) return 'idle';

		if (nodes.every((n) => n.state === 'COMPLETED')) return 'completed';
		if (nodes.every((n) => n.state === 'CANCELLED')) return 'cancelled';
		if (nodes.some((n) => ACTIVE_STATES.has(n.state))) return 'running';
		if (nodes.some((n) => WAITING_STATES.has(n.state))) return 'waiting';
		if (nodes.some((n) => n.state === 'READY')) return 'running';
		if (nodes.some((n) => n.state === 'FAILED')) return 'failed';
		if (nodes.every((n) => n.state === 'DRAFT')) return 'idle';
		if (nodes.every((n) => TERMINAL_STATES.has(n.state))) {
			return nodes.some((n) => n.state === 'FAILED') ? 'failed' : 'cancelled';
		}
		return 'paused';
	}
}
