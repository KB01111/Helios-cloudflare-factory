import { describe, expect, it } from 'vitest';
import {
	SDLC_STAGES,
	TASK_STATES,
	type TaskDependency,
	type TaskGraph,
	type TaskNode,
	type TaskState,
	type VerificationEvidence,
} from '../../../shared/helios/orchestration';
import {
	AUTOMATED_SDLC_PIPELINE_STAGES,
	DagCycleError,
	InMemoryOrchestratorStorage,
	LEGAL_TASK_TRANSITIONS,
	OrchestratorEngine,
	SdlcPipelineRunner,
	TaskDagScheduler,
	TaskTransitionError,
	isLegalTaskTransition,
	transitionTaskState,
	validateVerificationEvidenceForCompletion,
	type SdlcStageExecutionInput,
	type SdlcStageExecutionOutput,
} from '../orchestration';

const BASE_TIME = '2026-12-01T12:00:00.000Z';

function makeTask(id: string, overrides: Partial<TaskNode> = {}): TaskNode {
	return {
		id,
		projectId: 'proj_1',
		userId: 'user_1',
		title: `Task ${id}`,
		description: `Description for ${id}`,
		sdlcStage: 'implementation',
		state: 'DRAFT',
		priority: 50,
		inputPayload: {},
		retryCount: 0,
		maxRetries: 2,
		tokensUsed: 0,
		createdAt: BASE_TIME,
		updatedAt: BASE_TIME,
		...overrides,
	};
}

function makeDep(
	taskId: string,
	dependsOnTaskId: string,
	dependencyType: TaskDependency['dependencyType'] = 'finish_to_start',
): TaskDependency {
	return {
		id: `dep_${dependsOnTaskId}_to_${taskId}`,
		projectId: 'proj_1',
		taskId,
		dependsOnTaskId,
		dependencyType,
		createdAt: BASE_TIME,
	};
}

function makeValidEvidence(overrides: Partial<VerificationEvidence> = {}): VerificationEvidence {
	return {
		build: {
			checkType: 'build',
			status: 'passed',
			summary: 'vite build succeeded cleanly',
			command: 'bun run build',
			exitCode: 0,
			durationMs: 1200,
			criticalFindingsCount: 0,
			highFindingsCount: 0,
			verifiedAt: BASE_TIME,
		},
		typecheck: {
			checkType: 'typecheck',
			status: 'passed',
			summary: 'tsc -b exited 0',
			command: 'bun run typecheck',
			exitCode: 0,
			durationMs: 900,
			criticalFindingsCount: 0,
			highFindingsCount: 0,
			verifiedAt: BASE_TIME,
		},
		lint: {
			checkType: 'lint',
			status: 'passed',
			summary: 'eslint passed with 0 errors',
			command: 'bun run lint',
			exitCode: 0,
			durationMs: 400,
			criticalFindingsCount: 0,
			highFindingsCount: 0,
			verifiedAt: BASE_TIME,
		},
		test: {
			checkType: 'test',
			status: 'passed',
			summary: '24/24 tests passed',
			command: 'bunx vitest run',
			exitCode: 0,
			totalCount: 24,
			passedCount: 24,
			failedCount: 0,
			durationMs: 1500,
			criticalFindingsCount: 0,
			highFindingsCount: 0,
			verifiedAt: BASE_TIME,
		},
		review: {
			checkType: 'review',
			status: 'passed',
			summary: 'Independent code_reviewer approved diff',
			criticalFindingsCount: 0,
			highFindingsCount: 0,
			verifiedAt: BASE_TIME,
		},
		security: {
			checkType: 'security',
			status: 'passed',
			summary: 'Zero critical/high security findings',
			criticalFindingsCount: 0,
			highFindingsCount: 0,
			verifiedAt: BASE_TIME,
		},
		requiredChecks: ['build', 'typecheck', 'lint', 'test', 'review', 'security'],
		allRequiredPassed: true,
		evidenceHash: 'sha256-real-evidence',
		verifiedAt: BASE_TIME,
		...overrides,
	};
}

describe('Helios Deterministic Task DAG Scheduler', () => {
	const scheduler = new TaskDagScheduler();

	it('rejects directed cycles and self-loops deterministically', () => {
		const nodes = [makeTask('A'), makeTask('B'), makeTask('C')];
		const cyclicDeps = [makeDep('B', 'A'), makeDep('C', 'B'), makeDep('A', 'C')];

		const validation = scheduler.validateGraph(nodes, cyclicDeps);
		expect(validation.valid).toBe(false);
		expect(validation.cycles.length).toBeGreaterThan(0);
		expect(() => scheduler.assertAcyclic(nodes, cyclicDeps)).toThrow(DagCycleError);

		const selfLoopDeps = [makeDep('A', 'A')];
		const selfValidation = scheduler.validateGraph(nodes, selfLoopDeps);
		expect(selfValidation.valid).toBe(false);
		expect(selfValidation.selfLoops).toEqual(['A']);
		expect(() => scheduler.assertAcyclic(nodes, selfLoopDeps)).toThrow(DagCycleError);
	});

	it('computes parallel topological waves ordered deterministically by priority', () => {
		const nodes = [
			makeTask('spec', { priority: 90 }),
			makeTask('db', { priority: 80 }),
			makeTask('ui', { priority: 70 }),
			makeTask('api', { priority: 85 }),
			makeTask('qa', { priority: 60 }),
		];
		const deps = [
			makeDep('db', 'spec'),
			makeDep('ui', 'spec'),
			makeDep('api', 'db'),
			makeDep('qa', 'api'),
			makeDep('qa', 'ui'),
		];

		const waves = scheduler.computeTopologicalWaves(nodes, deps);
		expect(waves.map((w) => w.taskIds)).toEqual([
			['spec'],
			['db', 'ui'],
			['api'],
			['qa'],
		]);
	});

	it('selects runnable READY tasks respecting dependencies, priority, and maxConcurrent cap', () => {
		const nodes = [
			makeTask('t1', { state: 'COMPLETED', priority: 90 }),
			makeTask('t2', { state: 'READY', priority: 40 }),
			makeTask('t3', { state: 'READY', priority: 95 }),
			makeTask('t4', { state: 'READY', priority: 80 }),
			makeTask('t5', { state: 'READY', priority: 100 }),
		];
		const deps = [
			makeDep('t2', 't1'),
			makeDep('t3', 't1'),
			makeDep('t4', 't1'),
			makeDep('t5', 't3'), // blocked on t3
		];

		const runnable = scheduler.getRunnableTasks(nodes, deps, { maxConcurrent: 2 });
		expect(runnable.map((t) => t.id)).toEqual(['t3', 't4']);
	});

	it('propagates failure and cancellation deterministically to blocking downstream tasks only', () => {
		const nodes = [
			makeTask('root', { state: 'FAILED' }),
			makeTask('child_blocking', { state: 'DRAFT' }),
			makeTask('grandchild', { state: 'DRAFT' }),
			makeTask('child_soft', { state: 'READY' }),
		];
		const deps = [
			makeDep('child_blocking', 'root', 'finish_to_start'),
			makeDep('grandchild', 'child_blocking', 'artifact_handoff'),
			makeDep('child_soft', 'root', 'soft_context'),
		];

		const plan = scheduler.propagateFailure(nodes, deps, 'root', 'Build crashed');
		expect(plan.affectedTaskIds).toEqual(['child_blocking', 'grandchild']);
		expect(plan.affectedTaskIds).not.toContain('child_soft');
	});
});

describe('Helios 11-State Deterministic Task State Machine', () => {
	it('defines transition rules for all 11 canonical task states', () => {
		expect(TASK_STATES).toHaveLength(11);
		for (const state of TASK_STATES) {
			expect(LEGAL_TASK_TRANSITIONS[state]).toBeDefined();
		}
		expect(isLegalTaskTransition('COMPLETED', 'RUNNING')).toBe(false);
		expect(isLegalTaskTransition('CANCELLED', 'READY')).toBe(false);
		// RUNNING cannot bypass VERIFYING straight into COMPLETED
		expect(isLegalTaskTransition('RUNNING', 'COMPLETED')).toBe(false);
	});

	it('walks through all 11 task states with audit trail events', () => {
		let task = makeTask('walk', { state: 'DRAFT', maxRetries: 2 });
		const visited = new Set<TaskState>([task.state]);

		const step = (to: TaskState, extra: Parameters<typeof transitionTaskState>[2]) => {
			const res = transitionTaskState(task, to, extra);
			expect(res.event.fromState).toBe(task.state);
			expect(res.event.toState).toBe(to);
			task = res.task;
			visited.add(task.state);
		};

		step('READY', { actorType: 'scheduler' });
		step('QUEUED', { actorType: 'scheduler' });
		step('RUNNING', { actorType: 'agent', actorId: 'builtin:backend_engineer' });
		step('WAITING_FOR_QUOTA', { actorType: 'system', waitingReason: 'Groq 429 cooldown' });
		step('RUNNING', { actorType: 'scheduler', reason: 'Quota restored' });
		step('WAITING_FOR_COMPUTE', { actorType: 'system', waitingReason: 'Modal slot busy' });
		step('RUNNING', { actorType: 'scheduler', reason: 'Sandbox ready' });
		step('WAITING_FOR_APPROVAL', { actorType: 'agent', waitingReason: 'Needs deploy approval' });
		step('FAILED', { actorType: 'system', errorMessage: 'Transient error' });
		expect(task.retryCount).toBe(0);
		step('READY', { actorType: 'scheduler', reason: 'Retry 1' });
		expect(task.retryCount).toBe(1);
		step('RUNNING', { actorType: 'agent' });
		step('VERIFYING', { actorType: 'system' });
		step('COMPLETED', {
			actorType: 'system',
			verificationEvidence: makeValidEvidence(),
		});

		// Also verify CANCELLED transition from another task
		const cancelRes = transitionTaskState(makeTask('to_cancel', { state: 'DRAFT' }), 'CANCELLED', {
			actorType: 'user',
			reason: 'User aborted',
		});
		visited.add(cancelRes.task.state);

		expect(visited.size).toBe(11);
		for (const state of TASK_STATES) {
			expect(visited.has(state)).toBe(true);
		}
	});

	it('strictly blocks transition to COMPLETED without authentic passing VerificationEvidence', () => {
		const verifyingTask = makeTask('verify_gate', { state: 'VERIFYING' });

		// 1. Missing evidence
		expect(() =>
			transitionTaskState(verifyingTask, 'COMPLETED', { actorType: 'system' }),
		).toThrow(TaskTransitionError);

		// 2. Evidence with a check still `not_run`
		const notRunEvidence = makeValidEvidence({
			test: {
				checkType: 'test',
				status: 'not_run',
				summary: 'Tests were not executed',
				criticalFindingsCount: 0,
				highFindingsCount: 0,
				verifiedAt: BASE_TIME,
			},
		});
		expect(validateVerificationEvidenceForCompletion(notRunEvidence).valid).toBe(false);
		expect(() =>
			transitionTaskState(verifyingTask, 'COMPLETED', {
				actorType: 'system',
				verificationEvidence: notRunEvidence,
			}),
		).toThrow(TaskTransitionError);

		// 3. Evidence with unresolved high/critical review finding
		const findingBlockedEvidence = makeValidEvidence({
			review: {
				checkType: 'review',
				status: 'passed',
				summary: 'Reviewed',
				criticalFindingsCount: 1,
				highFindingsCount: 0,
				verifiedAt: BASE_TIME,
			},
		});
		expect(validateVerificationEvidenceForCompletion(findingBlockedEvidence).valid).toBe(false);

		// 4. Evidence with non-zero build exitCode
		const nonZeroBuild = makeValidEvidence({
			build: {
				checkType: 'build',
				status: 'passed',
				summary: 'Failed build',
				exitCode: 1,
				criticalFindingsCount: 0,
				highFindingsCount: 0,
				verifiedAt: BASE_TIME,
			},
		});
		expect(validateVerificationEvidenceForCompletion(nonZeroBuild).valid).toBe(false);

		// 5. Authentic passing evidence succeeds
		const completed = transitionTaskState(verifyingTask, 'COMPLETED', {
			actorType: 'system',
			verificationEvidence: makeValidEvidence(),
		});
		expect(completed.task.state).toBe('COMPLETED');
		expect(completed.task.completedAt).toBeDefined();
	});
});

describe('Helios OrchestratorEngine (Idempotency, Suspension, Approvals & Propagation)', () => {
	function createGraph(): TaskGraph {
		return {
			projectId: 'proj_orch',
			userId: 'user_1',
			version: 1,
			nodes: [
				makeTask('t_impl', { sdlcStage: 'implementation', priority: 90 }),
				makeTask('t_review', { sdlcStage: 'code_review', priority: 80 }),
				makeTask('t_deploy', { sdlcStage: 'deployment', priority: 70 }),
			],
			dependencies: [
				makeDep('t_review', 't_impl'),
				makeDep('t_deploy', 't_review'),
			],
			currentStage: 'implementation',
			overallStatus: 'idle',
			updatedAt: BASE_TIME,
		};
	}

	it('enforces duplicate event idempotency via processed_events', async () => {
		const storage = new InMemoryOrchestratorStorage();
		const engine = new OrchestratorEngine({ storage });
		engine.initializeGraph(createGraph());

		const first = await engine.processEvent('evt_dup_1', {
			type: 'task_transition',
			taskId: 't_impl',
			toState: 'RUNNING',
			actorType: 'agent',
			actorId: 'builtin:backend_engineer',
		});
		expect(first.duplicate).toBe(false);
		expect(first.applied).toBe(true);
		expect(engine.getTask('t_impl')?.state).toBe('RUNNING');

		// Replay identical eventId: must be a no-op returning duplicate: true
		const replay = await engine.processEvent('evt_dup_1', {
			type: 'task_transition',
			taskId: 't_impl',
			toState: 'RUNNING',
			actorType: 'agent',
			actorId: 'builtin:backend_engineer',
		});
		expect(replay.duplicate).toBe(true);
		expect(replay.applied).toBe(false);

		// Audit log should only record initialization READY + 1 RUNNING transition
		const implEvents = engine
			.listAuditEvents()
			.filter((e) => e.taskId === 't_impl' && e.toState === 'RUNNING');
		expect(implEvents).toHaveLength(1);
	});

	it('handles WAITING_FOR_QUOTA suspension, alarm scheduling, and safe resumption', async () => {
		let scheduledAlarmAt: number | null = null;
		let currentTimeMs = Date.parse('2026-12-01T12:00:00.000Z');
		const storage = new InMemoryOrchestratorStorage();
		const engine = new OrchestratorEngine({
			storage,
			now: () => new Date(currentTimeMs),
			scheduleAlarm: (ts) => {
				scheduledAlarmAt = ts;
			},
		});
		engine.initializeGraph(createGraph());
		engine.scheduleRunnableTasks({ transitionTo: 'RUNNING' });
		expect(engine.listReservations({ taskId: 't_impl', status: 'active' })).toHaveLength(1);

		const resumeAfter = '2026-12-01T12:05:00.000Z';
		const suspended = await engine.suspendTaskForQuota(
			't_impl',
			'Workers AI 10,000 Neurons/day cap reached',
			resumeAfter,
		);
		expect(suspended.state).toBe('WAITING_FOR_QUOTA');
		expect(suspended.waitingReason).toContain('Neurons');
		expect(scheduledAlarmAt).toBe(Date.parse(resumeAfter));
		// Active concurrency reservations released on suspension
		expect(engine.listReservations({ taskId: 't_impl', status: 'active' })).toHaveLength(0);

		// Before resumeAfter: must remain suspended
		currentTimeMs = Date.parse('2026-12-01T12:02:00.000Z');
		expect(engine.resumeEligibleSuspendedTasks()).toHaveLength(0);
		expect(engine.getTask('t_impl')?.state).toBe('WAITING_FOR_QUOTA');

		// At resumeAfter: safely resumes to READY
		currentTimeMs = Date.parse('2026-12-01T12:05:00.000Z');
		const resumed = engine.resumeEligibleSuspendedTasks();
		expect(resumed.map((t) => t.id)).toEqual(['t_impl']);
		expect(engine.getTask('t_impl')?.state).toBe('READY');
	});

	it('handles WAITING_FOR_APPROVAL pause, human approval resume, and rejection propagation', () => {
		const storage = new InMemoryOrchestratorStorage();
		const engine = new OrchestratorEngine({ storage });
		engine.initializeGraph(createGraph());
		engine.scheduleRunnableTasks({ transitionTo: 'RUNNING' });

		const { approval, task } = engine.requestApproval({
			taskId: 't_impl',
			actionType: 'deploy_production',
			title: 'Approve wrangler free deploy',
			description: 'Deploy to workers.dev',
			requestedBy: 'builtin:devops_engineer',
			riskLevel: 'high',
		});
		expect(task.state).toBe('WAITING_FOR_APPROVAL');
		expect(approval.status).toBe('pending');

		const approved = engine.resolveApproval(approval.id, 'approved', 'user_1', 'LGTM');
		expect(approved.approval.status).toBe('approved');
		expect(approved.task?.state).toBe('READY');

		// Now test rejection propagation
		const req2 = engine.requestApproval({
			taskId: 't_impl',
			actionType: 'merge_pr',
			title: 'Approve PR merge',
			description: 'Merge branch',
			requestedBy: 'builtin:devops_engineer',
		});
		const rejected = engine.resolveApproval(req2.approval.id, 'rejected', 'user_1', 'Needs fixes');
		expect(rejected.approval.status).toBe('rejected');
		expect(engine.getTask('t_impl')?.state).toBe('CANCELLED');
		expect(engine.getTask('t_review')?.state).toBe('CANCELLED');
		expect(engine.getTask('t_deploy')?.state).toBe('CANCELLED');
	});

	it('promotes downstream DAG tasks upon verified completion and blocks unverified completion', async () => {
		const storage = new InMemoryOrchestratorStorage();
		const engine = new OrchestratorEngine({ storage });
		engine.initializeGraph(createGraph());

		await engine.processEvent('e1', {
			type: 'task_transition',
			taskId: 't_impl',
			toState: 'RUNNING',
			actorType: 'agent',
		});
		await engine.processEvent('e2', {
			type: 'task_transition',
			taskId: 't_impl',
			toState: 'VERIFYING',
			actorType: 'system',
		});

		// Reject unverified completion
		const badEvidence = makeValidEvidence({ allRequiredPassed: false });
		expect(() => engine.completeTask('t_impl', badEvidence)).toThrow(TaskTransitionError);

		// Valid verification evidence completes t_impl and promotes t_review -> READY
		const completed = engine.completeTask('t_impl', makeValidEvidence(), { pr: 42 });
		expect(completed.completedTask.state).toBe('COMPLETED');
		expect(completed.promotedTaskIds).toEqual(['t_review']);
		expect(engine.getTask('t_review')?.state).toBe('READY');
		expect(engine.getTask('t_deploy')?.state).toBe('DRAFT');
	});
});

describe('Helios 19-Stage Automated SDLC Pipeline Runner', () => {
	it('covers all 19 SDLC stages with 1-to-1 alignment to shared SDLC_STAGES', () => {
		expect(AUTOMATED_SDLC_PIPELINE_STAGES).toHaveLength(19);
		const contractStages = new Set(AUTOMATED_SDLC_PIPELINE_STAGES.map((s) => s.contractStage));
		expect(contractStages.size).toBe(19);
		for (const stage of SDLC_STAGES) {
			expect(contractStages.has(stage)).toBe(true);
		}
	});

	it('runs all 19 stages end-to-end with bounded defect repair, independent review, approval, and real evidence', async () => {
		let lintAttempts = 0;

		const runner = new SdlcPipelineRunner({
			async executeStage(input: SdlcStageExecutionInput): Promise<SdlcStageExecutionOutput> {
				switch (input.stage.stageKey) {
					case 'implementation':
						return {
							passed: true,
							summary: 'Implemented feature',
							implementerAgentId: 'builtin:backend_engineer',
						};
					case 'lint_tests':
						lintAttempts += 1;
						if (lintAttempts === 1) {
							return {
								passed: false,
								summary: '1 unit test failed on initial attempt',
								errorMessage: 'Expected 200 received 500',
							};
						}
						return {
							passed: true,
							summary: 'Lint and all tests passed after repair',
						};
					case 'independent_code_review':
						return {
							passed: true,
							summary: 'Independent reviewer approved diff',
							reviewerAgentId: 'builtin:code_reviewer',
						};
					case 'security_verification':
						return {
							passed: true,
							summary: 'Security verification clean',
							verificationEvidence: makeValidEvidence(),
						};
					case 'human_approval':
						return {
							passed: true,
							summary: 'Human approved deployment',
							approvalGranted: true,
							approvalId: 'appr_human_1',
							decidedBy: 'user_1',
						};
					default:
						return {
							passed: true,
							summary: `Passed ${input.stage.stageKey}`,
						};
				}
			},
		});

		const report = await runner.run({
			projectId: 'proj_sdlc',
			userId: 'user_1',
			taskId: 'task_sdlc_1',
			maxRepairAttempts: 3,
		});

		expect(report.status).toBe('completed');
		expect(report.totalStages).toBe(19);
		expect(report.completedStageCount).toBe(19);
		expect(report.repairIterationsUsed).toBe(1);
		expect(report.independentReviewVerified).toBe(true);
		expect(report.approvalGranted).toBe(true);
		expect(report.approvalId).toBe('appr_human_1');
	});

	it('rejects self-review when reviewerAgentId equals implementerAgentId', async () => {
		const runner = new SdlcPipelineRunner({
			async executeStage(input: SdlcStageExecutionInput): Promise<SdlcStageExecutionOutput> {
				if (input.stage.stageKey === 'implementation') {
					return {
						passed: true,
						summary: 'Implemented',
						implementerAgentId: 'builtin:backend_engineer',
					};
				}
				if (input.stage.stageKey === 'independent_code_review') {
					return {
						passed: true,
						summary: 'Self-reviewed',
						reviewerAgentId: 'builtin:backend_engineer', // VIOLATION!
					};
				}
				return { passed: true, summary: 'ok' };
			},
		});

		const report = await runner.run({
			projectId: 'proj_sdlc',
			userId: 'user_1',
			taskId: 'task_self_review',
		});

		expect(report.status).toBe('failed');
		expect(report.independentReviewVerified).toBe(false);
		expect(report.failureReason).toContain('cannot review its own implementation');
	});

	it('fails cleanly when bounded defect repair budget is exhausted', async () => {
		const runner = new SdlcPipelineRunner({
			async executeStage(input: SdlcStageExecutionInput): Promise<SdlcStageExecutionOutput> {
				if (input.stage.stageKey === 'implementation') {
					return {
						passed: true,
						summary: 'Implemented',
						implementerAgentId: 'builtin:backend_engineer',
					};
				}
				if (input.stage.stageKey === 'compile_typecheck') {
					return {
						passed: false,
						summary: 'Type error persists',
						errorMessage: 'TS2322 persistent error',
					};
				}
				return { passed: true, summary: 'ok' };
			},
		});

		const report = await runner.run({
			projectId: 'proj_sdlc',
			userId: 'user_1',
			taskId: 'task_budget_exhausted',
			maxRepairAttempts: 2,
		});

		expect(report.status).toBe('failed');
		expect(report.repairIterationsUsed).toBe(2);
		expect(report.failureReason).toContain('Bounded defect repair budget (2) exhausted');
	});
});
