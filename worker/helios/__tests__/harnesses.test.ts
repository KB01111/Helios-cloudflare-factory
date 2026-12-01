import { describe, expect, it } from 'vitest';
import { BUILT_IN_AGENT_ROLES } from '../../../shared/helios/agents';
import type {
	CommandExecutionRequest,
	CommandExecutionResult,
} from '../../../shared/helios/execution';
import type {
	InferenceRequest,
	InferenceResponse,
} from '../../../shared/helios/intelligence';
import {
	AgentOrgRegistry,
	BUILT_IN_AGENT_DEFINITIONS,
	BUILT_IN_TEAM_TEMPLATES,
	IndependentReviewerViolationError,
	assertIndependentReviewer,
	getBuiltInAgentDefinition,
} from '../org';
import {
	CloudflareThinkHarness,
	HarnessQuotaExhaustedError,
	HarnessRuntimeRestrictionError,
	InMemoryPiStorage,
	OpenCodeSandboxHarness,
	PiDurableHarness,
	PiSessionEngine,
	buildOpenCodeConfig,
	buildThinkAgentBridgeConfig,
	type InferenceDelegate,
	type SandboxDelegate,
	type ToolExecutorDelegate,
} from '../harnesses';

function makeInferenceResponse(
	request: InferenceRequest,
	overrides: Partial<InferenceResponse> = {},
): InferenceResponse {
	return {
		id: `resp_${request.requestId}`,
		requestId: request.requestId,
		providerId: 'groq',
		modelId: 'openai/gpt-oss-120b',
		content: 'Step executed cleanly.',
		finishReason: 'stop',
		usage: {
			promptTokens: 120,
			completionTokens: 80,
			totalTokens: 200,
			source: 'live_provider_reported',
		},
		latencyMs: 140,
		fallbackCount: 0,
		createdAt: '2026-12-01T12:00:00.000Z',
		...overrides,
	};
}

describe('Helios Agent Organization, Roles & Independent Reviewer Enforcement', () => {
	it('defines all 12 built-in software engineering roles and 4 reusable team templates', () => {
		expect(BUILT_IN_AGENT_DEFINITIONS).toHaveLength(12);
		const roleIds = new Set(BUILT_IN_AGENT_DEFINITIONS.map((d) => d.roleId));
		for (const role of BUILT_IN_AGENT_ROLES) {
			expect(roleIds.has(role)).toBe(true);
		}
		expect(BUILT_IN_TEAM_TEMPLATES.map((t) => t.name)).toEqual([
			'Full-Stack Web Factory',
			'Cloudflare Worker API Squad',
			'Security & Code Review Audit',
			'iOS Spec & CI Pipeline',
		]);
		expect(getBuiltInAgentDefinition('frontend_engineer').harnessPreference).toBe('cloudflare_think');
		expect(getBuiltInAgentDefinition('backend_engineer').harnessPreference).toBe('pi_durable');
		expect(getBuiltInAgentDefinition('devops_engineer').harnessPreference).toBe('opencode_sandbox');
	});

	it('selects only relevant minimal roles and guarantees an independent code_reviewer', () => {
		const registry = new AgentOrgRegistry();

		// Pure backend Worker API task should NOT instantiate frontend_engineer or ui_ux_engineer
		const apiSelection = registry.selectRelevantAgents({
			description: 'Add a Hono Worker API endpoint for quota ledger reads',
			projectType: 'cloudflare_worker',
			changedFiles: ['worker/api/routes/quota.ts'],
		});

		const selectedRoles = apiSelection.selectedAgents.map((a) => a.roleId);
		expect(selectedRoles).toContain('backend_engineer');
		expect(selectedRoles).toContain('qa_engineer');
		expect(selectedRoles).toContain('code_reviewer');
		expect(selectedRoles).not.toContain('frontend_engineer');
		expect(selectedRoles).not.toContain('ui_ux_engineer');
		expect(apiSelection.reviewerAssignment?.independenceVerified).toBe(true);
		expect(apiSelection.reviewerAssignment?.reviewer.id).not.toBe(
			apiSelection.reviewerAssignment?.implementerAgentId,
		);

		// Even if implementerAgentId is somehow `builtin:code_reviewer`, registry provisions an isolated reviewer
		const isolated = registry.selectIndependentReviewer('builtin:code_reviewer');
		expect(isolated.independenceVerified).toBe(true);
		expect(isolated.reviewer.id).not.toBe('builtin:code_reviewer');

		// Explicit assertion rejects self-review
		expect(() =>
			assertIndependentReviewer('builtin:backend_engineer', 'builtin:backend_engineer', 'code_reviewer'),
		).toThrow(IndependentReviewerViolationError);
	});
});

describe('Helios Pi Durable Runtime & Harness (`PiSessionEngine` / `PiDurableHarness`)', () => {
	it('recovers durable checkpoint state after simulated crash/interruption and enforces bounded restartLimit', async () => {
		const sharedStorage = new InMemoryPiStorage();
		let inferCount = 0;
		const inference: InferenceDelegate = {
			async infer(req) {
				inferCount += 1;
				return makeInferenceResponse(req, {
					content: `Completed step ${inferCount}`,
					finishReason: 'tool_calls',
					toolCalls: [
						{
							id: `tc_${inferCount}`,
							type: 'function',
							function: {
								name: 'read_file',
								arguments: JSON.stringify({ path: 'worker/index.ts' }),
							},
						},
					],
				});
			},
		};
		const toolExecutor: ToolExecutorDelegate = {
			async executeTool(inv) {
				return {
					toolCallId: inv.toolCallId,
					toolName: inv.toolName,
					success: true,
					output: `Read ${String(inv.parsedArguments.path)}`,
					changedFiles: ['worker/helios/example.ts'],
				};
			},
		};

		const engine1 = new PiSessionEngine({
			storage: sharedStorage,
			inference,
			toolExecutor,
		});
		const harness1 = new PiDurableHarness(engine1);

		const session = await harness1.startSession({
			sessionId: 'pi_crash_test',
			userId: 'user_1',
			projectId: 'proj_1',
			taskId: 'task_1',
			agent: getBuiltInAgentDefinition('backend_engineer'),
			initialPrompt: 'Inspect worker entrypoint',
			restartLimit: 2,
		});

		const step1 = await harness1.runStep({
			sessionId: session.id,
			operationId: 'op_step_1',
		});
		expect(step1.stepNumber).toBe(1);
		expect(step1.checkpoint?.id).toBeDefined();

		// Simulate isolate crash: instantiate brand-new engine attached to same durable storage
		const engine2 = new PiSessionEngine({
			storage: sharedStorage,
			inference,
			toolExecutor,
		});
		const recovery1 = await engine2.recoverSession(session.id);
		expect(recovery1.recovered).toBe(true);
		expect(recovery1.session.currentStep).toBe(1);
		expect(recovery1.restartCount).toBe(1);

		// Duplicate operationId after restart must replay cached result without re-running inference
		const replayStep1 = await engine2.runStep({
			sessionId: session.id,
			operationId: 'op_step_1',
		});
		expect(replayStep1.idempotentReplay).toBe(true);
		expect(inferCount).toBe(1);

		// Second recovery succeeds (restartCount === 2 === restartLimit)
		const recovery2 = await engine2.recoverSession(session.id);
		expect(recovery2.recovered).toBe(true);
		expect(recovery2.restartCount).toBe(2);

		// Third recovery exceeds bounded restartLimit (2) and fails cleanly
		const recovery3 = await engine2.recoverSession(session.id);
		expect(recovery3.recovered).toBe(false);
		expect(recovery3.session.status).toBe('failed');
		expect(recovery3.reason).toContain('restartLimit');
	});

	it('pauses on beforeTool approval gate and safely resumes after human approval', async () => {
		const storage = new InMemoryPiStorage();
		const executedTools: string[] = [];

		const inference: InferenceDelegate = {
			async infer(req) {
				return makeInferenceResponse(req, {
					content: 'Requesting deployment tool execution.',
					finishReason: 'tool_calls',
					toolCalls: [
						{
							id: 'tc_deploy_1',
							type: 'function',
							function: {
								name: 'deploy_free_target',
								arguments: JSON.stringify({ target: 'cloudflare_workers_assets' }),
							},
						},
					],
				});
			},
		};
		const toolExecutor: ToolExecutorDelegate = {
			async executeTool(inv) {
				executedTools.push(inv.toolName);
				return {
					toolCallId: inv.toolCallId,
					toolName: inv.toolName,
					success: true,
					output: 'Deployed to workers.dev',
				};
			},
		};

		const harness = new PiDurableHarness({
			storage,
			inference,
			toolExecutor,
		});

		const session = await harness.startSession({
			sessionId: 'pi_approval_test',
			userId: 'user_1',
			projectId: 'proj_1',
			taskId: 'task_deploy',
			agent: getBuiltInAgentDefinition('devops_engineer'),
			initialPrompt: 'Deploy approved build',
		});

		const paused = await harness.runStep({
			sessionId: session.id,
			operationId: 'op_deploy_1',
		});

		expect(paused.pausedForApproval).toBe(true);
		expect(paused.session.status).toBe('waiting_for_approval');
		expect(paused.pendingApproval?.id).toBeDefined();
		expect(paused.checkpoint?.pendingToolCallId).toBe('tc_deploy_1');
		// Tool MUST NOT have executed before approval
		expect(executedTools).toEqual([]);

		// Resume with approval decision executes pending tool and returns to running
		const resumed = await harness.resume({
			sessionId: session.id,
			approvalResolution: {
				approvalId: paused.pendingApproval!.id,
				approved: true,
				decidedBy: 'user_1',
				comment: 'Approved for free deploy',
			},
		});

		expect(resumed.status).toBe('running');
		expect(executedTools).toEqual(['deploy_free_target']);
	});

	it('suspends to waiting_for_quota on quota exhaustion, supports non-destructive compaction, handoff, and cancellation', async () => {
		const storage = new InMemoryPiStorage();
		let failWithQuota = true;

		const inference: InferenceDelegate = {
			async infer(req) {
				if (failWithQuota) {
					throw new HarnessQuotaExhaustedError('All free providers exhausted', {
						providerId: 'groq',
						retryAfterIso: '2026-12-01T12:10:00.000Z',
					});
				}
				return makeInferenceResponse(req, {
					content: 'Completed after quota recovery',
					finishReason: 'tool_calls',
					toolCalls: [
						{
							id: 'tc_read',
							type: 'function',
							function: { name: 'read_file', arguments: '{"path":"README.md"}' },
						},
					],
				});
			},
		};

		const harness = new PiDurableHarness({ storage, inference });
		const session = await harness.startSession({
			sessionId: 'pi_quota_test',
			userId: 'user_1',
			projectId: 'proj_1',
			taskId: 'task_q',
			agent: getBuiltInAgentDefinition('backend_engineer'),
			initialMessages: [
				{ role: 'user', content: 'Turn 1' },
				{ role: 'assistant', content: 'Ack 1' },
				{ role: 'user', content: 'Turn 2' },
				{ role: 'assistant', content: 'Ack 2' },
				{ role: 'user', content: 'Turn 3' },
				{ role: 'assistant', content: 'Ack 3' },
			],
		});

		const quotaPaused = await harness.runStep({ sessionId: session.id, operationId: 'op_q1' });
		expect(quotaPaused.pausedForQuota).toBe(true);
		expect(quotaPaused.session.status).toBe('waiting_for_quota');

		// Resume safely once quota is available
		failWithQuota = false;
		const resumed = await harness.resume({ sessionId: session.id, reason: 'Quota window reset' });
		expect(resumed.status).toBe('running');

		const step2 = await harness.runStep({ sessionId: session.id, operationId: 'op_q2' });
		expect(step2.pausedForQuota).toBe(false);
		expect(step2.stepNumber).toBe(1);

		// Non-destructive context compaction preserves archive and checkpoints
		const compacted = await harness.compactContext({
			sessionId: session.id,
			maxRetainedMessages: 2,
		});
		expect(compacted.nonDestructive).toBe(true);
		expect(compacted.archivedMessageCount).toBeGreaterThan(0);

		// Typed handoff packet to independent code_reviewer
		const packet = await harness.handoff({
			sessionId: session.id,
			toAgentId: 'builtin:code_reviewer',
			toRoleId: 'code_reviewer',
			objective: 'Review backend changes',
		});
		expect(packet.toRoleId).toBe('code_reviewer');
		expect(packet.checkpointId).toBeDefined();

		// Cancellation prevents further steps
		const cancelled = await harness.cancel(session.id, 'User stopped run');
		expect(cancelled.status).toBe('cancelled');
		await expect(
			harness.runStep({ sessionId: session.id, operationId: 'op_after_cancel' }),
		).rejects.toThrow(/cancelled/i);
	});
});

describe('Helios CloudflareThinkHarness', () => {
	it('routes 100% of inference through InferenceDelegate and builds Helios bridge config', async () => {
		const seenRequests: InferenceRequest[] = [];
		const harness = new CloudflareThinkHarness({
			inference: {
				async infer(req) {
					seenRequests.push(req);
					return makeInferenceResponse(req, { content: 'Built React dashboard component.' });
				},
			},
		});

		const feAgent = getBuiltInAgentDefinition('frontend_engineer');
		const bridge = buildThinkAgentBridgeConfig({
			userId: 'user_1',
			heliosOrigin: 'https://helios-free.example.workers.dev',
			scopedToken: 'tok_scoped_123',
			agent: feAgent,
		});
		expect(bridge.model.baseURL).toBe('https://helios-free.example.workers.dev/api/v1/openai');
		expect(bridge.model.useStoredKeys).toBe(false);

		const session = await harness.startSession({
			userId: 'user_1',
			projectId: 'proj_ui',
			agent: feAgent,
			initialPrompt: 'Create zero-cost telemetry card',
		});

		const step = await harness.runStep({ sessionId: session.id, operationId: 'think_op_1' });
		expect(seenRequests).toHaveLength(1);
		expect(seenRequests[0].agentRole).toBe('frontend_engineer');
		expect(step.assistantContent).toContain('React dashboard');
		expect(step.finished).toBe(true);
	});
});

describe('Helios OpenCodeSandboxHarness (Sandbox Config & Worker Execution Prohibition)', () => {
	it('generates opencode.json pointing at Helios /api/v1/openai with env-referenced HELIOS_SANDBOX_TOKEN', () => {
		const config = buildOpenCodeConfig({
			heliosApiBaseUrl: 'https://helios-free.example.workers.dev',
			defaultModelId: 'helios/auto-free',
			freeOnly: true,
			agentRole: 'devops_engineer',
		});

		expect(config.provider.helios.options.baseURL).toBe(
			'https://helios-free.example.workers.dev/api/v1/openai',
		);
		expect(config.provider.helios.options.apiKey).toBe('{env:HELIOS_SANDBOX_TOKEN}');
		expect(config.autoupdate).toBe(false);
		expect(config.share).toBe('disabled');
		expect(config.permission.webfetch).toBe('deny');
	});

	it('explicitly refuses running OpenCode Node CLI directly inside Cloudflare Workers', async () => {
		const tokenIssuer = () => ({
			token: 'short_lived_sandbox_token',
			expiresAt: '2026-12-01T13:00:00.000Z',
			scopes: ['inference:openai'],
		});

		// 1. Missing sandbox delegate -> refused
		const noSandboxHarness = new OpenCodeSandboxHarness({
			heliosApiBaseUrl: 'https://helios-free.example.workers.dev',
			issueSandboxToken: tokenIssuer,
		});
		await expect(
			noSandboxHarness.startSession({
				userId: 'user_1',
				projectId: 'proj_1',
				agent: getBuiltInAgentDefinition('devops_engineer'),
			}),
		).rejects.toThrow(HarnessRuntimeRestrictionError);

		// 2. Sandbox flagged as cloudflare_worker runtime -> refused
		const workerSandbox: SandboxDelegate = {
			providerId: 'modal',
			runtimeEnvironment: 'cloudflare_worker',
			async writeFile() {},
			async executeCommand(req: CommandExecutionRequest): Promise<CommandExecutionResult> {
				return {
					commandId: req.commandId,
					sandboxSessionId: req.sandboxSessionId,
					command: req.command,
					cwd: '/workspace',
					exitCode: 0,
					stdout: '',
					stderr: '',
					timedOut: false,
					truncated: false,
					durationMs: 10,
					startedAt: '2026-12-01T12:00:00.000Z',
					completedAt: '2026-12-01T12:00:00.000Z',
				};
			},
		};
		const workerHarness = new OpenCodeSandboxHarness({
			sandbox: workerSandbox,
			heliosApiBaseUrl: 'https://helios-free.example.workers.dev',
			issueSandboxToken: tokenIssuer,
		});
		await expect(
			workerHarness.startSession({
				userId: 'user_1',
				projectId: 'proj_1',
				agent: getBuiltInAgentDefinition('devops_engineer'),
				sandboxSessionId: 'sbx_bad',
			}),
		).rejects.toThrow(/Cloudflare Worker/i);
	});

	it('writes opencode.json and executes headless opencode run --format json inside an isolated Linux sandbox', async () => {
		const writtenFiles = new Map<string, string>();
		const executedCommands: CommandExecutionRequest[] = [];
		let terminatedSandboxId: string | null = null;

		const linuxSandbox: SandboxDelegate = {
			providerId: 'modal',
			runtimeEnvironment: 'linux_sandbox',
			async writeFile(_sid, filePath, content) {
				writtenFiles.set(filePath, content);
			},
			async executeCommand(req: CommandExecutionRequest): Promise<CommandExecutionResult> {
				executedCommands.push(req);
				return {
					commandId: req.commandId,
					sandboxSessionId: req.sandboxSessionId,
					command: req.command,
					cwd: req.cwd ?? '/workspace',
					exitCode: 0,
					stdout: [
						JSON.stringify({ type: 'file_changed', filePath: 'src/app.ts' }),
						JSON.stringify({
							type: 'assistant',
							content: 'Updated src/app.ts and verified build.',
							usage: { promptTokens: 300, completionTokens: 150, totalTokens: 450 },
						}),
					].join('\n'),
					stderr: '',
					timedOut: false,
					truncated: false,
					durationMs: 420,
					startedAt: '2026-12-01T12:00:00.000Z',
					completedAt: '2026-12-01T12:00:01.000Z',
				};
			},
			async terminateSession(sid) {
				terminatedSandboxId = sid;
			},
		};

		const harness = new OpenCodeSandboxHarness({
			sandbox: linuxSandbox,
			heliosApiBaseUrl: 'https://helios-free.example.workers.dev',
			now: () => new Date('2026-12-01T12:00:00.000Z'),
			issueSandboxToken: () => ({
				token: 'helios_sbx_ephemeral_xyz',
				expiresAt: '2026-12-01T12:15:00.000Z',
				scopes: ['inference:openai'],
			}),
		});

		const session = await harness.startSession({
			userId: 'user_1',
			projectId: 'proj_1',
			agent: getBuiltInAgentDefinition('qa_engineer'),
			sandboxSessionId: 'modal_sbx_1',
			initialPrompt: 'Run vitest and fix failing specs',
		});

		const configRaw = writtenFiles.get('/workspace/opencode.json');
		expect(configRaw).toBeDefined();
		expect(configRaw).toContain('/api/v1/openai');
		expect(configRaw).toContain('{env:HELIOS_SANDBOX_TOKEN}');
		// Raw token must NEVER be written into opencode.json
		expect(configRaw).not.toContain('helios_sbx_ephemeral_xyz');

		const step = await harness.runStep({
			sessionId: session.id,
			operationId: 'oc_op_1',
		});

		expect(executedCommands).toHaveLength(1);
		expect(executedCommands[0].command).toContain('opencode run --format json');
		expect(executedCommands[0].envOverrides?.HELIOS_SANDBOX_TOKEN).toBe('helios_sbx_ephemeral_xyz');
		expect(step.assistantContent).toContain('Updated src/app.ts');
		expect(step.usage.totalTokens).toBe(450);

		const cancelled = await harness.cancel(session.id, 'Done');
		expect(cancelled.status).toBe('cancelled');
		expect(terminatedSandboxId).toBe('modal_sbx_1');
	});
});
