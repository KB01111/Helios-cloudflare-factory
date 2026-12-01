/**
 * Helios Control Plane Runtime & Tenant-Scoped Persistence Layer
 *
 * Wires together all Helios planes (`CostPolicyEngine`, `IntelligenceRouter`,
 * `QuotaLedger`/`HeliosQuotaCoordinatorDO`, `AgentOrgRegistry`, `ExecutionRouter`,
 * `PreviewManager`, `ProjectCompatibilityAnalyzer`, `DeploymentManager`,
 * `McpPermissionRegistry`, `HeliosGitHubClient`, `GitHubWebhookProcessor`,
 * `TenantIsolationGuard`, `SecretRedactor`, `DataGovernanceGuard`, and
 * `SandboxTokenService`) backed by D1 (`HeliosService`) or an in-memory
 * tenant-scoped store for local/test execution.
 *
 * Zero fabricated metrics: every query returns real persisted or runtime state,
 * or honest empty collections when no records exist.
 */

import type {
	AgentDefinition,
	AgentTeamDefinition,
} from '../../../shared/helios/agents';
import {
	DEFAULT_FREE_ONLY_COST_POLICY,
	type CostPolicyConfig,
	type KillSwitchState,
	type UsageSnapshot,
} from '../../../shared/helios/cost-policy';
import type {
	DeploymentRecord,
	ExecutionProviderId,
	ProjectType,
	SandboxSession,
} from '../../../shared/helios/execution';
import {
	DEFAULT_DATA_GOVERNANCE_POLICY,
	type DataGovernancePolicy,
	type GitHubPullRequestSummary,
	type GitHubRepositoryRef,
	type GitHubWebhookEvent,
	type McpServerRegistration,
	type SecurityAuditCategory,
	type SecurityAuditRecord,
	type AuditSeverity,
} from '../../../shared/helios/github-mcp-security';
import {
	RoutingPolicySchema,
	type InferenceProviderId,
	type RoutingPolicy,
} from '../../../shared/helios/intelligence';
import type {
	ApprovalRequest,
	SdlcStage,
	TaskDependency,
	TaskNode,
	TaskState,
	VerificationEvidence,
	WorkflowEvent,
} from '../../../shared/helios/orchestration';
import { HeliosService } from '../../database/services/HeliosService';
import type {
	HeliosAgentRow,
	HeliosAgentTeamRow,
	HeliosApprovalRow,
	HeliosAuditRecordRow,
	HeliosBuildResultRow,
	HeliosDeploymentRow,
	HeliosEventRow,
	HeliosMcpServerRow,
	HeliosProjectRow,
	HeliosRepositoryRow,
	HeliosReviewFindingRow,
	HeliosTaskDependencyRow,
	HeliosTaskRow,
	HeliosTestResultRow,
	HeliosUsageRecordRow,
	HeliosWorkspaceRow,
} from '../../database/helios-schema';
import { CostPolicyEngine } from '../cost-policy/engine';
import { ProjectCompatibilityAnalyzer } from '../deployments/analyzer';
import {
	DeploymentManager,
	type DeploymentStore,
} from '../deployments/manager';
import {
	CloudflarePagesProvider,
	CloudflareWorkersAssetsProvider,
	GitHubPagesProvider,
	type DeploymentProvider,
} from '../deployments/providers';
import {
	extractHeliosEnv,
	isModalZeroSpendVerified,
	resolveAIGatewayConfig,
	resolveControlPlaneOrigin,
	resolveHeliosCostPolicy,
	resolveModalGatewaySecret,
	resolveModalGatewayUrl,
	type HeliosEnv,
} from '../env';
import {
	E2BSandboxAdapter,
	GitHubActionsCiAdapter,
	LocalWslRunnerAdapter,
} from '../execution/adapters';
import { ModalSandboxAdapter } from '../execution/modal-adapter';
import { PreviewManager } from '../execution/previews';
import { ExecutionRouter } from '../execution/router';
import { HeliosGitHubClient } from '../github/client';
import {
	GitHubWebhookProcessor,
	InMemoryWebhookDeliveryStore,
} from '../github/webhooks';
import type { InferenceProviderAdapter } from '../intelligence/adapters';
import {
	QuotaLedger,
	type KillSwitchUpdate,
} from '../intelligence/quota-do';
import { ModelRegistry } from '../intelligence/registry';
import {
	DEFAULT_FREE_ROUTING_POLICY,
	IntelligenceRouter,
	type QuotaCoordinatorClient,
} from '../intelligence/router';
import {
	createBuiltInMcpCatalog,
	createDefaultAgentMcpPolicies,
} from '../mcp/catalog';
import { McpPermissionRegistry } from '../mcp/registry';
import { AgentOrgRegistry } from '../org/teams';
import { DataGovernanceGuard } from '../security/data-governance';
import { SandboxTokenService } from '../security/sandbox-tokens';
import { SecretRedactor } from '../security/secret-redactor';
import {
	TenantIsolationError,
	TenantIsolationGuard,
} from '../security/tenant-guard';
import {
	buildAdaptersFromEnv,
	createQuotaCoordinatorClient,
	type HeliosQuotaCoordinatorRpcStub,
} from '../think-bridge';

// ========================================
// CONTROL PLANE DOMAIN TYPES
// ========================================

export interface HeliosProjectRecord {
	readonly id: string;
	readonly userId: string;
	readonly name: string;
	readonly slug: string;
	readonly description: string;
	readonly projectType: ProjectType;
	readonly status: 'active' | 'paused' | 'completed' | 'archived' | 'failed';
	readonly currentSdlcStage: SdlcStage;
	readonly defaultHarness: 'cloudflare_think' | 'pi_durable' | 'opencode_sandbox';
	readonly teamId?: string;
	readonly linkedAppId?: string;
	readonly costPolicy?: CostPolicyConfig;
	readonly dataGovernance?: DataGovernancePolicy;
	readonly metadata?: Record<string, unknown>;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly archivedAt?: string;
}

export interface HeliosWorkspaceRecord {
	readonly id: string;
	readonly projectId: string;
	readonly userId: string;
	readonly providerId: ExecutionProviderId;
	readonly externalSandboxId?: string;
	readonly projectType: ProjectType;
	readonly branchName: string;
	readonly workingDirectory: string;
	readonly status: SandboxSession['status'];
	readonly cpuLimit: number;
	readonly memoryLimitMiB: number;
	readonly timeoutSeconds: number;
	readonly computeSecondsUsed: number;
	readonly estimatedCreditUsd: number;
	readonly previewUrl?: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly terminatedAt?: string;
}

export interface HeliosBuildRecord {
	readonly id: string;
	readonly projectId: string;
	readonly userId: string;
	readonly taskId?: string;
	readonly checkType: 'build' | 'typecheck' | 'lint' | 'static_analysis';
	readonly command: string;
	readonly status: 'passed' | 'failed' | 'skipped' | 'not_run' | 'blocked';
	readonly exitCode?: number;
	readonly durationMs?: number;
	readonly summary: string;
	readonly createdAt: string;
}

export interface HeliosTestRecord {
	readonly id: string;
	readonly projectId: string;
	readonly userId: string;
	readonly taskId?: string;
	readonly framework: string;
	readonly command: string;
	readonly status: 'passed' | 'failed' | 'skipped' | 'not_run' | 'blocked';
	readonly totalCount: number;
	readonly passedCount: number;
	readonly failedCount: number;
	readonly skippedCount: number;
	readonly durationMs?: number;
	readonly summary: string;
	readonly createdAt: string;
}

export interface HeliosReviewFindingRecord {
	readonly id: string;
	readonly projectId: string;
	readonly userId: string;
	readonly taskId?: string;
	readonly reviewerRole: 'code_reviewer' | 'security_engineer' | 'qa_engineer';
	readonly reviewerAgentId?: string;
	readonly implementerAgentId?: string;
	readonly category: string;
	readonly severity: AuditSeverity;
	readonly filePath?: string;
	readonly lineNumber?: number;
	readonly title: string;
	readonly description: string;
	readonly status: 'open' | 'acknowledged' | 'fixed' | 'waived' | 'false_positive';
	readonly createdAt: string;
}

export interface HeliosUserSettingsRecord {
	readonly policy: CostPolicyConfig;
	readonly killSwitch: KillSwitchState;
	readonly dataGovernance: DataGovernancePolicy;
}

export interface HeliosDataStore {
	// Projects
	createProject(userId: string, project: HeliosProjectRecord): Promise<HeliosProjectRecord>;
	getProject(userId: string, projectId: string): Promise<HeliosProjectRecord | null>;
	/** Lookup owner without leaking record to enforce 403 vs 404 tenant isolation. */
	getProjectOwner(projectId: string): Promise<string | null>;
	listProjects(userId: string, options?: { includeArchived?: boolean }): Promise<HeliosProjectRecord[]>;
	archiveProject(userId: string, projectId: string): Promise<boolean>;

	// Repositories
	upsertRepository(userId: string, projectId: string, repo: GitHubRepositoryRef): Promise<GitHubRepositoryRef>;
	listRepositories(userId: string, projectId?: string): Promise<GitHubRepositoryRef[]>;

	// Tasks & dependencies
	createTask(userId: string, task: TaskNode): Promise<TaskNode>;
	getTask(userId: string, taskId: string): Promise<TaskNode | null>;
	getTaskOwner(taskId: string): Promise<string | null>;
	listTasks(userId: string, filter?: { projectId?: string; state?: TaskState; sdlcStage?: SdlcStage }): Promise<TaskNode[]>;
	updateTask(
		userId: string,
		taskId: string,
		patch: Partial<Pick<TaskNode, 'state' | 'sdlcStage' | 'outputPayload' | 'verificationEvidence' | 'tokensUsed' | 'retryCount' | 'waitingReason' | 'resumeAfter' | 'errorMessage' | 'startedAt' | 'completedAt'>>,
	): Promise<TaskNode | null>;
	addTaskDependency(userId: string, dep: TaskDependency): Promise<TaskDependency>;
	listTaskDependencies(userId: string, projectId?: string): Promise<TaskDependency[]>;

	// Events & Approvals
	recordEvent(userId: string, event: WorkflowEvent): Promise<WorkflowEvent>;
	listEvents(userId: string, projectId?: string, limit?: number): Promise<WorkflowEvent[]>;
	createApproval(userId: string, approval: ApprovalRequest): Promise<ApprovalRequest>;
	getApproval(userId: string, approvalId: string): Promise<ApprovalRequest | null>;
	listApprovals(userId: string, filter?: { projectId?: string; taskId?: string; status?: ApprovalRequest['status'] }): Promise<ApprovalRequest[]>;
	decideApproval(
		userId: string,
		approvalId: string,
		decision: { status: 'approved' | 'rejected' | 'cancelled'; decidedBy: string; comment?: string },
	): Promise<ApprovalRequest | null>;

	// Agents & Teams
	saveCustomAgent(userId: string, agent: AgentDefinition): Promise<AgentDefinition>;
	listCustomAgents(userId: string): Promise<AgentDefinition[]>;
	saveCustomTeam(userId: string, team: AgentTeamDefinition): Promise<AgentTeamDefinition>;
	listCustomTeams(userId: string): Promise<AgentTeamDefinition[]>;

	// Workspaces
	createWorkspace(userId: string, workspace: HeliosWorkspaceRecord): Promise<HeliosWorkspaceRecord>;
	getWorkspace(userId: string, workspaceId: string): Promise<HeliosWorkspaceRecord | null>;
	listWorkspaces(userId: string, projectId?: string): Promise<HeliosWorkspaceRecord[]>;
	terminateWorkspace(userId: string, workspaceId: string): Promise<HeliosWorkspaceRecord | null>;

	// Quality / Verification
	recordBuild(userId: string, build: HeliosBuildRecord): Promise<HeliosBuildRecord>;
	listBuilds(userId: string, projectId?: string): Promise<HeliosBuildRecord[]>;
	recordTest(userId: string, test: HeliosTestRecord): Promise<HeliosTestRecord>;
	listTests(userId: string, projectId?: string): Promise<HeliosTestRecord[]>;
	recordFinding(userId: string, finding: HeliosReviewFindingRecord): Promise<HeliosReviewFindingRecord>;
	listFindings(userId: string, projectId?: string): Promise<HeliosReviewFindingRecord[]>;

	// Deployments
	saveDeployment(userId: string, deployment: DeploymentRecord): Promise<DeploymentRecord>;
	getDeployment(userId: string, deploymentId: string): Promise<DeploymentRecord | null>;
	listDeployments(userId: string, projectId?: string): Promise<DeploymentRecord[]>;

	// MCP Servers
	saveMcpServer(userId: string, server: McpServerRegistration): Promise<McpServerRegistration>;
	listMcpServers(userId: string, projectId?: string): Promise<McpServerRegistration[]>;

	// Usage, Settings, Audit
	recordUsageSnapshot(userId: string, snapshot: UsageSnapshot): Promise<void>;
	listUsageSnapshots(userId: string, limit?: number): Promise<UsageSnapshot[]>;
	getUserSettings(userId: string): Promise<HeliosUserSettingsRecord | null>;
	saveUserSettings(userId: string, settings: HeliosUserSettingsRecord): Promise<HeliosUserSettingsRecord>;
	writeAudit(record: SecurityAuditRecord): Promise<SecurityAuditRecord>;
	listAudits(
		userId: string,
		filter?: { projectId?: string; category?: SecurityAuditCategory; severity?: AuditSeverity; limit?: number },
	): Promise<SecurityAuditRecord[]>;
}

// ========================================
// HELPER DATE CONVERSIONS
// ========================================

function toIsoString(value: Date | number | string | null | undefined, fallback?: string): string {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === 'number') return new Date(value).toISOString();
	if (typeof value === 'string' && value.length > 0) return value;
	return fallback ?? new Date().toISOString();
}

function toOptionalIso(value: Date | number | string | null | undefined): string | undefined {
	if (value === null || value === undefined) return undefined;
	return toIsoString(value);
}

// ========================================
// IN-MEMORY TENANT-SCOPED STORE
// ========================================

export class InMemoryHeliosDataStore implements HeliosDataStore {
	private readonly tenantGuard = new TenantIsolationGuard();
	private readonly projects = new Map<string, HeliosProjectRecord>();
	private readonly repositories = new Map<string, { userId: string; projectId: string; repo: GitHubRepositoryRef }>();
	private readonly tasks = new Map<string, TaskNode>();
	private readonly dependencies = new Map<string, TaskDependency & { userId: string }>();
	private readonly events: WorkflowEvent[] = [];
	private readonly approvals = new Map<string, ApprovalRequest>();
	private readonly customAgents = new Map<string, { userId: string; agent: AgentDefinition }>();
	private readonly customTeams = new Map<string, AgentTeamDefinition>();
	private readonly workspaces = new Map<string, HeliosWorkspaceRecord>();
	private readonly builds: HeliosBuildRecord[] = [];
	private readonly tests: HeliosTestRecord[] = [];
	private readonly findings: HeliosReviewFindingRecord[] = [];
	private readonly deployments = new Map<string, DeploymentRecord>();
	private readonly mcpServers = new Map<string, McpServerRegistration>();
	private readonly usageSnapshots: Array<{ userId: string; snapshot: UsageSnapshot }> = [];
	private readonly settingsByUser = new Map<string, HeliosUserSettingsRecord>();
	private readonly audits: SecurityAuditRecord[] = [];

	async createProject(userId: string, project: HeliosProjectRecord): Promise<HeliosProjectRecord> {
		const record: HeliosProjectRecord = { ...project, userId };
		this.projects.set(record.id, structuredClone(record));
		return structuredClone(record);
	}

	async getProject(userId: string, projectId: string): Promise<HeliosProjectRecord | null> {
		const found = this.projects.get(projectId);
		if (!found) return null;
		this.tenantGuard.assertProjectAccess(
			{ userId },
			{ projectId: found.id, ownerUserId: found.userId },
		);
		return structuredClone(found);
	}

	async getProjectOwner(projectId: string): Promise<string | null> {
		return this.projects.get(projectId)?.userId ?? null;
	}

	async listProjects(
		userId: string,
		options: { includeArchived?: boolean } = {},
	): Promise<HeliosProjectRecord[]> {
		return [...this.projects.values()]
			.filter((p) => p.userId === userId && (options.includeArchived || p.status !== 'archived'))
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
			.map((p) => structuredClone(p));
	}

	async archiveProject(userId: string, projectId: string): Promise<boolean> {
		const found = this.projects.get(projectId);
		if (!found) return false;
		this.tenantGuard.assertProjectAccess(
			{ userId },
			{ projectId: found.id, ownerUserId: found.userId },
		);
		const nowIso = new Date().toISOString();
		this.projects.set(projectId, {
			...found,
			status: 'archived',
			archivedAt: nowIso,
			updatedAt: nowIso,
		});
		return true;
	}

	async upsertRepository(
		userId: string,
		projectId: string,
		repo: GitHubRepositoryRef,
	): Promise<GitHubRepositoryRef> {
		const key = `${userId}:${repo.fullName}`;
		this.repositories.set(key, { userId, projectId, repo: structuredClone(repo) });
		return structuredClone(repo);
	}

	async listRepositories(userId: string, projectId?: string): Promise<GitHubRepositoryRef[]> {
		return [...this.repositories.values()]
			.filter((entry) => entry.userId === userId && (!projectId || entry.projectId === projectId))
			.map((entry) => structuredClone(entry.repo));
	}

	async createTask(userId: string, task: TaskNode): Promise<TaskNode> {
		const record: TaskNode = { ...task, userId };
		this.tasks.set(record.id, structuredClone(record));
		return structuredClone(record);
	}

	async getTask(userId: string, taskId: string): Promise<TaskNode | null> {
		const found = this.tasks.get(taskId);
		if (!found) return null;
		this.tenantGuard.assertTenantMatch(
			{ userId },
			{
				resourceType: 'task',
				resourceId: found.id,
				ownerUserId: found.userId,
				projectId: found.projectId,
			},
		);
		return structuredClone(found);
	}

	async getTaskOwner(taskId: string): Promise<string | null> {
		return this.tasks.get(taskId)?.userId ?? null;
	}

	async listTasks(
		userId: string,
		filter: { projectId?: string; state?: TaskState; sdlcStage?: SdlcStage } = {},
	): Promise<TaskNode[]> {
		return [...this.tasks.values()]
			.filter((t) => {
				if (t.userId !== userId) return false;
				if (filter.projectId && t.projectId !== filter.projectId) return false;
				if (filter.state && t.state !== filter.state) return false;
				if (filter.sdlcStage && t.sdlcStage !== filter.sdlcStage) return false;
				return true;
			})
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
			.map((t) => structuredClone(t));
	}

	async updateTask(
		userId: string,
		taskId: string,
		patch: Partial<Pick<TaskNode, 'state' | 'sdlcStage' | 'outputPayload' | 'verificationEvidence' | 'tokensUsed' | 'retryCount' | 'waitingReason' | 'resumeAfter' | 'errorMessage' | 'startedAt' | 'completedAt'>>,
	): Promise<TaskNode | null> {
		const found = this.tasks.get(taskId);
		if (!found) return null;
		this.tenantGuard.assertTenantMatch(
			{ userId },
			{
				resourceType: 'task',
				resourceId: found.id,
				ownerUserId: found.userId,
				projectId: found.projectId,
			},
		);
		const nowIso = new Date().toISOString();
		const updated: TaskNode = {
			...found,
			...patch,
			updatedAt: nowIso,
		};
		this.tasks.set(taskId, structuredClone(updated));
		return structuredClone(updated);
	}

	async addTaskDependency(userId: string, dep: TaskDependency): Promise<TaskDependency> {
		const key = `${dep.taskId}:${dep.dependsOnTaskId}`;
		if (!this.dependencies.has(key)) {
			this.dependencies.set(key, { ...structuredClone(dep), userId });
		}
		const stored = this.dependencies.get(key)!;
		return {
			id: stored.id,
			projectId: stored.projectId,
			taskId: stored.taskId,
			dependsOnTaskId: stored.dependsOnTaskId,
			dependencyType: stored.dependencyType,
			createdAt: stored.createdAt,
		};
	}

	async listTaskDependencies(userId: string, projectId?: string): Promise<TaskDependency[]> {
		return [...this.dependencies.values()]
			.filter((d) => d.userId === userId && (!projectId || d.projectId === projectId))
			.map((d) => ({
				id: d.id,
				projectId: d.projectId,
				taskId: d.taskId,
				dependsOnTaskId: d.dependsOnTaskId,
				dependencyType: d.dependencyType,
				createdAt: d.createdAt,
			}));
	}

	async recordEvent(userId: string, event: WorkflowEvent): Promise<WorkflowEvent> {
		const record: WorkflowEvent = { ...event, userId };
		this.events.push(structuredClone(record));
		return structuredClone(record);
	}

	async listEvents(userId: string, projectId?: string, limit = 100): Promise<WorkflowEvent[]> {
		return this.events
			.filter((e) => e.userId === userId && (!projectId || e.projectId === projectId))
			.slice(-limit)
			.reverse()
			.map((e) => structuredClone(e));
	}

	async createApproval(userId: string, approval: ApprovalRequest): Promise<ApprovalRequest> {
		const record: ApprovalRequest = { ...approval, userId };
		this.approvals.set(record.id, structuredClone(record));
		return structuredClone(record);
	}

	async getApproval(userId: string, approvalId: string): Promise<ApprovalRequest | null> {
		const found = this.approvals.get(approvalId);
		if (!found) return null;
		this.tenantGuard.assertTenantMatch(
			{ userId },
			{
				resourceType: 'approval',
				resourceId: found.id,
				ownerUserId: found.userId,
				projectId: found.projectId,
			},
		);
		return structuredClone(found);
	}

	async listApprovals(
		userId: string,
		filter: { projectId?: string; taskId?: string; status?: ApprovalRequest['status'] } = {},
	): Promise<ApprovalRequest[]> {
		return [...this.approvals.values()]
			.filter((a) => {
				if (a.userId !== userId) return false;
				if (filter.projectId && a.projectId !== filter.projectId) return false;
				if (filter.taskId && a.taskId !== filter.taskId) return false;
				if (filter.status && a.status !== filter.status) return false;
				return true;
			})
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
			.map((a) => structuredClone(a));
	}

	async decideApproval(
		userId: string,
		approvalId: string,
		decision: { status: 'approved' | 'rejected' | 'cancelled'; decidedBy: string; comment?: string },
	): Promise<ApprovalRequest | null> {
		const found = this.approvals.get(approvalId);
		if (!found) return null;
		this.tenantGuard.assertTenantMatch(
			{ userId },
			{
				resourceType: 'approval',
				resourceId: found.id,
				ownerUserId: found.userId,
				projectId: found.projectId,
			},
		);
		const updated: ApprovalRequest = {
			...found,
			status: decision.status,
			decidedBy: decision.decidedBy,
			decisionComment: decision.comment,
			decidedAt: new Date().toISOString(),
		};
		this.approvals.set(approvalId, structuredClone(updated));
		return structuredClone(updated);
	}

	async saveCustomAgent(userId: string, agent: AgentDefinition): Promise<AgentDefinition> {
		const record: AgentDefinition = { ...agent, userId };
		this.customAgents.set(`${userId}:${record.id}`, { userId, agent: structuredClone(record) });
		return structuredClone(record);
	}

	async listCustomAgents(userId: string): Promise<AgentDefinition[]> {
		return [...this.customAgents.values()]
			.filter((entry) => entry.userId === userId)
			.map((entry) => structuredClone(entry.agent));
	}

	async saveCustomTeam(userId: string, team: AgentTeamDefinition): Promise<AgentTeamDefinition> {
		const record: AgentTeamDefinition = { ...team, userId };
		this.customTeams.set(record.id, structuredClone(record));
		return structuredClone(record);
	}

	async listCustomTeams(userId: string): Promise<AgentTeamDefinition[]> {
		return [...this.customTeams.values()]
			.filter((t) => t.userId === userId)
			.map((t) => structuredClone(t));
	}

	async createWorkspace(
		userId: string,
		workspace: HeliosWorkspaceRecord,
	): Promise<HeliosWorkspaceRecord> {
		const record: HeliosWorkspaceRecord = { ...workspace, userId };
		this.workspaces.set(record.id, structuredClone(record));
		return structuredClone(record);
	}

	async getWorkspace(userId: string, workspaceId: string): Promise<HeliosWorkspaceRecord | null> {
		const found = this.workspaces.get(workspaceId);
		if (!found) return null;
		this.tenantGuard.assertTenantMatch(
			{ userId },
			{
				resourceType: 'workspace',
				resourceId: found.id,
				ownerUserId: found.userId,
				projectId: found.projectId,
			},
		);
		return structuredClone(found);
	}

	async listWorkspaces(userId: string, projectId?: string): Promise<HeliosWorkspaceRecord[]> {
		return [...this.workspaces.values()]
			.filter((w) => w.userId === userId && (!projectId || w.projectId === projectId))
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
			.map((w) => structuredClone(w));
	}

	async terminateWorkspace(
		userId: string,
		workspaceId: string,
	): Promise<HeliosWorkspaceRecord | null> {
		const found = this.workspaces.get(workspaceId);
		if (!found) return null;
		this.tenantGuard.assertTenantMatch(
			{ userId },
			{
				resourceType: 'workspace',
				resourceId: found.id,
				ownerUserId: found.userId,
				projectId: found.projectId,
			},
		);
		const nowIso = new Date().toISOString();
		const updated: HeliosWorkspaceRecord = {
			...found,
			status: 'terminated',
			terminatedAt: nowIso,
			updatedAt: nowIso,
		};
		this.workspaces.set(workspaceId, structuredClone(updated));
		return structuredClone(updated);
	}

	async recordBuild(userId: string, build: HeliosBuildRecord): Promise<HeliosBuildRecord> {
		const record: HeliosBuildRecord = { ...build, userId };
		this.builds.push(structuredClone(record));
		return structuredClone(record);
	}

	async listBuilds(userId: string, projectId?: string): Promise<HeliosBuildRecord[]> {
		return this.builds
			.filter((b) => b.userId === userId && (!projectId || b.projectId === projectId))
			.slice(-50)
			.reverse()
			.map((b) => structuredClone(b));
	}

	async recordTest(userId: string, test: HeliosTestRecord): Promise<HeliosTestRecord> {
		const record: HeliosTestRecord = { ...test, userId };
		this.tests.push(structuredClone(record));
		return structuredClone(record);
	}

	async listTests(userId: string, projectId?: string): Promise<HeliosTestRecord[]> {
		return this.tests
			.filter((t) => t.userId === userId && (!projectId || t.projectId === projectId))
			.slice(-50)
			.reverse()
			.map((t) => structuredClone(t));
	}

	async recordFinding(
		userId: string,
		finding: HeliosReviewFindingRecord,
	): Promise<HeliosReviewFindingRecord> {
		const record: HeliosReviewFindingRecord = { ...finding, userId };
		this.findings.push(structuredClone(record));
		return structuredClone(record);
	}

	async listFindings(userId: string, projectId?: string): Promise<HeliosReviewFindingRecord[]> {
		return this.findings
			.filter((f) => f.userId === userId && (!projectId || f.projectId === projectId))
			.slice(-100)
			.reverse()
			.map((f) => structuredClone(f));
	}

	async saveDeployment(userId: string, deployment: DeploymentRecord): Promise<DeploymentRecord> {
		const record: DeploymentRecord = { ...deployment, userId };
		this.deployments.set(record.id, structuredClone(record));
		return structuredClone(record);
	}

	async getDeployment(userId: string, deploymentId: string): Promise<DeploymentRecord | null> {
		const found = this.deployments.get(deploymentId);
		if (!found) return null;
		this.tenantGuard.assertTenantMatch(
			{ userId },
			{
				resourceType: 'deployment',
				resourceId: found.id,
				ownerUserId: found.userId,
				projectId: found.projectId,
			},
		);
		return structuredClone(found);
	}

	async listDeployments(userId: string, projectId?: string): Promise<DeploymentRecord[]> {
		return [...this.deployments.values()]
			.filter((d) => d.userId === userId && (!projectId || d.projectId === projectId))
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
			.map((d) => structuredClone(d));
	}

	async saveMcpServer(
		userId: string,
		server: McpServerRegistration,
	): Promise<McpServerRegistration> {
		const record: McpServerRegistration = { ...server, userId };
		this.mcpServers.set(`${userId}:${record.id}`, structuredClone(record));
		return structuredClone(record);
	}

	async listMcpServers(userId: string, projectId?: string): Promise<McpServerRegistration[]> {
		return [...this.mcpServers.values()]
			.filter((s) => s.userId === userId && (!projectId || !s.projectId || s.projectId === projectId))
			.map((s) => structuredClone(s));
	}

	async recordUsageSnapshot(userId: string, snapshot: UsageSnapshot): Promise<void> {
		this.usageSnapshots.push({ userId, snapshot: structuredClone(snapshot) });
	}

	async listUsageSnapshots(userId: string, limit = 100): Promise<UsageSnapshot[]> {
		return this.usageSnapshots
			.filter((u) => u.userId === userId)
			.slice(-limit)
			.reverse()
			.map((u) => structuredClone(u.snapshot));
	}

	async getUserSettings(userId: string): Promise<HeliosUserSettingsRecord | null> {
		const found = this.settingsByUser.get(userId);
		return found ? structuredClone(found) : null;
	}

	async saveUserSettings(
		userId: string,
		settings: HeliosUserSettingsRecord,
	): Promise<HeliosUserSettingsRecord> {
		this.settingsByUser.set(userId, structuredClone(settings));
		return structuredClone(settings);
	}

	async writeAudit(record: SecurityAuditRecord): Promise<SecurityAuditRecord> {
		this.audits.push(structuredClone(record));
		return structuredClone(record);
	}

	async listAudits(
		userId: string,
		filter: { projectId?: string; category?: SecurityAuditCategory; severity?: AuditSeverity; limit?: number } = {},
	): Promise<SecurityAuditRecord[]> {
		return this.audits
			.filter((a) => {
				if (a.userId && a.userId !== userId) return false;
				if (filter.projectId && a.projectId !== filter.projectId) return false;
				if (filter.category && a.category !== filter.category) return false;
				if (filter.severity && a.severity !== filter.severity) return false;
				return true;
			})
			.slice(-(filter.limit ?? 100))
			.reverse()
			.map((a) => structuredClone(a));
	}
}

// ========================================
// D1 DATA STORE (BACKED BY HELIOS SERVICE)
// ========================================

function mapProjectRow(row: HeliosProjectRow): HeliosProjectRecord {
	return {
		id: row.id,
		userId: row.userId,
		name: row.name,
		slug: row.slug,
		description: row.description,
		projectType: row.projectType,
		status: row.status,
		currentSdlcStage: row.currentSdlcStage,
		defaultHarness: row.defaultHarness,
		teamId: row.teamId ?? undefined,
		linkedAppId: row.linkedAppId ?? undefined,
		costPolicy: row.costPolicyJson ?? undefined,
		dataGovernance: row.dataGovernanceJson ?? undefined,
		metadata: row.metadataJson ?? undefined,
		createdAt: toIsoString(row.createdAt),
		updatedAt: toIsoString(row.updatedAt),
		archivedAt: toOptionalIso(row.archivedAt),
	};
}

function mapRepoRow(row: HeliosRepositoryRow): GitHubRepositoryRef {
	return {
		owner: row.owner,
		name: row.name,
		fullName: row.fullName,
		defaultBranch: row.defaultBranch,
		visibility: row.visibility,
		htmlUrl: row.htmlUrl,
		cloneUrl: row.cloneUrl ?? undefined,
		installationId: row.installationId ?? undefined,
		externalRepoId: row.externalRepoId ?? undefined,
		isArchived: false,
	};
}

function mapTaskRow(row: HeliosTaskRow): TaskNode {
	return {
		id: row.id,
		projectId: row.projectId,
		userId: row.userId,
		parentTaskId: row.parentTaskId ?? undefined,
		title: row.title,
		description: row.description,
		sdlcStage: row.sdlcStage,
		state: row.state,
		priority: row.priority,
		assignedAgentId: row.assignedAgentId ?? undefined,
		assignedRoleId: row.assignedRoleId ?? undefined,
		harness: row.harness ?? undefined,
		inputPayload: row.inputPayloadJson ?? {},
		outputPayload: row.outputPayloadJson ?? undefined,
		verificationEvidence: row.verificationEvidenceJson ?? undefined,
		retryCount: row.retryCount,
		maxRetries: row.maxRetries,
		tokenBudget: row.tokenBudget ?? undefined,
		tokensUsed: row.tokensUsed,
		waitingReason: row.waitingReason ?? undefined,
		resumeAfter: toOptionalIso(row.resumeAfter),
		errorMessage: row.errorMessage ?? undefined,
		position:
			row.positionX !== null && row.positionY !== null
				? { x: row.positionX, y: row.positionY }
				: undefined,
		startedAt: toOptionalIso(row.startedAt),
		completedAt: toOptionalIso(row.completedAt),
		createdAt: toIsoString(row.createdAt),
		updatedAt: toIsoString(row.updatedAt),
	};
}

function mapDependencyRow(row: HeliosTaskDependencyRow): TaskDependency {
	return {
		id: row.id,
		projectId: row.projectId,
		taskId: row.taskId,
		dependsOnTaskId: row.dependsOnTaskId,
		dependencyType: row.dependencyType,
		createdAt: toIsoString(row.createdAt),
	};
}

function mapEventRow(row: HeliosEventRow): WorkflowEvent {
	return {
		id: row.id,
		projectId: row.projectId,
		userId: row.userId,
		taskId: row.taskId ?? undefined,
		sessionId: row.sessionId ?? undefined,
		workflowInstanceId: row.workflowInstanceId ?? undefined,
		eventType: row.eventType,
		actorType: row.actorType,
		actorId: row.actorId ?? undefined,
		fromState: row.fromState ?? undefined,
		toState: row.toState ?? undefined,
		payload: row.payloadJson ?? {},
		createdAt: toIsoString(row.createdAt),
	};
}

function mapApprovalRow(row: HeliosApprovalRow): ApprovalRequest {
	return {
		id: row.id,
		projectId: row.projectId,
		userId: row.userId,
		taskId: row.taskId ?? undefined,
		sessionId: row.sessionId ?? undefined,
		actionType: row.actionType,
		title: row.title,
		description: row.description,
		requestedBy: row.requestedBy,
		status: row.status,
		riskLevel: row.riskLevel,
		diffSummary: row.diffSummary ?? undefined,
		payload: row.payloadJson ?? {},
		decidedBy: row.decidedBy ?? undefined,
		decisionComment: row.decisionComment ?? undefined,
		expiresAt: toOptionalIso(row.expiresAt),
		decidedAt: toOptionalIso(row.decidedAt),
		createdAt: toIsoString(row.createdAt),
	};
}

function mapAgentRow(row: HeliosAgentRow): AgentDefinition {
	return {
		id: row.id,
		userId: row.userId ?? undefined,
		roleId: row.roleId,
		isCustom: row.isCustom,
		name: row.name,
		description: row.description,
		systemInstructions: row.systemInstructions,
		modelRequirements: row.modelRequirementsJson,
		harnessPreference: row.harnessPreference,
		fallbackHarnesses: row.fallbackHarnessesJson,
		allowedTools: row.allowedToolsJson,
		mcpServerAllowlist: row.mcpServerAllowlistJson,
		workspacePermissions: row.workspacePermissions,
		maxExecutionSteps: row.maxExecutionSteps,
		tokenBudget: row.tokenBudget,
		retryBudget: row.retryBudget,
		inputSchemaJson: row.inputSchemaJson,
		outputSchemaJson: row.outputSchemaJson,
		approvalRequirements: row.approvalRequirementsJson,
		enabled: row.enabled,
		version: row.version,
		createdAt: toIsoString(row.createdAt),
		updatedAt: toIsoString(row.updatedAt),
	};
}

function mapTeamRow(row: HeliosAgentTeamRow): AgentTeamDefinition {
	return {
		id: row.id,
		userId: row.userId,
		name: row.name,
		description: row.description,
		members: row.membersJson,
		coordinationMode: row.coordinationMode,
		maxConcurrentAgents: row.maxConcurrentAgents,
		defaultHarness: row.defaultHarness,
		isDefault: row.isDefault,
		createdAt: toIsoString(row.createdAt),
		updatedAt: toIsoString(row.updatedAt),
	};
}

function mapWorkspaceRow(row: HeliosWorkspaceRow): HeliosWorkspaceRecord {
	return {
		id: row.id,
		projectId: row.projectId,
		userId: row.userId,
		providerId: row.providerId,
		externalSandboxId: row.externalSandboxId ?? undefined,
		projectType: row.projectType,
		branchName: row.branchName,
		workingDirectory: row.workingDirectory,
		status: row.status,
		cpuLimit: row.cpuLimit,
		memoryLimitMiB: row.memoryLimitMiB,
		timeoutSeconds: row.timeoutSeconds,
		computeSecondsUsed: row.computeSecondsUsed,
		estimatedCreditUsd: row.estimatedCreditUsd,
		previewUrl: row.previewUrl ?? undefined,
		createdAt: toIsoString(row.createdAt),
		updatedAt: toIsoString(row.updatedAt),
		terminatedAt: toOptionalIso(row.terminatedAt),
	};
}

function mapBuildRow(row: HeliosBuildResultRow): HeliosBuildRecord {
	return {
		id: row.id,
		projectId: row.projectId,
		userId: row.userId,
		taskId: row.taskId ?? undefined,
		checkType: row.checkType,
		command: row.command,
		status: row.status,
		exitCode: row.exitCode,
		durationMs: row.durationMs,
		summary: row.stdoutExcerpt ?? row.stderrExcerpt ?? `${row.checkType} ${row.status}`,
		createdAt: toIsoString(row.createdAt),
	};
}

function mapTestRow(row: HeliosTestResultRow): HeliosTestRecord {
	return {
		id: row.id,
		projectId: row.projectId,
		userId: row.userId,
		taskId: row.taskId ?? undefined,
		framework: row.runner,
		command: row.command,
		status: row.status,
		totalCount: row.totalTests,
		passedCount: row.passedTests,
		failedCount: row.failedTests,
		skippedCount: row.skippedTests,
		durationMs: row.durationMs,
		summary: row.stdoutExcerpt ?? `${row.suiteName}: ${row.passedTests}/${row.totalTests} passed`,
		createdAt: toIsoString(row.createdAt),
	};
}

function mapFindingRow(row: HeliosReviewFindingRow): HeliosReviewFindingRecord {
	const reviewerRole: HeliosReviewFindingRecord['reviewerRole'] =
		row.reviewType === 'security_audit' ? 'security_engineer' : 'code_reviewer';
	return {
		id: row.id,
		projectId: row.projectId,
		userId: row.userId,
		taskId: row.taskId ?? undefined,
		reviewerRole,
		reviewerAgentId: row.reviewerAgentId ?? undefined,
		category: row.reviewType,
		severity: row.severity,
		filePath: row.filePath ?? undefined,
		lineNumber: row.lineStart ?? undefined,
		title: row.title,
		description: row.description,
		status: row.status,
		createdAt: toIsoString(row.createdAt),
	};
}

function mapDeploymentRow(row: HeliosDeploymentRow): DeploymentRecord {
	return {
		id: row.id,
		projectId: row.projectId,
		userId: row.userId,
		target: row.target,
		projectType: row.projectType,
		status: row.status,
		environment: row.environment,
		commitSha: row.commitSha ?? undefined,
		branchName: row.branchName ?? undefined,
		deploymentUrl: row.deploymentUrl ?? undefined,
		externalDeploymentId: row.externalDeploymentId ?? undefined,
		compatibilityReport: row.compatibilityReportJson ?? undefined,
		approvalId: row.approvalId ?? undefined,
		logsSummary: row.logsSummary ?? undefined,
		errorMessage: row.errorMessage ?? undefined,
		deployedAt: toOptionalIso(row.deployedAt),
		createdAt: toIsoString(row.createdAt),
		updatedAt: toIsoString(row.updatedAt),
	};
}

function mapMcpServerRow(row: HeliosMcpServerRow): McpServerRegistration {
	return {
		id: row.id,
		userId: row.userId,
		projectId: row.projectId ?? undefined,
		name: row.name,
		description: row.description,
		transport: row.transport,
		endpointUrl: row.endpointUrl ?? undefined,
		command: row.command ?? undefined,
		authType: row.authType,
		secretRefId: row.secretRefId ?? undefined,
		permissions: row.permissionsJson,
		agentRoleAllowlist: row.agentRoleAllowlistJson,
		allowedTools: row.allowedToolsJson,
		deniedTools: row.deniedToolsJson,
		capabilities: row.capabilitiesJson,
		requiresApproval: row.requiresApproval,
		freeOnlyApproved: row.freeOnlyApproved,
		timeoutMs: row.timeoutMs,
		status: row.status,
		lastHealthCheckAt: toOptionalIso(row.lastHealthCheckAt),
		createdAt: toIsoString(row.createdAt),
		updatedAt: toIsoString(row.updatedAt),
	};
}

function mapUsageRow(row: HeliosUsageRecordRow): UsageSnapshot {
	return {
		id: row.id,
		providerId: row.providerId,
		modelId: row.modelId ?? undefined,
		userId: row.userId,
		projectId: row.projectId ?? undefined,
		source: row.source,
		window: row.window,
		windowStart: toIsoString(row.windowStart),
		windowEnd: toIsoString(row.windowEnd),
		requestsUsed: row.requestsUsed,
		requestsLimit: row.requestsLimit ?? undefined,
		inputTokensUsed: row.inputTokensUsed,
		outputTokensUsed: row.outputTokensUsed,
		tokensLimit: row.tokensLimit ?? undefined,
		neuronsUsed: row.neuronsUsed ?? undefined,
		neuronsLimit: row.neuronsLimit ?? undefined,
		computeSecondsUsed: row.computeSecondsUsed ?? undefined,
		computeCreditUsdUsed: row.computeCreditUsdUsed ?? undefined,
		computeCreditUsdLimit: row.computeCreditUsdLimit ?? undefined,
		estimatedOutOfPocketUsd: row.estimatedOutOfPocketUsd,
		rawHeaders: row.rawHeadersJson ?? undefined,
		capturedAt: toIsoString(row.capturedAt),
	};
}

function mapAuditRow(row: HeliosAuditRecordRow): SecurityAuditRecord {
	return {
		id: row.id,
		userId: row.userId ?? undefined,
		projectId: row.projectId ?? undefined,
		taskId: row.taskId ?? undefined,
		category: row.category,
		action: row.action,
		actorType: row.actorType,
		actorId: row.actorId ?? undefined,
		resourceType: row.resourceType,
		resourceId: row.resourceId ?? undefined,
		outcome: row.outcome,
		severity: row.severity,
		summary: row.summary,
		metadata: row.metadataJson ?? {},
		ipAddress: row.ipAddress ?? undefined,
		createdAt: toIsoString(row.createdAt),
	};
}

export class D1HeliosDataStore implements HeliosDataStore {
	private readonly service: HeliosService;

	constructor(env: Env) {
		this.service = new HeliosService(env);
	}

	async createProject(userId: string, project: HeliosProjectRecord): Promise<HeliosProjectRecord> {
		const row = await this.service.createProject(userId, {
			id: project.id,
			name: project.name,
			slug: project.slug,
			description: project.description,
			projectType: project.projectType,
			status: project.status,
			currentSdlcStage: project.currentSdlcStage,
			defaultHarness: project.defaultHarness,
			teamId: project.teamId ?? null,
			linkedAppId: project.linkedAppId ?? null,
			costPolicyJson: project.costPolicy ?? null,
			dataGovernanceJson: project.dataGovernance ?? null,
			metadataJson: project.metadata ?? null,
		});
		return mapProjectRow(row);
	}

	async getProject(userId: string, projectId: string): Promise<HeliosProjectRecord | null> {
		const row = await this.service.getProject(userId, projectId);
		return row ? mapProjectRow(row) : null;
	}

	async getProjectOwner(_projectId: string): Promise<string | null> {
		// In D1, queries are strictly scoped by (id, userId), so cross-tenant reads
		// return null without revealing existence of another tenant's project.
		return null;
	}

	async listProjects(
		userId: string,
		options: { includeArchived?: boolean } = {},
	): Promise<HeliosProjectRecord[]> {
		const rows = await this.service.listProjects(userId, {
			status: options.includeArchived ? undefined : 'active',
			limit: 50,
		});
		return rows.map(mapProjectRow);
	}

	async archiveProject(userId: string, projectId: string): Promise<boolean> {
		const archived = await this.service.archiveProject(userId, projectId);
		return archived !== null;
	}

	async upsertRepository(
		userId: string,
		projectId: string,
		repo: GitHubRepositoryRef,
	): Promise<GitHubRepositoryRef> {
		const row = await this.service.upsertRepository(userId, {
			id: `repo_${crypto.randomUUID()}`,
			projectId,
			provider: 'github',
			owner: repo.owner,
			name: repo.name,
			fullName: repo.fullName,
			defaultBranch: repo.defaultBranch,
			activeBranch: repo.defaultBranch,
			visibility: repo.visibility,
			htmlUrl: repo.htmlUrl,
			cloneUrl: repo.cloneUrl ?? null,
			installationId: repo.installationId ?? null,
			externalRepoId: repo.externalRepoId ?? null,
		});
		return mapRepoRow(row);
	}

	async listRepositories(userId: string, projectId?: string): Promise<GitHubRepositoryRef[]> {
		if (projectId) {
			const rows = await this.service.listProjectRepositories(userId, projectId);
			return rows.map(mapRepoRow);
		}
		const projects = await this.service.listProjects(userId, { limit: 15 });
		const nested = await Promise.all(
			projects.map((p) => this.service.listProjectRepositories(userId, p.id)),
		);
		return nested.flat().map(mapRepoRow);
	}

	async createTask(userId: string, task: TaskNode): Promise<TaskNode> {
		const row = await this.service.createTask(userId, {
			id: task.id,
			projectId: task.projectId,
			parentTaskId: task.parentTaskId ?? null,
			title: task.title,
			description: task.description,
			sdlcStage: task.sdlcStage,
			state: task.state,
			priority: task.priority,
			assignedAgentId: null,
			assignedRoleId: task.assignedRoleId ?? null,
			harness: task.harness ?? null,
			inputPayloadJson: task.inputPayload,
			outputPayloadJson: task.outputPayload ?? null,
			verificationEvidenceJson: task.verificationEvidence ?? null,
			retryCount: task.retryCount,
			maxRetries: task.maxRetries,
			tokenBudget: task.tokenBudget ?? null,
			tokensUsed: task.tokensUsed,
			waitingReason: task.waitingReason ?? null,
			resumeAfter: task.resumeAfter ? new Date(task.resumeAfter) : null,
			errorMessage: task.errorMessage ?? null,
			positionX: task.position?.x ?? null,
			positionY: task.position?.y ?? null,
		});
		return mapTaskRow(row);
	}

	async getTask(userId: string, taskId: string): Promise<TaskNode | null> {
		const row = await this.service.getTask(userId, taskId);
		return row ? mapTaskRow(row) : null;
	}

	async getTaskOwner(_taskId: string): Promise<string | null> {
		return null;
	}

	async listTasks(
		userId: string,
		filter: { projectId?: string; state?: TaskState; sdlcStage?: SdlcStage } = {},
	): Promise<TaskNode[]> {
		if (filter.projectId) {
			const rows = await this.service.listProjectTasks(userId, filter.projectId, {
				state: filter.state,
				sdlcStage: filter.sdlcStage,
			});
			return rows.map(mapTaskRow);
		}
		const projects = await this.service.listProjects(userId, { limit: 15 });
		const nested = await Promise.all(
			projects.map((p) =>
				this.service.listProjectTasks(userId, p.id, {
					state: filter.state,
					sdlcStage: filter.sdlcStage,
				}),
			),
		);
		return nested.flat().map(mapTaskRow);
	}

	async updateTask(
		userId: string,
		taskId: string,
		patch: Partial<Pick<TaskNode, 'state' | 'sdlcStage' | 'outputPayload' | 'verificationEvidence' | 'tokensUsed' | 'retryCount' | 'waitingReason' | 'resumeAfter' | 'errorMessage' | 'startedAt' | 'completedAt'>>,
	): Promise<TaskNode | null> {
		const existing = await this.service.getTask(userId, taskId);
		if (!existing) return null;
		const row = await this.service.updateTaskState(userId, taskId, {
			state: patch.state ?? existing.state,
			outputPayloadJson: patch.outputPayload,
			verificationEvidenceJson: patch.verificationEvidence,
			tokensUsed: patch.tokensUsed,
			retryCount: patch.retryCount,
			waitingReason: patch.waitingReason === undefined ? undefined : patch.waitingReason,
			resumeAfter:
				patch.resumeAfter === undefined
					? undefined
					: patch.resumeAfter
						? new Date(patch.resumeAfter)
						: null,
			errorMessage: patch.errorMessage === undefined ? undefined : patch.errorMessage,
		});
		return row ? mapTaskRow(row) : null;
	}

	async addTaskDependency(userId: string, dep: TaskDependency): Promise<TaskDependency> {
		const row = await this.service.addTaskDependency(
			userId,
			dep.projectId,
			dep.taskId,
			dep.dependsOnTaskId,
			dep.dependencyType,
		);
		return mapDependencyRow(row);
	}

	async listTaskDependencies(userId: string, projectId?: string): Promise<TaskDependency[]> {
		if (projectId) {
			const graph = await this.service.getTaskGraph(userId, projectId);
			return graph ? graph.dependencies.map(mapDependencyRow) : [];
		}
		const projects = await this.service.listProjects(userId, { limit: 15 });
		const graphs = await Promise.all(
			projects.map((p) => this.service.getTaskGraph(userId, p.id)),
		);
		return graphs.flatMap((g) => (g ? g.dependencies.map(mapDependencyRow) : []));
	}

	async recordEvent(userId: string, event: WorkflowEvent): Promise<WorkflowEvent> {
		const row = await this.service.recordEvent(userId, {
			id: event.id,
			projectId: event.projectId,
			taskId: event.taskId ?? null,
			sessionId: event.sessionId ?? null,
			workflowInstanceId: event.workflowInstanceId ?? null,
			eventType: event.eventType,
			actorType: event.actorType,
			actorId: event.actorId ?? null,
			fromState: event.fromState ?? null,
			toState: event.toState ?? null,
			payloadJson: event.payload,
		});
		return mapEventRow(row);
	}

	async listEvents(userId: string, projectId?: string, limit = 100): Promise<WorkflowEvent[]> {
		if (projectId) {
			const rows = await this.service.listProjectEvents(userId, projectId, limit);
			return rows.map(mapEventRow);
		}
		const projects = await this.service.listProjects(userId, { limit: 10 });
		const nested = await Promise.all(
			projects.map((p) => this.service.listProjectEvents(userId, p.id, 20)),
		);
		return nested.flat().map(mapEventRow).slice(0, limit);
	}

	async createApproval(userId: string, approval: ApprovalRequest): Promise<ApprovalRequest> {
		const row = await this.service.createApproval(userId, {
			id: approval.id,
			projectId: approval.projectId,
			taskId: approval.taskId ?? null,
			sessionId: approval.sessionId ?? null,
			actionType: approval.actionType,
			title: approval.title,
			description: approval.description,
			requestedBy: approval.requestedBy,
			status: approval.status,
			riskLevel: approval.riskLevel,
			diffSummary: approval.diffSummary ?? null,
			payloadJson: approval.payload,
			expiresAt: approval.expiresAt ? new Date(approval.expiresAt) : null,
		});
		return mapApprovalRow(row);
	}

	async getApproval(userId: string, approvalId: string): Promise<ApprovalRequest | null> {
		const pending = await this.service.listPendingApprovals(userId);
		const found = pending.find((a) => a.id === approvalId);
		return found ? mapApprovalRow(found) : null;
	}

	async listApprovals(
		userId: string,
		filter: { projectId?: string; taskId?: string; status?: ApprovalRequest['status'] } = {},
	): Promise<ApprovalRequest[]> {
		const rows = await this.service.listPendingApprovals(userId, filter.projectId);
		return rows
			.map(mapApprovalRow)
			.filter((a) => (!filter.taskId || a.taskId === filter.taskId) && (!filter.status || a.status === filter.status));
	}

	async decideApproval(
		userId: string,
		approvalId: string,
		decision: { status: 'approved' | 'rejected' | 'cancelled'; decidedBy: string; comment?: string },
	): Promise<ApprovalRequest | null> {
		const row = await this.service.decideApproval(userId, approvalId, {
			status: decision.status,
			decidedBy: decision.decidedBy,
			decisionComment: decision.comment,
		});
		return row ? mapApprovalRow(row) : null;
	}

	async saveCustomAgent(userId: string, agent: AgentDefinition): Promise<AgentDefinition> {
		const row = await this.service.upsertAgent({
			id: agent.id,
			userId,
			roleId: agent.roleId,
			isCustom: agent.isCustom,
			name: agent.name,
			description: agent.description,
			systemInstructions: agent.systemInstructions,
			modelRequirementsJson: agent.modelRequirements,
			harnessPreference: agent.harnessPreference,
			fallbackHarnessesJson: agent.fallbackHarnesses,
			allowedToolsJson: agent.allowedTools,
			mcpServerAllowlistJson: agent.mcpServerAllowlist,
			workspacePermissions: agent.workspacePermissions,
			maxExecutionSteps: agent.maxExecutionSteps,
			tokenBudget: agent.tokenBudget,
			retryBudget: agent.retryBudget,
			inputSchemaJson: agent.inputSchemaJson,
			outputSchemaJson: agent.outputSchemaJson,
			approvalRequirementsJson: agent.approvalRequirements,
			enabled: agent.enabled,
			version: agent.version,
		});
		return mapAgentRow(row);
	}

	async listCustomAgents(userId: string): Promise<AgentDefinition[]> {
		const rows = await this.service.listAgents(userId);
		return rows.map(mapAgentRow);
	}

	async saveCustomTeam(userId: string, team: AgentTeamDefinition): Promise<AgentTeamDefinition> {
		const row = await this.service.createAgentTeam(userId, {
			id: team.id,
			name: team.name,
			description: team.description,
			membersJson: team.members,
			coordinationMode: team.coordinationMode,
			maxConcurrentAgents: team.maxConcurrentAgents,
			defaultHarness: team.defaultHarness,
			isDefault: team.isDefault,
		});
		return mapTeamRow(row);
	}

	async listCustomTeams(userId: string): Promise<AgentTeamDefinition[]> {
		const rows = await this.service.listAgentTeams(userId);
		return rows.map(mapTeamRow);
	}

	async createWorkspace(
		userId: string,
		workspace: HeliosWorkspaceRecord,
	): Promise<HeliosWorkspaceRecord> {
		const row = await this.service.createWorkspace(userId, {
			id: workspace.id,
			projectId: workspace.projectId,
			providerId: workspace.providerId,
			externalSandboxId: workspace.externalSandboxId ?? null,
			projectType: workspace.projectType,
			branchName: workspace.branchName,
			workingDirectory: workspace.workingDirectory,
			status: workspace.status,
			cpuLimit: workspace.cpuLimit,
			memoryLimitMiB: workspace.memoryLimitMiB,
			timeoutSeconds: workspace.timeoutSeconds,
			computeSecondsUsed: workspace.computeSecondsUsed,
			estimatedCreditUsd: workspace.estimatedCreditUsd,
			previewUrl: workspace.previewUrl ?? null,
		});
		return mapWorkspaceRow(row);
	}

	async getWorkspace(userId: string, workspaceId: string): Promise<HeliosWorkspaceRecord | null> {
		const workspaces = await this.listWorkspaces(userId);
		return workspaces.find((w) => w.id === workspaceId) ?? null;
	}

	async listWorkspaces(userId: string, projectId?: string): Promise<HeliosWorkspaceRecord[]> {
		if (projectId) {
			const rows = await this.service.listProjectWorkspaces(userId, projectId);
			return rows.map(mapWorkspaceRow);
		}
		const projects = await this.service.listProjects(userId, { limit: 15 });
		const nested = await Promise.all(
			projects.map((p) => this.service.listProjectWorkspaces(userId, p.id)),
		);
		return nested.flat().map(mapWorkspaceRow);
	}

	async terminateWorkspace(
		userId: string,
		workspaceId: string,
	): Promise<HeliosWorkspaceRecord | null> {
		const row = await this.service.updateWorkspace(userId, workspaceId, {
			status: 'terminated',
			terminatedAt: new Date(),
		});
		return row ? mapWorkspaceRow(row) : null;
	}

	async recordBuild(userId: string, build: HeliosBuildRecord): Promise<HeliosBuildRecord> {
		const checkType: HeliosBuildResultRow['checkType'] =
			build.checkType === 'static_analysis' ? 'lint' : build.checkType;
		const status: HeliosBuildResultRow['status'] =
			build.status === 'not_run' ? 'skipped' : build.status;
		const row = await this.service.recordBuildResult(userId, {
			id: build.id,
			projectId: build.projectId,
			taskId: build.taskId ?? null,
			checkType,
			command: build.command,
			status,
			exitCode: build.exitCode ?? (status === 'passed' ? 0 : 1),
			durationMs: build.durationMs ?? 0,
			stdoutExcerpt: build.summary,
		});
		return mapBuildRow(row);
	}

	async listBuilds(userId: string, projectId?: string): Promise<HeliosBuildRecord[]> {
		const targetProjects = projectId
			? [projectId]
			: (await this.service.listProjects(userId, { limit: 10 })).map((p) => p.id);
		const summaries = await Promise.all(
			targetProjects.map((pid) => this.service.getProjectVerificationSummary(userId, pid)),
		);
		const results: HeliosBuildRecord[] = [];
		for (const s of summaries) {
			if (s.latestBuild) results.push(mapBuildRow(s.latestBuild));
			if (s.latestTypecheck) results.push(mapBuildRow(s.latestTypecheck));
			if (s.latestLint) results.push(mapBuildRow(s.latestLint));
		}
		return results;
	}

	async recordTest(userId: string, test: HeliosTestRecord): Promise<HeliosTestRecord> {
		const status: HeliosTestResultRow['status'] =
			test.status === 'not_run' ? 'skipped' : test.status;
		const row = await this.service.recordTestResult(userId, {
			id: test.id,
			projectId: test.projectId,
			taskId: test.taskId ?? null,
			suiteName: test.framework,
			runner: test.framework,
			command: test.command,
			status,
			totalTests: test.totalCount,
			passedTests: test.passedCount,
			failedTests: test.failedCount,
			skippedTests: test.skippedCount,
			durationMs: test.durationMs ?? 0,
			stdoutExcerpt: test.summary,
		});
		return mapTestRow(row);
	}

	async listTests(userId: string, projectId?: string): Promise<HeliosTestRecord[]> {
		const targetProjects = projectId
			? [projectId]
			: (await this.service.listProjects(userId, { limit: 10 })).map((p) => p.id);
		const summaries = await Promise.all(
			targetProjects.map((pid) => this.service.getProjectVerificationSummary(userId, pid)),
		);
		const results: HeliosTestRecord[] = [];
		for (const s of summaries) {
			if (s.latestTest) results.push(mapTestRow(s.latestTest));
		}
		return results;
	}

	async recordFinding(
		userId: string,
		finding: HeliosReviewFindingRecord,
	): Promise<HeliosReviewFindingRecord> {
		const reviewType: HeliosReviewFindingRow['reviewType'] =
			finding.reviewerRole === 'security_engineer' ? 'security_audit' : 'code_review';
		const row = await this.service.recordReviewFinding(userId, {
			id: finding.id,
			projectId: finding.projectId,
			taskId: finding.taskId ?? null,
			reviewerAgentId: finding.reviewerAgentId ?? null,
			reviewType,
			severity: finding.severity,
			filePath: finding.filePath ?? null,
			lineStart: finding.lineNumber ?? null,
			title: finding.title,
			description: finding.description,
			status: finding.status,
		});
		return mapFindingRow(row);
	}

	async listFindings(userId: string, projectId?: string): Promise<HeliosReviewFindingRecord[]> {
		const targetProjects = projectId
			? [projectId]
			: (await this.service.listProjects(userId, { limit: 10 })).map((p) => p.id);
		const summaries = await Promise.all(
			targetProjects.map((pid) => this.service.getProjectVerificationSummary(userId, pid)),
		);
		return summaries.flatMap((s) => s.openFindings.map(mapFindingRow));
	}

	async saveDeployment(userId: string, deployment: DeploymentRecord): Promise<DeploymentRecord> {
		const existing = await this.getDeployment(userId, deployment.id);
		if (existing) {
			const updated = await this.service.updateDeployment(userId, deployment.id, {
				status: deployment.status,
				deploymentUrl: deployment.deploymentUrl ?? null,
				externalDeploymentId: deployment.externalDeploymentId ?? null,
				compatibilityReportJson: deployment.compatibilityReport ?? null,
				approvalId: deployment.approvalId ?? null,
				logsSummary: deployment.logsSummary ?? null,
				errorMessage: deployment.errorMessage ?? null,
				deployedAt: deployment.deployedAt ? new Date(deployment.deployedAt) : null,
			});
			return updated ? mapDeploymentRow(updated) : deployment;
		}
		const row = await this.service.createDeployment(userId, {
			id: deployment.id,
			projectId: deployment.projectId,
			target: deployment.target,
			projectType: deployment.projectType,
			status: deployment.status,
			environment: deployment.environment,
			commitSha: deployment.commitSha ?? null,
			branchName: deployment.branchName ?? null,
			deploymentUrl: deployment.deploymentUrl ?? null,
			externalDeploymentId: deployment.externalDeploymentId ?? null,
			compatibilityReportJson: deployment.compatibilityReport ?? null,
			approvalId: deployment.approvalId ?? null,
			logsSummary: deployment.logsSummary ?? null,
			errorMessage: deployment.errorMessage ?? null,
			deployedAt: deployment.deployedAt ? new Date(deployment.deployedAt) : null,
		});
		return mapDeploymentRow(row);
	}

	async getDeployment(userId: string, deploymentId: string): Promise<DeploymentRecord | null> {
		const deployments = await this.listDeployments(userId);
		return deployments.find((d) => d.id === deploymentId) ?? null;
	}

	async listDeployments(userId: string, projectId?: string): Promise<DeploymentRecord[]> {
		if (projectId) {
			const rows = await this.service.listProjectDeployments(userId, projectId, 25);
			return rows.map(mapDeploymentRow);
		}
		const projects = await this.service.listProjects(userId, { limit: 15 });
		const nested = await Promise.all(
			projects.map((p) => this.service.listProjectDeployments(userId, p.id, 10)),
		);
		return nested.flat().map(mapDeploymentRow);
	}

	async saveMcpServer(
		userId: string,
		server: McpServerRegistration,
	): Promise<McpServerRegistration> {
		const row = await this.service.upsertMcpServer(userId, {
			id: server.id,
			projectId: server.projectId ?? null,
			name: server.name,
			description: server.description,
			transport: server.transport,
			endpointUrl: server.endpointUrl ?? null,
			command: server.command ?? null,
			authType: server.authType,
			secretRefId: server.secretRefId ?? null,
			permissionsJson: server.permissions,
			agentRoleAllowlistJson: server.agentRoleAllowlist,
			allowedToolsJson: server.allowedTools,
			deniedToolsJson: server.deniedTools,
			capabilitiesJson: server.capabilities,
			requiresApproval: server.requiresApproval,
			freeOnlyApproved: server.freeOnlyApproved,
			timeoutMs: server.timeoutMs,
			status: server.status,
			lastHealthCheckAt: server.lastHealthCheckAt ? new Date(server.lastHealthCheckAt) : null,
		});
		return mapMcpServerRow(row);
	}

	async listMcpServers(userId: string, projectId?: string): Promise<McpServerRegistration[]> {
		const rows = await this.service.listMcpServers(userId, projectId);
		return rows.map(mapMcpServerRow);
	}

	async recordUsageSnapshot(userId: string, snapshot: UsageSnapshot): Promise<void> {
		await this.service.recordUsage(userId, {
			id: snapshot.id,
			providerId: snapshot.providerId,
			modelId: snapshot.modelId ?? null,
			projectId: snapshot.projectId ?? null,
			source: snapshot.source,
			window: snapshot.window,
			windowStart: new Date(snapshot.windowStart),
			windowEnd: new Date(snapshot.windowEnd),
			requestsUsed: snapshot.requestsUsed,
			requestsLimit: snapshot.requestsLimit ?? null,
			inputTokensUsed: snapshot.inputTokensUsed,
			outputTokensUsed: snapshot.outputTokensUsed,
			tokensLimit: snapshot.tokensLimit ?? null,
			neuronsUsed: snapshot.neuronsUsed ?? null,
			neuronsLimit: snapshot.neuronsLimit ?? null,
			computeSecondsUsed: snapshot.computeSecondsUsed ?? null,
			computeCreditUsdUsed: snapshot.computeCreditUsdUsed ?? null,
			computeCreditUsdLimit: snapshot.computeCreditUsdLimit ?? null,
			estimatedOutOfPocketUsd: snapshot.estimatedOutOfPocketUsd,
			rawHeadersJson: snapshot.rawHeaders ?? null,
		});
	}

	async listUsageSnapshots(userId: string, limit = 100): Promise<UsageSnapshot[]> {
		const rows = await this.service.listUsageRecords(userId, { limit });
		return rows.map(mapUsageRow);
	}

	async getUserSettings(userId: string): Promise<HeliosUserSettingsRecord | null> {
		const row = await this.service.getCostControl(userId);
		if (!row) return null;
		return {
			policy: row.policyJson,
			killSwitch: row.killSwitchJson,
			dataGovernance: row.dataGovernanceJson,
		};
	}

	async saveUserSettings(
		userId: string,
		settings: HeliosUserSettingsRecord,
	): Promise<HeliosUserSettingsRecord> {
		await this.service.upsertCostControl(userId, {
			id: `cc:user:${userId}`,
			scope: 'user',
			projectId: null,
			policy: settings.policy,
			killSwitch: settings.killSwitch,
			dataGovernance: settings.dataGovernance,
			updatedBy: userId,
		});
		return settings;
	}

	async writeAudit(record: SecurityAuditRecord): Promise<SecurityAuditRecord> {
		const row = await this.service.writeAuditRecord({
			id: record.id,
			userId: record.userId ?? null,
			projectId: record.projectId ?? null,
			taskId: record.taskId ?? null,
			category: record.category,
			action: record.action,
			actorType: record.actorType,
			actorId: record.actorId ?? null,
			resourceType: record.resourceType,
			resourceId: record.resourceId ?? null,
			outcome: record.outcome,
			severity: record.severity,
			summary: record.summary,
			metadataJson: record.metadata,
			ipAddress: record.ipAddress ?? null,
		});
		return mapAuditRow(row);
	}

	async listAudits(
		userId: string,
		filter: { projectId?: string; category?: SecurityAuditCategory; severity?: AuditSeverity; limit?: number } = {},
	): Promise<SecurityAuditRecord[]> {
		const rows = await this.service.listAuditRecords(userId, filter);
		return rows.map(mapAuditRow);
	}
}

// ========================================
// CONTROL PLANE RUNTIME ORCHESTRATOR
// ========================================

export interface HeliosRuntimeOptions {
	readonly store?: HeliosDataStore;
	readonly costPolicyEngine?: CostPolicyEngine;
	readonly modelRegistry?: ModelRegistry;
	readonly quotaLedger?: QuotaLedger;
	readonly quotaCoordinator?: QuotaCoordinatorClient;
	readonly adapters?: Partial<Record<InferenceProviderId, InferenceProviderAdapter>>;
	readonly deploymentProviders?: DeploymentProvider[];
	readonly githubClient?: HeliosGitHubClient;
	readonly webhookProcessor?: GitHubWebhookProcessor;
	readonly sandboxTokenService?: SandboxTokenService;
	readonly previewManager?: PreviewManager;
	readonly fetchFn?: typeof fetch;
	readonly controlPlaneOrigin?: string;
}

export class HeliosControlPlaneRuntime {
	readonly heliosEnv: HeliosEnv;
	readonly rawEnv: Env;
	readonly store: HeliosDataStore;
	readonly costPolicyEngine: CostPolicyEngine;
	readonly modelRegistry: ModelRegistry;
	readonly quotaLedger: QuotaLedger;
	readonly quotaCoordinator: QuotaCoordinatorClient;
	readonly quotaDoStub?: HeliosQuotaCoordinatorRpcStub;
	readonly intelligenceRouter: IntelligenceRouter;
	readonly agentOrg: AgentOrgRegistry;
	readonly executionRouter: ExecutionRouter;
	readonly previewManager: PreviewManager;
	readonly analyzer: ProjectCompatibilityAnalyzer;
	readonly deploymentManager: DeploymentManager;
	readonly mcpRegistry: McpPermissionRegistry;
	readonly tenantGuard: TenantIsolationGuard;
	readonly secretRedactor: SecretRedactor;
	readonly dataGovernanceGuard: DataGovernanceGuard;
	readonly sandboxTokenService: SandboxTokenService;
	readonly webhookProcessor?: GitHubWebhookProcessor;
	readonly githubClient?: HeliosGitHubClient;

	private routingPolicy: RoutingPolicy;
	private readonly bootstrappedMcpUsers = new Set<string>();
	private readonly recentWebhookEvents: GitHubWebhookEvent[] = [];
	private readonly recordedPullRequests = new Map<string, GitHubPullRequestSummary[]>();

	constructor(env: Env, options: HeliosRuntimeOptions = {}) {
		this.rawEnv = env;
		this.heliosEnv = extractHeliosEnv(env);

		this.store =
			options.store ??
			(this.heliosEnv.DB ? new D1HeliosDataStore(env) : new InMemoryHeliosDataStore());

		const resolvedPolicy = resolveHeliosCostPolicy(env);
		this.costPolicyEngine =
			options.costPolicyEngine ??
			new CostPolicyEngine({
				policy: resolvedPolicy,
				modalVerifiedZeroSpend: isModalZeroSpendVerified(this.heliosEnv),
			});

		this.modelRegistry = options.modelRegistry ?? new ModelRegistry();

		const quotaBundle = createQuotaCoordinatorClient(this.heliosEnv, options.quotaLedger);
		this.quotaLedger = quotaBundle.ledger;
		this.quotaDoStub = quotaBundle.doStub;
		this.quotaCoordinator = options.quotaCoordinator ?? quotaBundle.client;

		this.routingPolicy = RoutingPolicySchema.parse({
			...DEFAULT_FREE_ROUTING_POLICY,
			enforceFreeOnly: this.costPolicyEngine.getPolicy().FREE_ONLY,
		});

		const adapters = buildAdaptersFromEnv(this.heliosEnv, {
			fetchFn: options.fetchFn,
			overrideAdapters: options.adapters,
		});

		this.intelligenceRouter = new IntelligenceRouter({
			costPolicyEngine: this.costPolicyEngine,
			registry: this.modelRegistry,
			quotaCoordinator: this.quotaCoordinator,
			adapters,
			defaultRoutingPolicy: this.routingPolicy,
			aiGateway: resolveAIGatewayConfig(this.heliosEnv),
		});

		this.agentOrg = new AgentOrgRegistry();
		this.tenantGuard = new TenantIsolationGuard();
		this.secretRedactor = new SecretRedactor();
		this.dataGovernanceGuard = new DataGovernanceGuard();

		const currentPolicy = this.costPolicyEngine.getPolicy();

		// Execution Router with real free-tier & optional providers
		const modalUrl = resolveModalGatewayUrl(this.heliosEnv);
		const modalSecret = resolveModalGatewaySecret(this.heliosEnv);
		const executionProviders = [
			...(modalUrl && modalSecret
				? [
						new ModalSandboxAdapter({
							gatewayUrl: modalUrl,
							gatewaySecret: modalSecret,
							verifiedZeroSpend: isModalZeroSpendVerified(this.heliosEnv),
							workspaceSpendLimitUsd: currentPolicy.modalWorkspaceSpendLimitUsd,
							monthlyCreditCapUsd: currentPolicy.modalWorkspaceBudgetUsd,
							costPolicy: currentPolicy,
							fetchImpl: options.fetchFn,
						}),
					]
				: []),
			new E2BSandboxAdapter({
				apiKey: this.heliosEnv.E2B_API_KEY,
				costPolicy: currentPolicy,
				fetchImpl: options.fetchFn,
			}),
			new LocalWslRunnerAdapter({
				enabled: Boolean(this.heliosEnv.LOCAL_WSL_RUNNER_URL),
				runnerUrl: this.heliosEnv.LOCAL_WSL_RUNNER_URL,
				runnerToken: this.heliosEnv.LOCAL_WSL_RUNNER_TOKEN,
				fetchImpl: options.fetchFn,
			}),
			new GitHubActionsCiAdapter({
				token: this.heliosEnv.GITHUB_TOKEN,
				costPolicy: currentPolicy,
				fetchImpl: options.fetchFn,
			}),
		];

		this.executionRouter = new ExecutionRouter({
			costPolicy: currentPolicy,
			providers: executionProviders,
		});

		const signingSecret =
			this.heliosEnv.HELIOS_PREVIEW_SIGNING_SECRET ??
			this.heliosEnv.HELIOS_SANDBOX_TOKEN_SECRET ??
			this.heliosEnv.JWT_SECRET ??
			'helios-ephemeral-preview-signing-key-dev';
		this.previewManager =
			options.previewManager ??
			new PreviewManager({
				signingSecret:
					signingSecret.length >= 16
						? signingSecret
						: `${signingSecret}-helios-padded-secret`,
				controlPlaneOrigin: resolveControlPlaneOrigin(
					this.heliosEnv,
					options.controlPlaneOrigin,
				),
				modalProvider: this.executionRouter.getProvider('modal'),
			});

		this.analyzer = new ProjectCompatibilityAnalyzer();

		const deploymentStore: DeploymentStore = {
			save: async (record) => {
				await this.store.saveDeployment(record.userId, record);
			},
			getById: async () => undefined,
			listByProject: async () => [],
		};

		const defaultDeploymentProviders: DeploymentProvider[] = options.deploymentProviders ?? [
			...(this.heliosEnv.CLOUDFLARE_ACCOUNT_ID && this.heliosEnv.CLOUDFLARE_API_TOKEN
				? [
						new CloudflareWorkersAssetsProvider({
							accountId: this.heliosEnv.CLOUDFLARE_ACCOUNT_ID,
							apiToken: this.heliosEnv.CLOUDFLARE_API_TOKEN,
							workersSubdomain: this.heliosEnv.CLOUDFLARE_ACCOUNT_ID,
							fetchImpl: options.fetchFn,
						}),
						new CloudflarePagesProvider({
							accountId: this.heliosEnv.CLOUDFLARE_ACCOUNT_ID,
							apiToken: this.heliosEnv.CLOUDFLARE_API_TOKEN,
							fetchImpl: options.fetchFn,
						}),
					]
				: []),
			...(this.heliosEnv.GITHUB_TOKEN
				? [
						new GitHubPagesProvider({
							token: this.heliosEnv.GITHUB_TOKEN,
							fetchImpl: options.fetchFn,
						}),
					]
				: []),
		];

		this.deploymentManager = new DeploymentManager({
			analyzer: this.analyzer,
			providers: defaultDeploymentProviders,
			store: deploymentStore,
			costPolicy: currentPolicy,
		});

		this.mcpRegistry = new McpPermissionRegistry({
			tenantGuard: this.tenantGuard,
			secretRedactor: this.secretRedactor,
			freeOnlyDefault: currentPolicy.FREE_ONLY,
		});

		const sandboxSecret =
			this.heliosEnv.HELIOS_SANDBOX_TOKEN_SECRET ??
			this.heliosEnv.JWT_SECRET ??
			'helios-sandbox-token-dev-secret-key';
		this.sandboxTokenService =
			options.sandboxTokenService ??
			new SandboxTokenService({
				signingSecret:
					sandboxSecret.length >= 16
						? sandboxSecret
						: `${sandboxSecret}-helios-sandbox-pad`,
			});

		if (options.webhookProcessor) {
			this.webhookProcessor = options.webhookProcessor;
		} else if (
			this.heliosEnv.GITHUB_WEBHOOK_SECRET &&
			this.heliosEnv.GITHUB_WEBHOOK_SECRET.length >= 12
		) {
			this.webhookProcessor = new GitHubWebhookProcessor({
				webhookSecret: this.heliosEnv.GITHUB_WEBHOOK_SECRET,
				deliveryStore: new InMemoryWebhookDeliveryStore(),
			});
		}

		if (this.webhookProcessor) {
			this.webhookProcessor.on('*', (event) => {
				this.recordWebhookEvent(event);
			});
		}

		if (options.githubClient) {
			this.githubClient = options.githubClient;
		} else if (
			this.heliosEnv.GITHUB_APP_ID &&
			this.heliosEnv.GITHUB_APP_PRIVATE_KEY &&
			this.heliosEnv.GITHUB_APP_INSTALLATION_ID
		) {
			const installationId = Number(this.heliosEnv.GITHUB_APP_INSTALLATION_ID);
			if (Number.isInteger(installationId) && installationId > 0) {
				this.githubClient = new HeliosGitHubClient({
					auth: {
						mode: 'app',
						appId: this.heliosEnv.GITHUB_APP_ID,
						privateKey: this.heliosEnv.GITHUB_APP_PRIVATE_KEY,
						installationId,
					},
					fetchImpl: options.fetchFn,
				});
			}
		} else if (this.heliosEnv.GITHUB_TOKEN) {
			this.githubClient = new HeliosGitHubClient({
				auth: {
					mode: 'pat',
					token: this.heliosEnv.GITHUB_TOKEN,
				},
				fetchImpl: options.fetchFn,
			});
		}
	}

	getRoutingPolicy(): RoutingPolicy {
		return { ...this.routingPolicy };
	}

	updateRoutingPolicy(patch: Partial<RoutingPolicy>): RoutingPolicy {
		const enforceFreeOnly = this.costPolicyEngine.getPolicy().FREE_ONLY
			? true
			: (patch.enforceFreeOnly ?? this.routingPolicy.enforceFreeOnly);
		this.routingPolicy = RoutingPolicySchema.parse({
			...this.routingPolicy,
			...patch,
			enforceFreeOnly,
		});
		return this.getRoutingPolicy();
	}

	async applyKillSwitch(
		userId: string,
		input: {
			scope: 'global' | 'provider';
			providerId?: string;
			active: boolean;
			reason?: string;
			autoResumeAt?: string;
		},
	): Promise<KillSwitchState> {
		let nextState: KillSwitchState;
		const quotaUpdate: KillSwitchUpdate = {
			triggeredBy: userId,
		};

		if (input.scope === 'global') {
			nextState = this.costPolicyEngine.setGlobalKillSwitch(input.active, {
				reason: input.reason,
				triggeredBy: userId,
			});
			quotaUpdate.globalHalted = input.active;
			quotaUpdate.globalReason = input.reason;
		} else {
			if (!input.providerId) {
				throw new Error('providerId is required when scope is "provider".');
			}
			nextState = this.costPolicyEngine.setProviderKillSwitch(input.providerId, input.active, {
				reason: input.reason,
				triggeredBy: userId,
				autoResumeAt: input.autoResumeAt,
			});
			quotaUpdate.providerId = input.providerId as InferenceProviderId;
			quotaUpdate.providerDisabled = input.active;
			quotaUpdate.providerReason = input.reason;
			quotaUpdate.autoResumeAt = input.autoResumeAt;
		}

		this.quotaLedger.setKillSwitch(quotaUpdate);
		if (this.quotaDoStub) {
			await this.quotaDoStub.setKillSwitch(quotaUpdate);
		}

		const existingSettings = await this.store.getUserSettings(userId);
		await this.store.saveUserSettings(userId, {
			policy: existingSettings?.policy ?? this.costPolicyEngine.getPolicy(),
			killSwitch: nextState,
			dataGovernance: existingSettings?.dataGovernance ?? DEFAULT_DATA_GOVERNANCE_POLICY,
		});

		await this.writeRedactedAudit({
			id: `audit_${crypto.randomUUID()}`,
			userId,
			category: 'kill_switch',
			action:
				input.scope === 'global'
					? input.active
						? 'kill_switch.global_engaged'
						: 'kill_switch.global_released'
					: input.active
						? 'kill_switch.provider_disabled'
						: 'kill_switch.provider_enabled',
			actorType: 'user',
			actorId: userId,
			resourceType: 'kill_switch',
			resourceId: input.scope === 'global' ? 'global' : input.providerId,
			outcome: 'allowed',
			severity: input.active ? 'high' : 'info',
			summary:
				input.scope === 'global'
					? `Global kill switch ${input.active ? 'ENGAGED' : 'RELEASED'}${input.reason ? `: ${input.reason}` : ''}`
					: `Provider '${input.providerId}' kill switch ${input.active ? 'ENGAGED' : 'RELEASED'}`,
			metadata: {
				scope: input.scope,
				providerId: input.providerId ?? null,
				active: input.active,
				reason: input.reason ?? null,
			},
			createdAt: new Date().toISOString(),
		});

		return nextState;
	}

	async ensureBuiltInMcpServers(userId: string): Promise<McpServerRegistration[]> {
		if (!this.bootstrappedMcpUsers.has(userId)) {
			const catalogEntries = createBuiltInMcpCatalog({ userId });
			for (const entry of catalogEntries) {
				if (!this.mcpRegistry.getServer(entry.registration.id)) {
					this.mcpRegistry.registerServer(entry.registration, {
						localHandler: entry.localHandler,
						egressAllowedDomains: entry.egressAllowedDomains,
						validateEndpoint: false,
					});
				}
			}
			for (const policy of createDefaultAgentMcpPolicies()) {
				this.mcpRegistry.setAgentPolicy(policy);
			}
			this.bootstrappedMcpUsers.add(userId);
		}

		const persisted = await this.store.listMcpServers(userId);
		for (const server of persisted) {
			if (!this.mcpRegistry.getServer(server.id)) {
				this.mcpRegistry.registerServer(server, { validateEndpoint: false });
			}
		}

		const merged = new Map<string, McpServerRegistration>();
		for (const server of this.mcpRegistry.listServersForContext({ userId })) {
			merged.set(server.id, server);
		}
		for (const server of persisted) {
			merged.set(server.id, server);
		}
		return [...merged.values()];
	}

	recordWebhookEvent(event: GitHubWebhookEvent): void {
		this.recentWebhookEvents.push(event);
		if (this.recentWebhookEvents.length > 50) {
			this.recentWebhookEvents.splice(0, this.recentWebhookEvents.length - 50);
		}
	}

	getRecentWebhookEvents(): GitHubWebhookEvent[] {
		return [...this.recentWebhookEvents].reverse();
	}

	recordPullRequest(userId: string, pr: GitHubPullRequestSummary): void {
		const list = this.recordedPullRequests.get(userId) ?? [];
		list.unshift(pr);
		this.recordedPullRequests.set(userId, list.slice(0, 50));
	}

	listRecordedPullRequests(userId: string): GitHubPullRequestSummary[] {
		return [...(this.recordedPullRequests.get(userId) ?? [])];
	}

	async writeRedactedAudit(record: SecurityAuditRecord): Promise<SecurityAuditRecord> {
		const redactedSummary = this.secretRedactor.redact(record.summary, {
			targetContext: 'audit',
			fieldPath: 'summary',
		}).redactedText;
		const redactedMeta = this.secretRedactor.redactObject(record.metadata, {
			targetContext: 'audit',
			fieldPath: 'metadata',
		}).redactedValue;

		return this.store.writeAudit({
			...record,
			summary: redactedSummary,
			metadata: redactedMeta,
		});
	}

	async getUsageBreakdown(userId: string): Promise<{
		live_provider_reported: UsageSnapshot[];
		local_estimate: UsageSnapshot[];
		hasAuthoritativeLiveReport: boolean;
		liveEstimatedOutOfPocketUsd: number;
		localEstimatedOutOfPocketUsd: number;
		totalEstimatedOutOfPocketUsd: number;
	}> {
		const engineSummary = this.costPolicyEngine.getUsageSummary();
		const persisted = await this.store.listUsageSnapshots(userId, 100);

		const seenIds = new Set<string>();
		const live: UsageSnapshot[] = [];
		const local: UsageSnapshot[] = [];

		for (const snap of [...engineSummary.liveReported, ...persisted]) {
			if (snap.source !== 'live_provider_reported') continue;
			if (seenIds.has(snap.id)) continue;
			seenIds.add(snap.id);
			live.push(snap);
		}

		for (const snap of [...engineSummary.localEstimates, ...persisted]) {
			if (snap.source !== 'local_estimate') continue;
			if (seenIds.has(snap.id)) continue;
			seenIds.add(snap.id);
			local.push(snap);
		}

		const liveUsd = live.reduce((sum, s) => sum + s.estimatedOutOfPocketUsd, 0);
		const localUsd = local.reduce((sum, s) => sum + s.estimatedOutOfPocketUsd, 0);

		return {
			live_provider_reported: live,
			local_estimate: local,
			hasAuthoritativeLiveReport: live.length > 0,
			liveEstimatedOutOfPocketUsd: liveUsd,
			localEstimatedOutOfPocketUsd: localUsd,
			totalEstimatedOutOfPocketUsd: live.length > 0 ? liveUsd : localUsd,
		};
	}

	/**
	 * Resolves the effective user settings (cost policy + kill switch + data governance),
	 * preserving immutable `FREE_ONLY=true` server-side invariants.
	 */
	async getEffectiveSettings(userId: string): Promise<HeliosUserSettingsRecord> {
		const stored = await this.store.getUserSettings(userId);
		const envPolicy = this.costPolicyEngine.getPolicy();
		const policy: CostPolicyConfig = envPolicy.FREE_ONLY
			? {
					...DEFAULT_FREE_ONLY_COST_POLICY,
					...(stored?.policy ?? {}),
					FREE_ONLY: true,
					ALLOW_PAID_MODELS: false,
					ALLOW_PAID_FALLBACK: false,
					ALLOW_AUTOMATIC_UPGRADES: false,
					MAX_OUT_OF_POCKET_SPEND_USD: 0,
					profileName: 'free_only',
				}
			: (stored?.policy ?? envPolicy);

		return {
			policy,
			killSwitch: this.costPolicyEngine.getKillSwitchState(),
			dataGovernance: stored?.dataGovernance ?? DEFAULT_DATA_GOVERNANCE_POLICY,
		};
	}

	/**
	 * Asserts tenant access for a project, throwing `TenantIsolationError` (403)
	 * if the project belongs to a different user, or returning `null` if non-existent.
	 */
	async requireProjectForTenant(
		userId: string,
		projectId: string,
	): Promise<HeliosProjectRecord | null> {
		const owner = await this.store.getProjectOwner(projectId);
		if (owner && owner !== userId) {
			throw new TenantIsolationError({
				code: 'PROJECT_ACCESS_DENIED',
				message: `User "${userId}" is not authorized to access project "${projectId}".`,
				statusCode: 403,
				resourceType: 'project',
				resourceId: projectId,
			});
		}
		return this.store.getProject(userId, projectId);
	}

	/**
	 * Asserts tenant access for a task, throwing `TenantIsolationError` (403)
	 * if the task belongs to a different user, or returning `null` if non-existent.
	 */
	async requireTaskForTenant(userId: string, taskId: string): Promise<TaskNode | null> {
		const owner = await this.store.getTaskOwner(taskId);
		if (owner && owner !== userId) {
			throw new TenantIsolationError({
				code: 'USER_TENANT_MISMATCH',
				message: `User "${userId}" is not authorized to access task "${taskId}".`,
				statusCode: 403,
				resourceType: 'task',
				resourceId: taskId,
			});
		}
		return this.store.getTask(userId, taskId);
	}

	/**
	 * Builds a truthful `VerificationEvidence` summary from real recorded checks
	 * (never fabricates passing checks when checks have not been executed).
	 */
	async buildVerificationEvidence(
		userId: string,
		projectId: string,
	): Promise<VerificationEvidence> {
		const [builds, tests, findings] = await Promise.all([
			this.store.listBuilds(userId, projectId),
			this.store.listTests(userId, projectId),
			this.store.listFindings(userId, projectId),
		]);

		const latestBuild = builds.find((b) => b.checkType === 'build');
		const latestTypecheck = builds.find((b) => b.checkType === 'typecheck');
		const latestLint = builds.find((b) => b.checkType === 'lint');
		const latestTest = tests[0];

		const openFindings = findings.filter((f) => f.status === 'open');
		const reviewFindings = openFindings.filter((f) => f.reviewerRole === 'code_reviewer');
		const securityFindings = openFindings.filter((f) => f.reviewerRole === 'security_engineer');

		const countSeverity = (list: HeliosReviewFindingRecord[], sev: AuditSeverity): number =>
			list.filter((f) => f.severity === sev).length;

		const hasReviewRecord = findings.some((f) => f.reviewerRole === 'code_reviewer');
		const hasSecurityRecord = findings.some((f) => f.reviewerRole === 'security_engineer');

		const reviewCritical = countSeverity(reviewFindings, 'critical');
		const reviewHigh = countSeverity(reviewFindings, 'high');
		const secCritical = countSeverity(securityFindings, 'critical');
		const secHigh = countSeverity(securityFindings, 'high');

		const buildCheck = latestBuild
			? {
					checkType: 'build' as const,
					status: latestBuild.status,
					summary: latestBuild.summary,
					command: latestBuild.command,
					exitCode: latestBuild.exitCode,
					durationMs: latestBuild.durationMs,
					criticalFindingsCount: 0,
					highFindingsCount: 0,
					verifiedAt: latestBuild.createdAt,
				}
			: {
					checkType: 'build' as const,
					status: 'not_run' as const,
					summary: 'Build verification has not been executed yet.',
					criticalFindingsCount: 0,
					highFindingsCount: 0,
				};

		const typecheckCheck = latestTypecheck
			? {
					checkType: 'typecheck' as const,
					status: latestTypecheck.status,
					summary: latestTypecheck.summary,
					command: latestTypecheck.command,
					exitCode: latestTypecheck.exitCode,
					durationMs: latestTypecheck.durationMs,
					criticalFindingsCount: 0,
					highFindingsCount: 0,
					verifiedAt: latestTypecheck.createdAt,
				}
			: {
					checkType: 'typecheck' as const,
					status: 'not_run' as const,
					summary: 'Typecheck verification has not been executed yet.',
					criticalFindingsCount: 0,
					highFindingsCount: 0,
				};

		const lintCheck = latestLint
			? {
					checkType: 'lint' as const,
					status: latestLint.status,
					summary: latestLint.summary,
					command: latestLint.command,
					exitCode: latestLint.exitCode,
					durationMs: latestLint.durationMs,
					criticalFindingsCount: 0,
					highFindingsCount: 0,
					verifiedAt: latestLint.createdAt,
				}
			: {
					checkType: 'lint' as const,
					status: 'not_run' as const,
					summary: 'Lint verification has not been executed yet.',
					criticalFindingsCount: 0,
					highFindingsCount: 0,
				};

		const testCheck = latestTest
			? {
					checkType: 'test' as const,
					status: latestTest.status,
					summary: latestTest.summary,
					command: latestTest.command,
					durationMs: latestTest.durationMs,
					totalCount: latestTest.totalCount,
					passedCount: latestTest.passedCount,
					failedCount: latestTest.failedCount,
					criticalFindingsCount: 0,
					highFindingsCount: 0,
					verifiedAt: latestTest.createdAt,
				}
			: {
					checkType: 'test' as const,
					status: 'not_run' as const,
					summary: 'Automated tests have not been executed yet.',
					criticalFindingsCount: 0,
					highFindingsCount: 0,
				};

		const reviewCheck = hasReviewRecord
			? {
					checkType: 'review' as const,
					status:
						reviewCritical === 0 && reviewHigh === 0
							? ('passed' as const)
							: ('failed' as const),
					summary:
						reviewCritical === 0 && reviewHigh === 0
							? 'Independent code review passed with 0 critical/high open findings.'
							: `Independent code review has ${reviewCritical} critical and ${reviewHigh} high open findings.`,
					criticalFindingsCount: reviewCritical,
					highFindingsCount: reviewHigh,
				}
			: {
					checkType: 'review' as const,
					status: 'not_run' as const,
					summary: 'Independent code review has not been recorded yet.',
					criticalFindingsCount: 0,
					highFindingsCount: 0,
				};

		const securityCheck = hasSecurityRecord
			? {
					checkType: 'security' as const,
					status:
						secCritical === 0 && secHigh === 0
							? ('passed' as const)
							: ('failed' as const),
					summary:
						secCritical === 0 && secHigh === 0
							? 'Security audit passed with 0 critical/high open findings.'
							: `Security audit has ${secCritical} critical and ${secHigh} high open findings.`,
					criticalFindingsCount: secCritical,
					highFindingsCount: secHigh,
				}
			: {
					checkType: 'security' as const,
					status: 'not_run' as const,
					summary: 'Security audit has not been recorded yet.',
					criticalFindingsCount: 0,
					highFindingsCount: 0,
				};

		const allRequiredPassed =
			buildCheck.status === 'passed' &&
			typecheckCheck.status === 'passed' &&
			lintCheck.status === 'passed' &&
			testCheck.status === 'passed' &&
			reviewCheck.status === 'passed' &&
			securityCheck.status === 'passed';

		return {
			build: buildCheck,
			typecheck: typecheckCheck,
			lint: lintCheck,
			test: testCheck,
			review: reviewCheck,
			security: securityCheck,
			requiredChecks: ['build', 'typecheck', 'lint', 'test', 'review', 'security'],
			allRequiredPassed,
			verifiedAt: allRequiredPassed ? new Date().toISOString() : undefined,
		};
	}
}

const runtimeCache = new WeakMap<object, HeliosControlPlaneRuntime>();

/**
 * Returns or creates the `HeliosControlPlaneRuntime` bound to a Cloudflare Worker `Env`.
 */
export function getHeliosRuntime(
	env: Env,
	options?: HeliosRuntimeOptions,
): HeliosControlPlaneRuntime {
	if (options) {
		return new HeliosControlPlaneRuntime(env, options);
	}
	const key = env as unknown as object;
	const cached = runtimeCache.get(key);
	if (cached) {
		return cached;
	}
	const created = new HeliosControlPlaneRuntime(env);
	runtimeCache.set(key, created);
	return created;
}
