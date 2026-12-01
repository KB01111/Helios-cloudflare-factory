import {
	TASK_STATES,
	VerificationEvidenceSchema,
	type TaskNode,
	type TaskState,
	type VerificationCheckType,
	type VerificationEvidence,
	type WorkflowEvent,
	type WorkflowEventActorType,
} from '../../../shared/helios/orchestration';

/**
 * Helios Deterministic 11-State Task State Machine
 *
 * Enforces legal state transitions across all 11 task states, emits immutable
 * `WorkflowEvent` audit trail entries, enforces bounded retry budgets, and
 * STRICTLY BLOCKS transition to `COMPLETED` unless authentic, passing
 * `VerificationEvidence` (build/typecheck/lint/test/review/security) is attached.
 */

export const LEGAL_TASK_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
	DRAFT: ['READY', 'CANCELLED'],
	READY: [
		'QUEUED',
		'RUNNING',
		'WAITING_FOR_QUOTA',
		'WAITING_FOR_COMPUTE',
		'WAITING_FOR_APPROVAL',
		'CANCELLED',
	],
	QUEUED: [
		'RUNNING',
		'WAITING_FOR_QUOTA',
		'WAITING_FOR_COMPUTE',
		'WAITING_FOR_APPROVAL',
		'FAILED',
		'CANCELLED',
	],
	RUNNING: [
		'WAITING_FOR_QUOTA',
		'WAITING_FOR_COMPUTE',
		'WAITING_FOR_APPROVAL',
		'VERIFYING',
		'FAILED',
		'CANCELLED',
	],
	WAITING_FOR_QUOTA: ['READY', 'QUEUED', 'RUNNING', 'FAILED', 'CANCELLED'],
	WAITING_FOR_COMPUTE: ['READY', 'QUEUED', 'RUNNING', 'FAILED', 'CANCELLED'],
	WAITING_FOR_APPROVAL: ['READY', 'QUEUED', 'RUNNING', 'VERIFYING', 'FAILED', 'CANCELLED'],
	VERIFYING: ['COMPLETED', 'RUNNING', 'WAITING_FOR_APPROVAL', 'FAILED', 'CANCELLED'],
	FAILED: ['READY', 'QUEUED', 'CANCELLED'],
	COMPLETED: [],
	CANCELLED: [],
} as const;

export const TERMINAL_TASK_STATES: readonly TaskState[] = ['COMPLETED', 'CANCELLED'] as const;

export const SUSPENDED_TASK_STATES: readonly TaskState[] = [
	'WAITING_FOR_QUOTA',
	'WAITING_FOR_COMPUTE',
	'WAITING_FOR_APPROVAL',
] as const;

export type TaskTransitionErrorCode =
	| 'INVALID_TRANSITION'
	| 'MISSING_VERIFICATION_EVIDENCE'
	| 'INVALID_VERIFICATION_EVIDENCE'
	| 'RETRY_BUDGET_EXCEEDED'
	| 'MISSING_WAITING_REASON';

export class TaskTransitionError extends Error {
	readonly code: TaskTransitionErrorCode;
	readonly taskId: string;
	readonly fromState: TaskState;
	readonly toState: TaskState;
	readonly details: string[];

	constructor(params: {
		code: TaskTransitionErrorCode;
		taskId: string;
		fromState: TaskState;
		toState: TaskState;
		message: string;
		details?: string[];
	}) {
		super(params.message);
		this.name = 'TaskTransitionError';
		this.code = params.code;
		this.taskId = params.taskId;
		this.fromState = params.fromState;
		this.toState = params.toState;
		this.details = params.details ?? [];
	}
}

export interface VerificationEvidenceValidationResult {
	valid: boolean;
	errors: string[];
	passedChecks: VerificationCheckType[];
}

const COMMAND_EXIT_CODE_CHECKS = new Set<VerificationCheckType>(['build', 'typecheck', 'lint', 'test']);
const FINDING_GATED_CHECKS = new Set<VerificationCheckType>(['review', 'security']);

/**
 * Strictly validates `VerificationEvidence` before allowing a task to transition
 * into `COMPLETED`. Rejects missing, unexecuted (`not_run`/`skipped`/`blocked`),
 * failed, empty-summary, or finding-blocked evidence.
 */
export function validateVerificationEvidenceForCompletion(
	evidence: VerificationEvidence | undefined,
): VerificationEvidenceValidationResult {
	if (!evidence) {
		return {
			valid: false,
			errors: ['VerificationEvidence is required before transitioning to COMPLETED.'],
			passedChecks: [],
		};
	}

	const parsed = VerificationEvidenceSchema.safeParse(evidence);
	if (!parsed.success) {
		return {
			valid: false,
			errors: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
			passedChecks: [],
		};
	}

	const validEvidence = parsed.data;
	const errors: string[] = [];
	const passedChecks: VerificationCheckType[] = [];

	if (validEvidence.requiredChecks.length === 0) {
		errors.push('VerificationEvidence.requiredChecks must include at least one verification check.');
	}

	if (!validEvidence.allRequiredPassed) {
		errors.push('VerificationEvidence.allRequiredPassed must be true.');
	}

	for (const checkType of validEvidence.requiredChecks) {
		const check = validEvidence[checkType];
		if (!check) {
			errors.push(`Missing required verification check "${checkType}".`);
			continue;
		}
		if (check.status !== 'passed') {
			errors.push(
				`Required check "${checkType}" has status "${check.status}" (must be "passed").`,
			);
			continue;
		}
		if (!check.summary || check.summary.trim().length === 0) {
			errors.push(`Required check "${checkType}" must include a non-empty verification summary.`);
		}
		if (!check.verifiedAt || check.verifiedAt.trim().length === 0) {
			errors.push(`Required check "${checkType}" must include a verifiedAt timestamp.`);
		}
		if (COMMAND_EXIT_CODE_CHECKS.has(checkType) && check.exitCode !== undefined && check.exitCode !== 0) {
			errors.push(`Required check "${checkType}" exited with non-zero code ${check.exitCode}.`);
		}
		if (checkType === 'test' && check.failedCount !== undefined && check.failedCount > 0) {
			errors.push(`Required test check reported ${check.failedCount} failing test(s).`);
		}
		if (FINDING_GATED_CHECKS.has(checkType)) {
			if (check.criticalFindingsCount > 0) {
				errors.push(
					`Required "${checkType}" check has ${check.criticalFindingsCount} unresolved critical finding(s).`,
				);
			}
			if (check.highFindingsCount > 0) {
				errors.push(
					`Required "${checkType}" check has ${check.highFindingsCount} unresolved high finding(s).`,
				);
			}
		}

		if (errors.length === 0 || check.status === 'passed') {
			passedChecks.push(checkType);
		}
	}

	return {
		valid: errors.length === 0,
		errors,
		passedChecks,
	};
}

export function isLegalTaskTransition(fromState: TaskState, toState: TaskState): boolean {
	const allowed = LEGAL_TASK_TRANSITIONS[fromState];
	return allowed.includes(toState);
}

export function getAllTaskStates(): readonly TaskState[] {
	return TASK_STATES;
}

export interface TaskTransitionContext {
	actorType: WorkflowEventActorType;
	actorId?: string;
	eventType?: string;
	reason?: string;
	waitingReason?: string;
	resumeAfter?: string;
	errorMessage?: string;
	verificationEvidence?: VerificationEvidence;
	outputPayload?: Record<string, unknown>;
	workflowInstanceId?: string;
	sessionId?: string;
	eventId?: string;
	nowIso?: string;
	payload?: Record<string, unknown>;
}

export interface TaskTransitionResult {
	task: TaskNode;
	event: WorkflowEvent;
}

let transitionEventSeq = 0;

export function transitionTaskState(
	task: TaskNode,
	toState: TaskState,
	context: TaskTransitionContext,
): TaskTransitionResult {
	const fromState = task.state;
	const nowIso = context.nowIso ?? new Date().toISOString();

	if (!isLegalTaskTransition(fromState, toState)) {
		throw new TaskTransitionError({
			code: 'INVALID_TRANSITION',
			taskId: task.id,
			fromState,
			toState,
			message: `Illegal task state transition for "${task.id}": ${fromState} -> ${toState}.`,
		});
	}

	// Enforce bounded retries when re-entering READY/QUEUED from FAILED
	let nextRetryCount = task.retryCount;
	if (fromState === 'FAILED' && (toState === 'READY' || toState === 'QUEUED')) {
		if (task.retryCount >= task.maxRetries) {
			throw new TaskTransitionError({
				code: 'RETRY_BUDGET_EXCEEDED',
				taskId: task.id,
				fromState,
				toState,
				message: `Task "${task.id}" exhausted its retry budget (${task.retryCount}/${task.maxRetries}).`,
			});
		}
		nextRetryCount = task.retryCount + 1;
	}

	// Enforce waiting reason when suspending
	if (SUSPENDED_TASK_STATES.includes(toState)) {
		const effectiveWaitingReason = context.waitingReason ?? context.reason;
		if (!effectiveWaitingReason || effectiveWaitingReason.trim().length === 0) {
			throw new TaskTransitionError({
				code: 'MISSING_WAITING_REASON',
				taskId: task.id,
				fromState,
				toState,
				message: `Transition to ${toState} requires a non-empty waitingReason.`,
			});
		}
	}

	// Strictly enforce real VerificationEvidence before COMPLETED
	const effectiveEvidence = context.verificationEvidence ?? task.verificationEvidence;
	if (toState === 'COMPLETED') {
		const validation = validateVerificationEvidenceForCompletion(effectiveEvidence);
		if (!validation.valid) {
			throw new TaskTransitionError({
				code: effectiveEvidence ? 'INVALID_VERIFICATION_EVIDENCE' : 'MISSING_VERIFICATION_EVIDENCE',
				taskId: task.id,
				fromState,
				toState,
				message: `Blocked transition of task "${task.id}" to COMPLETED: ${validation.errors.join(' ')}`,
				details: validation.errors,
			});
		}
	}

	const isSuspended = SUSPENDED_TASK_STATES.includes(toState);
	const updatedTask: TaskNode = {
		...task,
		state: toState,
		retryCount: nextRetryCount,
		verificationEvidence: effectiveEvidence,
		outputPayload: context.outputPayload ?? task.outputPayload,
		waitingReason: isSuspended ? (context.waitingReason ?? context.reason) : undefined,
		resumeAfter: isSuspended ? context.resumeAfter : undefined,
		errorMessage:
			toState === 'FAILED' || toState === 'CANCELLED'
				? (context.errorMessage ?? context.reason ?? task.errorMessage)
				: toState === 'RUNNING' || toState === 'READY' || toState === 'COMPLETED'
					? undefined
					: task.errorMessage,
		startedAt: toState === 'RUNNING' ? (task.startedAt ?? nowIso) : task.startedAt,
		completedAt: TERMINAL_TASK_STATES.includes(toState) ? nowIso : task.completedAt,
		updatedAt: nowIso,
	};

	const event: WorkflowEvent = {
		id:
			context.eventId ??
			`wfevt_${Date.now().toString(36)}_${(++transitionEventSeq).toString(36)}`,
		projectId: task.projectId,
		userId: task.userId,
		taskId: task.id,
		sessionId: context.sessionId,
		workflowInstanceId: context.workflowInstanceId,
		eventType: context.eventType ?? `task.${toState.toLowerCase()}`,
		actorType: context.actorType,
		actorId: context.actorId,
		fromState,
		toState,
		payload: {
			...(context.reason ? { reason: context.reason } : {}),
			...(context.waitingReason ? { waitingReason: context.waitingReason } : {}),
			...(context.resumeAfter ? { resumeAfter: context.resumeAfter } : {}),
			...(context.errorMessage ? { errorMessage: context.errorMessage } : {}),
			...(context.payload ?? {}),
		},
		createdAt: nowIso,
	};

	return { task: updatedTask, event };
}
