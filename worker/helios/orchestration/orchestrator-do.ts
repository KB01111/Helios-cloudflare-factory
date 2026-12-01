import { DurableObject } from 'cloudflare:workers';
import type {
	ApprovalActionType,
	ApprovalRequest,
	ApprovalRiskLevel,
	SdlcStage,
	TaskDependency,
	TaskGraph,
	TaskGraphStatus,
	TaskNode,
	TaskState,
	VerificationEvidence,
	WorkflowEvent,
	WorkflowEventActorType,
} from '../../../shared/helios/orchestration';
import { computeStateDigest } from '../harnesses/types';
import { TaskDagScheduler } from './dag';
import { transitionTaskState } from './state-machine';

/**
 * Helios Orchestrator Engine & SQLite Durable Object (`HeliosOrchestratorDO`)
 *
 * Manages active DAG task graphs, atomic checkpoints, strict duplicate event
 * idempotency (`processed_events`), resource reservations, timeout handling,
 * human approval gates (`approve`/`reject`), durable suspension
 * (`WAITING_FOR_QUOTA` / `WAITING_FOR_COMPUTE` / `WAITING_FOR_APPROVAL`),
 * and safe resumption.
 */

export interface OrchestratorCheckpoint {
	id: string;
	projectId: string;
	graphVersion: number;
	stateDigest: string;
	reason: string;
	snapshot: TaskGraph;
	createdAt: string;
}

export type ResourceReservationType = 'inference_quota' | 'sandbox_compute' | 'concurrency_slot';

export interface OrchestratorResourceReservation {
	id: string;
	projectId: string;
	taskId: string;
	resourceType: ResourceReservationType;
	providerId?: string;
	units: number;
	status: 'active' | 'released' | 'expired';
	reservedAt: string;
	expiresAt: string;
	releasedAt?: string;
}

export interface ProcessedEventRecord {
	eventId: string;
	eventType: string;
	taskId?: string;
	resultJson: string;
	processedAt: string;
}

export interface OrchestratorStorageAdapter {
	saveGraphMeta(meta: {
		projectId: string;
		userId: string;
		version: number;
		currentStage: SdlcStage;
		overallStatus: TaskGraphStatus;
		updatedAt: string;
	}): void;
	getGraphMeta(): {
		projectId: string;
		userId: string;
		version: number;
		currentStage: SdlcStage;
		overallStatus: TaskGraphStatus;
		updatedAt: string;
	} | null;
	saveTask(task: TaskNode): void;
	getTask(taskId: string): TaskNode | null;
	listTasks(): TaskNode[];
	replaceDependencies(dependencies: readonly TaskDependency[]): void;
	listDependencies(): TaskDependency[];
	saveCheckpoint(checkpoint: OrchestratorCheckpoint): void;
	listCheckpoints(): OrchestratorCheckpoint[];
	getProcessedEvent(eventId: string): ProcessedEventRecord | null;
	saveProcessedEvent(record: ProcessedEventRecord): void;
	saveReservation(reservation: OrchestratorResourceReservation): void;
	getReservation(reservationId: string): OrchestratorResourceReservation | null;
	listReservations(filter?: { taskId?: string; status?: OrchestratorResourceReservation['status'] }): OrchestratorResourceReservation[];
	saveApproval(approval: ApprovalRequest): void;
	getApproval(approvalId: string): ApprovalRequest | null;
	listApprovals(filter?: { taskId?: string; status?: ApprovalRequest['status'] }): ApprovalRequest[];
	appendAuditEvent(event: WorkflowEvent): void;
	listAuditEvents(limit?: number): WorkflowEvent[];
}

export class InMemoryOrchestratorStorage implements OrchestratorStorageAdapter {
	private meta: {
		projectId: string;
		userId: string;
		version: number;
		currentStage: SdlcStage;
		overallStatus: TaskGraphStatus;
		updatedAt: string;
	} | null = null;
	private readonly tasks = new Map<string, TaskNode>();
	private dependencies: TaskDependency[] = [];
	private readonly checkpoints: OrchestratorCheckpoint[] = [];
	private readonly processedEvents = new Map<string, ProcessedEventRecord>();
	private readonly reservations = new Map<string, OrchestratorResourceReservation>();
	private readonly approvals = new Map<string, ApprovalRequest>();
	private readonly auditEvents: WorkflowEvent[] = [];

	saveGraphMeta(meta: {
		projectId: string;
		userId: string;
		version: number;
		currentStage: SdlcStage;
		overallStatus: TaskGraphStatus;
		updatedAt: string;
	}): void {
		this.meta = structuredClone(meta);
	}

	getGraphMeta() {
		return this.meta ? structuredClone(this.meta) : null;
	}

	saveTask(task: TaskNode): void {
		this.tasks.set(task.id, structuredClone(task));
	}

	getTask(taskId: string): TaskNode | null {
		const task = this.tasks.get(taskId);
		return task ? structuredClone(task) : null;
	}

	listTasks(): TaskNode[] {
		return [...this.tasks.values()].map((t) => structuredClone(t));
	}

	replaceDependencies(dependencies: readonly TaskDependency[]): void {
		this.dependencies = dependencies.map((d) => structuredClone(d));
	}

	listDependencies(): TaskDependency[] {
		return this.dependencies.map((d) => structuredClone(d));
	}

	saveCheckpoint(checkpoint: OrchestratorCheckpoint): void {
		this.checkpoints.push(structuredClone(checkpoint));
	}

	listCheckpoints(): OrchestratorCheckpoint[] {
		return this.checkpoints.map((c) => structuredClone(c));
	}

	getProcessedEvent(eventId: string): ProcessedEventRecord | null {
		const found = this.processedEvents.get(eventId);
		return found ? structuredClone(found) : null;
	}

	saveProcessedEvent(record: ProcessedEventRecord): void {
		this.processedEvents.set(record.eventId, structuredClone(record));
	}

	saveReservation(reservation: OrchestratorResourceReservation): void {
		this.reservations.set(reservation.id, structuredClone(reservation));
	}

	getReservation(reservationId: string): OrchestratorResourceReservation | null {
		const found = this.reservations.get(reservationId);
		return found ? structuredClone(found) : null;
	}

	listReservations(
		filter: { taskId?: string; status?: OrchestratorResourceReservation['status'] } = {},
	): OrchestratorResourceReservation[] {
		const out: OrchestratorResourceReservation[] = [];
		for (const res of this.reservations.values()) {
			if (filter.taskId && res.taskId !== filter.taskId) continue;
			if (filter.status && res.status !== filter.status) continue;
			out.push(structuredClone(res));
		}
		return out;
	}

	saveApproval(approval: ApprovalRequest): void {
		this.approvals.set(approval.id, structuredClone(approval));
	}

	getApproval(approvalId: string): ApprovalRequest | null {
		const found = this.approvals.get(approvalId);
		return found ? structuredClone(found) : null;
	}

	listApprovals(
		filter: { taskId?: string; status?: ApprovalRequest['status'] } = {},
	): ApprovalRequest[] {
		const out: ApprovalRequest[] = [];
		for (const appr of this.approvals.values()) {
			if (filter.taskId && appr.taskId !== filter.taskId) continue;
			if (filter.status && appr.status !== filter.status) continue;
			out.push(structuredClone(appr));
		}
		return out;
	}

	appendAuditEvent(event: WorkflowEvent): void {
		this.auditEvents.push(structuredClone(event));
	}

	listAuditEvents(limit?: number): WorkflowEvent[] {
		const slice = limit !== undefined ? this.auditEvents.slice(-limit) : this.auditEvents;
		return slice.map((e) => structuredClone(e));
	}
}

interface SqlPayloadRow extends Record<string, SqlStorageValue> {
	payload_json: string;
}

interface SqlProcessedEventRow extends Record<string, SqlStorageValue> {
	event_id: string;
	event_type: string;
	task_id: string | null;
	result_json: string;
	processed_at: string;
}

/**
 * Cloudflare SQLite Durable Object storage adapter for `HeliosOrchestratorDO`.
 */
export class DurableObjectOrchestratorStorage implements OrchestratorStorageAdapter {
	private readonly sql: SqlStorage;

	constructor(sql: SqlStorage) {
		this.sql = sql;
		this.ensureSchema();
	}

	private ensureSchema(): void {
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS orch_graphs (
				id TEXT PRIMARY KEY,
				payload_json TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS orch_tasks (
				task_id TEXT PRIMARY KEY,
				state TEXT NOT NULL,
				priority INTEGER NOT NULL,
				payload_json TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS orch_dependencies (
				dependency_id TEXT PRIMARY KEY,
				task_id TEXT NOT NULL,
				depends_on_task_id TEXT NOT NULL,
				payload_json TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS orch_checkpoints (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				checkpoint_id TEXT UNIQUE NOT NULL,
				graph_version INTEGER NOT NULL,
				payload_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS processed_events (
				event_id TEXT PRIMARY KEY,
				event_type TEXT NOT NULL,
				task_id TEXT,
				result_json TEXT NOT NULL,
				processed_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS orch_reservations (
				reservation_id TEXT PRIMARY KEY,
				task_id TEXT NOT NULL,
				status TEXT NOT NULL,
				expires_at TEXT NOT NULL,
				payload_json TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS orch_approvals (
				approval_id TEXT PRIMARY KEY,
				task_id TEXT,
				status TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS orch_audit_events (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				event_id TEXT UNIQUE NOT NULL,
				task_id TEXT,
				payload_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
		`);
	}

	saveGraphMeta(meta: {
		projectId: string;
		userId: string;
		version: number;
		currentStage: SdlcStage;
		overallStatus: TaskGraphStatus;
		updatedAt: string;
	}): void {
		this.sql.exec(
			`INSERT INTO orch_graphs (id, payload_json, updated_at)
			 VALUES ('active', ?, ?)
			 ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
			JSON.stringify(meta),
			meta.updatedAt,
		);
	}

	getGraphMeta() {
		const rows = this.sql
			.exec<SqlPayloadRow>(`SELECT payload_json FROM orch_graphs WHERE id = 'active' LIMIT 1`)
			.toArray();
		if (rows.length === 0) return null;
		return JSON.parse(rows[0].payload_json) as {
			projectId: string;
			userId: string;
			version: number;
			currentStage: SdlcStage;
			overallStatus: TaskGraphStatus;
			updatedAt: string;
		};
	}

	saveTask(task: TaskNode): void {
		this.sql.exec(
			`INSERT INTO orch_tasks (task_id, state, priority, payload_json, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(task_id) DO UPDATE SET
			   state = excluded.state,
			   priority = excluded.priority,
			   payload_json = excluded.payload_json,
			   updated_at = excluded.updated_at`,
			task.id,
			task.state,
			task.priority,
			JSON.stringify(task),
			task.updatedAt,
		);
	}

	getTask(taskId: string): TaskNode | null {
		const rows = this.sql
			.exec<SqlPayloadRow>(`SELECT payload_json FROM orch_tasks WHERE task_id = ? LIMIT 1`, taskId)
			.toArray();
		if (rows.length === 0) return null;
		return JSON.parse(rows[0].payload_json) as TaskNode;
	}

	listTasks(): TaskNode[] {
		const rows = this.sql
			.exec<SqlPayloadRow>(`SELECT payload_json FROM orch_tasks ORDER BY priority DESC, task_id ASC`)
			.toArray();
		return rows.map((row) => JSON.parse(row.payload_json) as TaskNode);
	}

	replaceDependencies(dependencies: readonly TaskDependency[]): void {
		this.sql.exec(`DELETE FROM orch_dependencies`);
		for (const dep of dependencies) {
			this.sql.exec(
				`INSERT INTO orch_dependencies (dependency_id, task_id, depends_on_task_id, payload_json)
				 VALUES (?, ?, ?, ?)`,
				dep.id,
				dep.taskId,
				dep.dependsOnTaskId,
				JSON.stringify(dep),
			);
		}
	}

	listDependencies(): TaskDependency[] {
		const rows = this.sql
			.exec<SqlPayloadRow>(`SELECT payload_json FROM orch_dependencies ORDER BY dependency_id ASC`)
			.toArray();
		return rows.map((row) => JSON.parse(row.payload_json) as TaskDependency);
	}

	saveCheckpoint(checkpoint: OrchestratorCheckpoint): void {
		this.sql.exec(
			`INSERT OR REPLACE INTO orch_checkpoints (checkpoint_id, graph_version, payload_json, created_at)
			 VALUES (?, ?, ?, ?)`,
			checkpoint.id,
			checkpoint.graphVersion,
			JSON.stringify(checkpoint),
			checkpoint.createdAt,
		);
	}

	listCheckpoints(): OrchestratorCheckpoint[] {
		const rows = this.sql
			.exec<SqlPayloadRow>(`SELECT payload_json FROM orch_checkpoints ORDER BY seq ASC`)
			.toArray();
		return rows.map((row) => JSON.parse(row.payload_json) as OrchestratorCheckpoint);
	}

	getProcessedEvent(eventId: string): ProcessedEventRecord | null {
		const rows = this.sql
			.exec<SqlProcessedEventRow>(
				`SELECT event_id, event_type, task_id, result_json, processed_at
				 FROM processed_events WHERE event_id = ? LIMIT 1`,
				eventId,
			)
			.toArray();
		if (rows.length === 0) return null;
		const row = rows[0];
		return {
			eventId: row.event_id,
			eventType: row.event_type,
			taskId: row.task_id ?? undefined,
			resultJson: row.result_json,
			processedAt: row.processed_at,
		};
	}

	saveProcessedEvent(record: ProcessedEventRecord): void {
		this.sql.exec(
			`INSERT OR IGNORE INTO processed_events (event_id, event_type, task_id, result_json, processed_at)
			 VALUES (?, ?, ?, ?, ?)`,
			record.eventId,
			record.eventType,
			record.taskId ?? null,
			record.resultJson,
			record.processedAt,
		);
	}

	saveReservation(reservation: OrchestratorResourceReservation): void {
		this.sql.exec(
			`INSERT INTO orch_reservations (reservation_id, task_id, status, expires_at, payload_json)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(reservation_id) DO UPDATE SET
			   status = excluded.status,
			   expires_at = excluded.expires_at,
			   payload_json = excluded.payload_json`,
			reservation.id,
			reservation.taskId,
			reservation.status,
			reservation.expiresAt,
			JSON.stringify(reservation),
		);
	}

	getReservation(reservationId: string): OrchestratorResourceReservation | null {
		const rows = this.sql
			.exec<SqlPayloadRow>(
				`SELECT payload_json FROM orch_reservations WHERE reservation_id = ? LIMIT 1`,
				reservationId,
			)
			.toArray();
		if (rows.length === 0) return null;
		return JSON.parse(rows[0].payload_json) as OrchestratorResourceReservation;
	}

	listReservations(
		filter: { taskId?: string; status?: OrchestratorResourceReservation['status'] } = {},
	): OrchestratorResourceReservation[] {
		const rows = this.sql.exec<SqlPayloadRow>(`SELECT payload_json FROM orch_reservations`).toArray();
		const all = rows.map((row) => JSON.parse(row.payload_json) as OrchestratorResourceReservation);
		return all.filter((res) => {
			if (filter.taskId && res.taskId !== filter.taskId) return false;
			if (filter.status && res.status !== filter.status) return false;
			return true;
		});
	}

	saveApproval(approval: ApprovalRequest): void {
		this.sql.exec(
			`INSERT INTO orch_approvals (approval_id, task_id, status, payload_json, created_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(approval_id) DO UPDATE SET
			   status = excluded.status,
			   payload_json = excluded.payload_json`,
			approval.id,
			approval.taskId ?? null,
			approval.status,
			JSON.stringify(approval),
			approval.createdAt,
		);
	}

	getApproval(approvalId: string): ApprovalRequest | null {
		const rows = this.sql
			.exec<SqlPayloadRow>(
				`SELECT payload_json FROM orch_approvals WHERE approval_id = ? LIMIT 1`,
				approvalId,
			)
			.toArray();
		if (rows.length === 0) return null;
		return JSON.parse(rows[0].payload_json) as ApprovalRequest;
	}

	listApprovals(
		filter: { taskId?: string; status?: ApprovalRequest['status'] } = {},
	): ApprovalRequest[] {
		const rows = this.sql
			.exec<SqlPayloadRow>(`SELECT payload_json FROM orch_approvals ORDER BY created_at ASC`)
			.toArray();
		const all = rows.map((row) => JSON.parse(row.payload_json) as ApprovalRequest);
		return all.filter((appr) => {
			if (filter.taskId && appr.taskId !== filter.taskId) return false;
			if (filter.status && appr.status !== filter.status) return false;
			return true;
		});
	}

	appendAuditEvent(event: WorkflowEvent): void {
		this.sql.exec(
			`INSERT OR IGNORE INTO orch_audit_events (event_id, task_id, payload_json, created_at)
			 VALUES (?, ?, ?, ?)`,
			event.id,
			event.taskId ?? null,
			JSON.stringify(event),
			event.createdAt,
		);
	}

	listAuditEvents(limit?: number): WorkflowEvent[] {
		const rows = this.sql
			.exec<SqlPayloadRow>(`SELECT payload_json FROM orch_audit_events ORDER BY seq ASC`)
			.toArray();
		const all = rows.map((row) => JSON.parse(row.payload_json) as WorkflowEvent);
		return limit !== undefined ? all.slice(-limit) : all;
	}
}

export type OrchestratorInboundEvent =
	| {
			type: 'task_transition';
			taskId: string;
			toState: TaskState;
			actorType: WorkflowEventActorType;
			actorId?: string;
			reason?: string;
			waitingReason?: string;
			resumeAfter?: string;
			verificationEvidence?: VerificationEvidence;
			outputPayload?: Record<string, unknown>;
			errorMessage?: string;
	  }
	| {
			type: 'quota_exhausted';
			taskId: string;
			reason: string;
			resumeAfter?: string;
	  }
	| {
			type: 'compute_unavailable';
			taskId: string;
			reason: string;
			resumeAfter?: string;
	  }
	| {
			type: 'approval_decision';
			approvalId: string;
			decision: 'approved' | 'rejected';
			decidedBy: string;
			comment?: string;
	  }
	| {
			type: 'task_completed';
			taskId: string;
			verificationEvidence: VerificationEvidence;
			outputPayload?: Record<string, unknown>;
			actorId?: string;
	  }
	| {
			type: 'task_failed';
			taskId: string;
			errorMessage: string;
			allowRetry?: boolean;
	  }
	| {
			type: 'task_cancelled';
			taskId: string;
			reason: string;
			actorId?: string;
	  };

export interface OrchestratorEventProcessResult {
	eventId: string;
	duplicate: boolean;
	applied: boolean;
	affectedTaskIds: string[];
	graphStatus: TaskGraphStatus;
	message: string;
}

export interface OrchestratorEngineOptions {
	storage: OrchestratorStorageAdapter;
	scheduler?: TaskDagScheduler;
	maxConcurrentTasks?: number;
	defaultTaskTimeoutMs?: number;
	scheduleAlarm?: (atTimestampMs: number) => Promise<void> | void;
	now?: () => Date;
	idGenerator?: (prefix: string) => string;
}

export class OrchestratorEngine {
	private readonly storage: OrchestratorStorageAdapter;
	private readonly scheduler: TaskDagScheduler;
	private readonly maxConcurrentTasks: number;
	private readonly defaultTaskTimeoutMs: number;
	private readonly scheduleAlarm?: (atTimestampMs: number) => Promise<void> | void;
	private readonly now: () => Date;
	private readonly idGenerator: (prefix: string) => string;
	private seq = 0;

	constructor(options: OrchestratorEngineOptions) {
		this.storage = options.storage;
		this.scheduler = options.scheduler ?? new TaskDagScheduler();
		this.maxConcurrentTasks = options.maxConcurrentTasks ?? 4;
		this.defaultTaskTimeoutMs = options.defaultTaskTimeoutMs ?? 15 * 60 * 1000;
		this.scheduleAlarm = options.scheduleAlarm;
		this.now = options.now ?? (() => new Date());
		this.idGenerator =
			options.idGenerator ??
			((prefix: string) => `${prefix}_${Date.now().toString(36)}_${(++this.seq).toString(36)}`);
	}

	initializeGraph(graph: TaskGraph): TaskGraph {
		this.scheduler.assertAcyclic(graph.nodes, graph.dependencies);
		const nowIso = this.now().toISOString();

		this.storage.replaceDependencies(graph.dependencies);
		for (const node of graph.nodes) {
			this.storage.saveTask(node);
		}

		// Promote root DRAFT tasks (zero blocking dependencies) to READY
		const currentNodes = this.storage.listTasks();
		const newlyReady = this.scheduler.getNewlyReadyTasks(currentNodes, graph.dependencies);
		for (const draftTask of newlyReady) {
			const res = transitionTaskState(draftTask, 'READY', {
				actorType: 'scheduler',
				actorId: 'helios-orchestrator',
				reason: 'All upstream dependencies satisfied at graph initialization.',
				nowIso,
			});
			this.storage.saveTask(res.task);
			this.storage.appendAuditEvent(res.event);
		}

		const updatedNodes = this.storage.listTasks();
		const overallStatus = this.scheduler.computeOverallGraphStatus(updatedNodes);

		this.storage.saveGraphMeta({
			projectId: graph.projectId,
			userId: graph.userId,
			version: graph.version,
			currentStage: graph.currentStage,
			overallStatus,
			updatedAt: nowIso,
		});

		this.saveCheckpoint('Initialized task DAG graph');
		return this.requireGraph();
	}

	getGraph(): TaskGraph | null {
		const meta = this.storage.getGraphMeta();
		if (!meta) return null;
		return {
			projectId: meta.projectId,
			userId: meta.userId,
			version: meta.version,
			nodes: this.storage.listTasks(),
			dependencies: this.storage.listDependencies(),
			currentStage: meta.currentStage,
			overallStatus: meta.overallStatus,
			updatedAt: meta.updatedAt,
		};
	}

	getTask(taskId: string): TaskNode | null {
		return this.storage.getTask(taskId);
	}

	/**
	 * Strictly idempotent event ingestion keyed by `eventId` in `processed_events`.
	 * Duplicate deliveries return `{ duplicate: true, applied: false }` without mutating state.
	 */
	async processEvent(
		eventId: string,
		event: OrchestratorInboundEvent,
	): Promise<OrchestratorEventProcessResult> {
		const alreadyProcessed = this.storage.getProcessedEvent(eventId);
		if (alreadyProcessed) {
			const parsed = JSON.parse(alreadyProcessed.resultJson) as OrchestratorEventProcessResult;
			return {
				...parsed,
				duplicate: true,
				applied: false,
			};
		}

		let result: OrchestratorEventProcessResult;
		switch (event.type) {
			case 'task_transition': {
				const task = this.requireTask(event.taskId);
				const transition = transitionTaskState(task, event.toState, {
					actorType: event.actorType,
					actorId: event.actorId,
					reason: event.reason,
					waitingReason: event.waitingReason,
					resumeAfter: event.resumeAfter,
					verificationEvidence: event.verificationEvidence,
					outputPayload: event.outputPayload,
					errorMessage: event.errorMessage,
					nowIso: this.now().toISOString(),
				});
				this.storage.saveTask(transition.task);
				this.storage.appendAuditEvent(transition.event);
				const graph = this.refreshGraphState(`Event ${eventId}: ${event.taskId} -> ${event.toState}`);
				result = {
					eventId,
					duplicate: false,
					applied: true,
					affectedTaskIds: [event.taskId],
					graphStatus: graph.overallStatus,
					message: `Transitioned "${event.taskId}" to ${event.toState}.`,
				};
				break;
			}
			case 'quota_exhausted': {
				const updated = await this.suspendTaskForQuota(
					event.taskId,
					event.reason,
					event.resumeAfter,
				);
				const graph = this.requireGraph();
				result = {
					eventId,
					duplicate: false,
					applied: true,
					affectedTaskIds: [updated.id],
					graphStatus: graph.overallStatus,
					message: `Suspended "${updated.id}" in WAITING_FOR_QUOTA.`,
				};
				break;
			}
			case 'compute_unavailable': {
				const updated = await this.suspendTaskForCompute(
					event.taskId,
					event.reason,
					event.resumeAfter,
				);
				const graph = this.requireGraph();
				result = {
					eventId,
					duplicate: false,
					applied: true,
					affectedTaskIds: [updated.id],
					graphStatus: graph.overallStatus,
					message: `Suspended "${updated.id}" in WAITING_FOR_COMPUTE.`,
				};
				break;
			}
			case 'approval_decision': {
				const resolved = this.resolveApproval(
					event.approvalId,
					event.decision,
					event.decidedBy,
					event.comment,
				);
				const graph = this.requireGraph();
				result = {
					eventId,
					duplicate: false,
					applied: true,
					affectedTaskIds: resolved.task ? [resolved.task.id] : [],
					graphStatus: graph.overallStatus,
					message: `Approval "${event.approvalId}" ${event.decision}.`,
				};
				break;
			}
			case 'task_completed': {
				const completion = this.completeTask(
					event.taskId,
					event.verificationEvidence,
					event.outputPayload,
					event.actorId,
				);
				const graph = this.requireGraph();
				result = {
					eventId,
					duplicate: false,
					applied: true,
					affectedTaskIds: [completion.completedTask.id, ...completion.promotedTaskIds],
					graphStatus: graph.overallStatus,
					message: `Completed "${event.taskId}" and promoted ${completion.promotedTaskIds.length} downstream task(s).`,
				};
				break;
			}
			case 'task_failed': {
				const failure = this.failTask(event.taskId, event.errorMessage, {
					allowRetry: event.allowRetry,
				});
				const graph = this.requireGraph();
				result = {
					eventId,
					duplicate: false,
					applied: true,
					affectedTaskIds: [failure.task.id, ...failure.propagatedCancelledIds],
					graphStatus: graph.overallStatus,
					message: failure.retried
						? `Task "${event.taskId}" scheduled for retry (${failure.task.retryCount}/${failure.task.maxRetries}).`
						: `Task "${event.taskId}" failed; propagated cancellation to ${failure.propagatedCancelledIds.length} task(s).`,
				};
				break;
			}
			case 'task_cancelled': {
				const cancellation = this.cancelTask(event.taskId, event.reason, event.actorId);
				const graph = this.requireGraph();
				result = {
					eventId,
					duplicate: false,
					applied: true,
					affectedTaskIds: [cancellation.task.id, ...cancellation.propagatedCancelledIds],
					graphStatus: graph.overallStatus,
					message: `Cancelled "${event.taskId}" and ${cancellation.propagatedCancelledIds.length} dependent task(s).`,
				};
				break;
			}
		}

		this.storage.saveProcessedEvent({
			eventId,
			eventType: event.type,
			taskId: 'taskId' in event ? event.taskId : undefined,
			resultJson: JSON.stringify(result),
			processedAt: this.now().toISOString(),
		});

		return result;
	}

	scheduleRunnableTasks(options: { maxConcurrent?: number; transitionTo?: 'QUEUED' | 'RUNNING' } = {}): TaskNode[] {
		const graph = this.requireGraph();
		const runnable = this.scheduler.getRunnableTasks(graph.nodes, graph.dependencies, {
			maxConcurrent: options.maxConcurrent ?? this.maxConcurrentTasks,
		});

		const scheduled: TaskNode[] = [];
		const targetState = options.transitionTo ?? 'QUEUED';
		const nowIso = this.now().toISOString();

		for (const task of runnable) {
			const res = transitionTaskState(task, targetState, {
				actorType: 'scheduler',
				actorId: 'helios-orchestrator',
				reason: `Scheduled runnable task into ${targetState}.`,
				nowIso,
			});
			this.storage.saveTask(res.task);
			this.storage.appendAuditEvent(res.event);
			this.reserveResource({
				taskId: task.id,
				resourceType: 'concurrency_slot',
				units: 1,
				ttlSeconds: Math.ceil(this.defaultTaskTimeoutMs / 1000),
			});
			scheduled.push(res.task);
		}

		if (scheduled.length > 0) {
			this.refreshGraphState(`Scheduled ${scheduled.length} runnable task(s)`);
		}
		return scheduled;
	}

	reserveResource(params: {
		taskId: string;
		resourceType: ResourceReservationType;
		providerId?: string;
		units: number;
		ttlSeconds?: number;
	}): OrchestratorResourceReservation {
		const graph = this.requireGraph();
		const nowMs = this.now().getTime();
		const ttlMs = (params.ttlSeconds ?? 300) * 1000;
		const reservation: OrchestratorResourceReservation = {
			id: this.idGenerator('rsv'),
			projectId: graph.projectId,
			taskId: params.taskId,
			resourceType: params.resourceType,
			providerId: params.providerId,
			units: params.units,
			status: 'active',
			reservedAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(nowMs + ttlMs).toISOString(),
		};
		this.storage.saveReservation(reservation);
		return reservation;
	}

	releaseReservation(reservationId: string): OrchestratorResourceReservation | null {
		const existing = this.storage.getReservation(reservationId);
		if (!existing) return null;
		if (existing.status !== 'active') return existing;
		const updated: OrchestratorResourceReservation = {
			...existing,
			status: 'released',
			releasedAt: this.now().toISOString(),
		};
		this.storage.saveReservation(updated);
		return updated;
	}

	releaseTaskReservations(taskId: string): number {
		const active = this.storage.listReservations({ taskId, status: 'active' });
		const nowIso = this.now().toISOString();
		for (const res of active) {
			this.storage.saveReservation({
				...res,
				status: 'released',
				releasedAt: nowIso,
			});
		}
		return active.length;
	}

	async suspendTaskForQuota(
		taskId: string,
		reason: string,
		resumeAfter?: string,
	): Promise<TaskNode> {
		const task = this.requireTask(taskId);
		const nowIso = this.now().toISOString();
		const res = transitionTaskState(task, 'WAITING_FOR_QUOTA', {
			actorType: 'system',
			actorId: 'quota-coordinator',
			waitingReason: reason,
			resumeAfter,
			nowIso,
		});
		this.storage.saveTask(res.task);
		this.storage.appendAuditEvent(res.event);
		this.releaseTaskReservations(taskId);
		this.refreshGraphState(`Suspended "${taskId}" for quota: ${reason}`);

		if (resumeAfter && this.scheduleAlarm) {
			const resumeMs = Date.parse(resumeAfter);
			if (Number.isFinite(resumeMs)) {
				await this.scheduleAlarm(resumeMs);
			}
		}

		return res.task;
	}

	async suspendTaskForCompute(
		taskId: string,
		reason: string,
		resumeAfter?: string,
	): Promise<TaskNode> {
		const task = this.requireTask(taskId);
		const nowIso = this.now().toISOString();
		const res = transitionTaskState(task, 'WAITING_FOR_COMPUTE', {
			actorType: 'system',
			actorId: 'sandbox-manager',
			waitingReason: reason,
			resumeAfter,
			nowIso,
		});
		this.storage.saveTask(res.task);
		this.storage.appendAuditEvent(res.event);
		this.releaseTaskReservations(taskId);
		this.refreshGraphState(`Suspended "${taskId}" for compute: ${reason}`);

		if (resumeAfter && this.scheduleAlarm) {
			const resumeMs = Date.parse(resumeAfter);
			if (Number.isFinite(resumeMs)) {
				await this.scheduleAlarm(resumeMs);
			}
		}

		return res.task;
	}

	resumeTask(taskId: string, reason = 'Quota/compute capacity restored'): TaskNode {
		const task = this.requireTask(taskId);
		if (
			task.state !== 'WAITING_FOR_QUOTA' &&
			task.state !== 'WAITING_FOR_COMPUTE'
		) {
			throw new Error(
				`Task "${taskId}" is in state "${task.state}", not WAITING_FOR_QUOTA or WAITING_FOR_COMPUTE.`,
			);
		}
		const res = transitionTaskState(task, 'READY', {
			actorType: 'scheduler',
			actorId: 'helios-orchestrator',
			reason,
			nowIso: this.now().toISOString(),
		});
		this.storage.saveTask(res.task);
		this.storage.appendAuditEvent(res.event);
		this.refreshGraphState(`Resumed "${taskId}" from ${task.state} -> READY`);
		return res.task;
	}

	resumeEligibleSuspendedTasks(nowIso?: string): TaskNode[] {
		const currentMs = Date.parse(nowIso ?? this.now().toISOString());
		const tasks = this.storage.listTasks();
		const resumed: TaskNode[] = [];

		for (const task of tasks) {
			if (task.state !== 'WAITING_FOR_QUOTA' && task.state !== 'WAITING_FOR_COMPUTE') {
				continue;
			}
			if (task.resumeAfter) {
				const resumeMs = Date.parse(task.resumeAfter);
				if (Number.isFinite(resumeMs) && resumeMs > currentMs) {
					continue;
				}
			}
			resumed.push(this.resumeTask(task.id, 'Scheduled resume window reached'));
		}

		return resumed;
	}

	requestApproval(params: {
		taskId: string;
		actionType: ApprovalActionType;
		title: string;
		description: string;
		requestedBy: string;
		riskLevel?: ApprovalRiskLevel;
		diffSummary?: string;
		payload?: Record<string, unknown>;
		expiresAt?: string;
	}): { approval: ApprovalRequest; task: TaskNode } {
		const task = this.requireTask(params.taskId);
		const nowIso = this.now().toISOString();

		const approval: ApprovalRequest = {
			id: this.idGenerator('appr'),
			projectId: task.projectId,
			userId: task.userId,
			taskId: task.id,
			actionType: params.actionType,
			title: params.title,
			description: params.description,
			requestedBy: params.requestedBy,
			status: 'pending',
			riskLevel: params.riskLevel ?? 'high',
			diffSummary: params.diffSummary,
			payload: params.payload ?? {},
			expiresAt: params.expiresAt,
			createdAt: nowIso,
		};

		const transition = transitionTaskState(task, 'WAITING_FOR_APPROVAL', {
			actorType: 'agent',
			actorId: params.requestedBy,
			waitingReason: `Awaiting human approval "${approval.id}": ${params.title}`,
			payload: { approvalId: approval.id, actionType: params.actionType },
			nowIso,
		});

		this.storage.saveApproval(approval);
		this.storage.saveTask(transition.task);
		this.storage.appendAuditEvent(transition.event);
		this.refreshGraphState(`Approval "${approval.id}" requested for task "${task.id}"`);

		return { approval, task: transition.task };
	}

	resolveApproval(
		approvalId: string,
		decision: 'approved' | 'rejected',
		decidedBy: string,
		comment?: string,
	): { approval: ApprovalRequest; task: TaskNode | null } {
		const existing = this.storage.getApproval(approvalId);
		if (!existing) {
			throw new Error(`Approval request "${approvalId}" not found.`);
		}
		if (existing.status !== 'pending') {
			throw new Error(`Approval request "${approvalId}" is already resolved (${existing.status}).`);
		}

		const nowIso = this.now().toISOString();
		const updatedApproval: ApprovalRequest = {
			...existing,
			status: decision,
			decidedBy,
			decisionComment: comment,
			decidedAt: nowIso,
		};
		this.storage.saveApproval(updatedApproval);

		let updatedTask: TaskNode | null = null;
		if (existing.taskId) {
			const task = this.storage.getTask(existing.taskId);
			if (task && task.state === 'WAITING_FOR_APPROVAL') {
				const targetState: TaskState = decision === 'approved' ? 'READY' : 'CANCELLED';
				const transition = transitionTaskState(task, targetState, {
					actorType: 'user',
					actorId: decidedBy,
					reason:
						decision === 'approved'
							? `Approval "${approvalId}" granted by ${decidedBy}.`
							: `Approval "${approvalId}" rejected by ${decidedBy}: ${comment ?? 'No comment'}`,
					payload: { approvalId, decision, comment },
					nowIso,
				});
				this.storage.saveTask(transition.task);
				this.storage.appendAuditEvent(transition.event);
				updatedTask = transition.task;

				if (decision === 'rejected') {
					this.applyDownstreamPropagation(task.id, 'cancellation', `Approval "${approvalId}" rejected.`);
				}
			}
		}

		this.refreshGraphState(`Approval "${approvalId}" ${decision} by ${decidedBy}`);
		return { approval: updatedApproval, task: updatedTask };
	}

	/**
	 * Completes a task ONLY when valid, passing `VerificationEvidence` is attached.
	 * Automatically promotes newly unblocked downstream `DRAFT` tasks to `READY`.
	 */
	completeTask(
		taskId: string,
		verificationEvidence: VerificationEvidence,
		outputPayload?: Record<string, unknown>,
		actorId = 'verification-gate',
	): { completedTask: TaskNode; promotedTaskIds: string[] } {
		const task = this.requireTask(taskId);
		const nowIso = this.now().toISOString();

		const transition = transitionTaskState(task, 'COMPLETED', {
			actorType: 'system',
			actorId,
			verificationEvidence,
			outputPayload,
			reason: 'All required verification checks passed.',
			nowIso,
		});

		this.storage.saveTask(transition.task);
		this.storage.appendAuditEvent(transition.event);
		this.releaseTaskReservations(taskId);

		const allNodes = this.storage.listTasks();
		const deps = this.storage.listDependencies();
		const newlyReady = this.scheduler.getNewlyReadyTasks(allNodes, deps);
		const promotedTaskIds: string[] = [];

		for (const candidate of newlyReady) {
			const promote = transitionTaskState(candidate, 'READY', {
				actorType: 'scheduler',
				actorId: 'helios-orchestrator',
				reason: `Unblocked after completion of "${taskId}".`,
				nowIso,
			});
			this.storage.saveTask(promote.task);
			this.storage.appendAuditEvent(promote.event);
			promotedTaskIds.push(promote.task.id);
		}

		this.refreshGraphState(`Completed task "${taskId}"`);
		return { completedTask: transition.task, promotedTaskIds };
	}

	failTask(
		taskId: string,
		errorMessage: string,
		options: { allowRetry?: boolean } = {},
	): { task: TaskNode; retried: boolean; propagatedCancelledIds: string[] } {
		const task = this.requireTask(taskId);
		const nowIso = this.now().toISOString();

		const failedTransition = transitionTaskState(task, 'FAILED', {
			actorType: 'system',
			actorId: 'helios-orchestrator',
			errorMessage,
			reason: errorMessage,
			nowIso,
		});
		this.storage.saveTask(failedTransition.task);
		this.storage.appendAuditEvent(failedTransition.event);
		this.releaseTaskReservations(taskId);

		const allowRetry = options.allowRetry ?? true;
		if (allowRetry && failedTransition.task.retryCount < failedTransition.task.maxRetries) {
			const retryTransition = transitionTaskState(failedTransition.task, 'READY', {
				actorType: 'scheduler',
				actorId: 'helios-orchestrator',
				reason: `Retrying task (${failedTransition.task.retryCount + 1}/${failedTransition.task.maxRetries}) after failure: ${errorMessage}`,
				nowIso,
			});
			this.storage.saveTask(retryTransition.task);
			this.storage.appendAuditEvent(retryTransition.event);
			this.refreshGraphState(`Retrying failed task "${taskId}"`);
			return { task: retryTransition.task, retried: true, propagatedCancelledIds: [] };
		}

		const propagatedCancelledIds = this.applyDownstreamPropagation(
			taskId,
			'failure',
			`Upstream task "${taskId}" failed: ${errorMessage}`,
		);
		this.refreshGraphState(`Failed task "${taskId}" (terminal)`);
		return { task: failedTransition.task, retried: false, propagatedCancelledIds };
	}

	cancelTask(
		taskId: string,
		reason: string,
		actorId = 'user',
	): { task: TaskNode; propagatedCancelledIds: string[] } {
		const task = this.requireTask(taskId);
		const nowIso = this.now().toISOString();

		const cancelTransition = transitionTaskState(task, 'CANCELLED', {
			actorType: 'user',
			actorId,
			reason,
			nowIso,
		});
		this.storage.saveTask(cancelTransition.task);
		this.storage.appendAuditEvent(cancelTransition.event);
		this.releaseTaskReservations(taskId);

		const propagatedCancelledIds = this.applyDownstreamPropagation(
			taskId,
			'cancellation',
			`Upstream task "${taskId}" cancelled: ${reason}`,
		);
		this.refreshGraphState(`Cancelled task "${taskId}"`);
		return { task: cancelTransition.task, propagatedCancelledIds };
	}

	handleTimeouts(nowIso?: string): {
		expiredReservationIds: string[];
		timedOutTaskIds: string[];
	} {
		const currentIso = nowIso ?? this.now().toISOString();
		const currentMs = Date.parse(currentIso);

		const expiredReservationIds: string[] = [];
		for (const res of this.storage.listReservations({ status: 'active' })) {
			const expMs = Date.parse(res.expiresAt);
			if (Number.isFinite(expMs) && expMs <= currentMs) {
				this.storage.saveReservation({
					...res,
					status: 'expired',
					releasedAt: currentIso,
				});
				expiredReservationIds.push(res.id);
			}
		}

		const timedOutTaskIds: string[] = [];
		for (const task of this.storage.listTasks()) {
			if (task.state !== 'RUNNING' || !task.startedAt) continue;
			const startedMs = Date.parse(task.startedAt);
			if (Number.isFinite(startedMs) && currentMs - startedMs >= this.defaultTaskTimeoutMs) {
				this.failTask(task.id, `Task execution exceeded timeout (${this.defaultTaskTimeoutMs}ms).`, {
					allowRetry: true,
				});
				timedOutTaskIds.push(task.id);
			}
		}

		return { expiredReservationIds, timedOutTaskIds };
	}

	saveCheckpoint(reason: string): OrchestratorCheckpoint {
		const graph = this.requireGraph();
		const checkpoint: OrchestratorCheckpoint = {
			id: this.idGenerator('orch_ckpt'),
			projectId: graph.projectId,
			graphVersion: graph.version,
			stateDigest: computeStateDigest(graph),
			reason,
			snapshot: graph,
			createdAt: this.now().toISOString(),
		};
		this.storage.saveCheckpoint(checkpoint);
		return checkpoint;
	}

	listCheckpoints(): OrchestratorCheckpoint[] {
		return this.storage.listCheckpoints();
	}

	listReservations(filter?: {
		taskId?: string;
		status?: OrchestratorResourceReservation['status'];
	}): OrchestratorResourceReservation[] {
		return this.storage.listReservations(filter);
	}

	listApprovals(filter?: {
		taskId?: string;
		status?: ApprovalRequest['status'];
	}): ApprovalRequest[] {
		return this.storage.listApprovals(filter);
	}

	listAuditEvents(limit?: number): WorkflowEvent[] {
		return this.storage.listAuditEvents(limit);
	}

	private applyDownstreamPropagation(
		sourceTaskId: string,
		type: 'failure' | 'cancellation',
		reason: string,
	): string[] {
		const nodes = this.storage.listTasks();
		const deps = this.storage.listDependencies();
		const plan =
			type === 'failure'
				? this.scheduler.propagateFailure(nodes, deps, sourceTaskId, reason)
				: this.scheduler.propagateCancellation(nodes, deps, sourceTaskId, reason);

		const nowIso = this.now().toISOString();
		const cancelledIds: string[] = [];

		for (const item of plan.items) {
			const current = this.storage.getTask(item.taskId);
			if (!current || current.state === 'COMPLETED' || current.state === 'CANCELLED') continue;
			const transition = transitionTaskState(current, 'CANCELLED', {
				actorType: 'scheduler',
				actorId: 'helios-orchestrator',
				reason: item.reason,
				payload: { causedByTaskId: item.causedByTaskId, propagationType: type },
				nowIso,
			});
			this.storage.saveTask(transition.task);
			this.storage.appendAuditEvent(transition.event);
			this.releaseTaskReservations(current.id);
			cancelledIds.push(current.id);
		}

		return cancelledIds;
	}

	private refreshGraphState(checkpointReason: string): TaskGraph {
		const meta = this.storage.getGraphMeta();
		if (!meta) {
			throw new Error('Orchestrator graph has not been initialized.');
		}
		const nodes = this.storage.listTasks();
		const overallStatus = this.scheduler.computeOverallGraphStatus(nodes);
		const activeNode = nodes.find((n) => n.state === 'RUNNING' || n.state === 'VERIFYING');
		const nowIso = this.now().toISOString();

		this.storage.saveGraphMeta({
			projectId: meta.projectId,
			userId: meta.userId,
			version: meta.version + 1,
			currentStage: activeNode?.sdlcStage ?? meta.currentStage,
			overallStatus,
			updatedAt: nowIso,
		});

		this.saveCheckpoint(checkpointReason);
		return this.requireGraph();
	}

	private requireGraph(): TaskGraph {
		const graph = this.getGraph();
		if (!graph) {
			throw new Error('Orchestrator graph has not been initialized.');
		}
		return graph;
	}

	private requireTask(taskId: string): TaskNode {
		const task = this.storage.getTask(taskId);
		if (!task) {
			throw new Error(`Task "${taskId}" not found in orchestrator.`);
		}
		return task;
	}
}

/**
 * SQLite-backed Cloudflare Durable Object managing project task graphs.
 * Bound as `HELIOS_ORCHESTRATOR` in `wrangler.free.jsonc` (`new_sqlite_classes`).
 */
export class HeliosOrchestratorDO extends DurableObject<Env> {
	private readonly engine: OrchestratorEngine;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const storage = new DurableObjectOrchestratorStorage(ctx.storage.sql);
		this.engine = new OrchestratorEngine({
			storage,
			scheduleAlarm: async (atTimestampMs: number) => {
				const existingAlarm = await ctx.storage.getAlarm();
				if (existingAlarm === null || atTimestampMs < existingAlarm) {
					await ctx.storage.setAlarm(atTimestampMs);
				}
			},
		});
	}

	async initializeGraph(graph: TaskGraph): Promise<TaskGraph> {
		return this.engine.initializeGraph(graph);
	}

	async getGraph(): Promise<TaskGraph | null> {
		return this.engine.getGraph();
	}

	async processEvent(
		eventId: string,
		event: OrchestratorInboundEvent,
	): Promise<OrchestratorEventProcessResult> {
		return this.engine.processEvent(eventId, event);
	}

	async scheduleRunnableTasks(options?: {
		maxConcurrent?: number;
		transitionTo?: 'QUEUED' | 'RUNNING';
	}): Promise<TaskNode[]> {
		return this.engine.scheduleRunnableTasks(options);
	}

	async requestApproval(params: Parameters<OrchestratorEngine['requestApproval']>[0]) {
		return this.engine.requestApproval(params);
	}

	async resolveApproval(
		approvalId: string,
		decision: 'approved' | 'rejected',
		decidedBy: string,
		comment?: string,
	) {
		return this.engine.resolveApproval(approvalId, decision, decidedBy, comment);
	}

	async completeTask(
		taskId: string,
		verificationEvidence: VerificationEvidence,
		outputPayload?: Record<string, unknown>,
		actorId?: string,
	) {
		return this.engine.completeTask(taskId, verificationEvidence, outputPayload, actorId);
	}

	async failTask(taskId: string, errorMessage: string, options?: { allowRetry?: boolean }) {
		return this.engine.failTask(taskId, errorMessage, options);
	}

	async cancelTask(taskId: string, reason: string, actorId?: string) {
		return this.engine.cancelTask(taskId, reason, actorId);
	}

	async resumeEligibleSuspendedTasks(): Promise<TaskNode[]> {
		return this.engine.resumeEligibleSuspendedTasks();
	}

	async handleTimeouts() {
		return this.engine.handleTimeouts();
	}

	async listAuditEvents(limit?: number): Promise<WorkflowEvent[]> {
		return this.engine.listAuditEvents(limit);
	}

	async alarm(): Promise<void> {
		this.engine.resumeEligibleSuspendedTasks();
		this.engine.handleTimeouts();
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (request.method === 'GET' && url.pathname === '/health') {
			return Response.json({ ok: true, durableObject: 'HeliosOrchestratorDO' });
		}
		if (request.method === 'GET' && url.pathname === '/graph') {
			const graph = this.engine.getGraph();
			if (!graph) return Response.json({ error: 'Graph not initialized' }, { status: 404 });
			return Response.json({ graph });
		}
		return Response.json({ error: 'Not Found' }, { status: 404 });
	}
}
