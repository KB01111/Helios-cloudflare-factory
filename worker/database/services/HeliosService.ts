/**
 * Helios Persistence & Domain Query Service
 *
 * Typed Drizzle ORM CRUD, tenant-scoped queries, verification aggregation,
 * security audit logging, and D1 free-tier retention cleanup helpers.
 */

import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { BaseService } from './BaseService';
import {
	heliosAgents,
	heliosAgentSessions,
	heliosAgentTeams,
	heliosApprovals,
	heliosAuditRecords,
	heliosBuildResults,
	heliosCostControls,
	heliosDeployments,
	heliosEvents,
	heliosExecutionProviders,
	heliosMcpServers,
	heliosModelProfiles,
	heliosModelProviders,
	heliosProjects,
	heliosQuotaReservations,
	heliosRepositories,
	heliosReviewFindings,
	heliosTaskDependencies,
	heliosTasks,
	heliosTestResults,
	heliosUsageRecords,
	heliosWorkspaces,
	type HeliosAgentRow,
	type HeliosAgentSessionRow,
	type HeliosAgentTeamRow,
	type HeliosApprovalRow,
	type HeliosAuditRecordRow,
	type HeliosBuildResultRow,
	type HeliosCostControlRow,
	type HeliosDeploymentRow,
	type HeliosEventRow,
	type HeliosExecutionProviderRow,
	type HeliosMcpServerRow,
	type HeliosModelProfileRow,
	type HeliosModelProviderRow,
	type HeliosProjectRow,
	type HeliosQuotaReservationRow,
	type HeliosRepositoryRow,
	type HeliosReviewFindingRow,
	type HeliosTaskDependencyRow,
	type HeliosTaskRow,
	type HeliosTestResultRow,
	type HeliosUsageRecordRow,
	type HeliosWorkspaceRow,
	type NewHeliosAgentRow,
	type NewHeliosAgentSessionRow,
	type NewHeliosAgentTeamRow,
	type NewHeliosApprovalRow,
	type NewHeliosAuditRecordRow,
	type NewHeliosBuildResultRow,
	type NewHeliosCostControlRow,
	type NewHeliosDeploymentRow,
	type NewHeliosEventRow,
	type NewHeliosExecutionProviderRow,
	type NewHeliosMcpServerRow,
	type NewHeliosModelProfileRow,
	type NewHeliosModelProviderRow,
	type NewHeliosProjectRow,
	type NewHeliosQuotaReservationRow,
	type NewHeliosRepositoryRow,
	type NewHeliosReviewFindingRow,
	type NewHeliosTaskRow,
	type NewHeliosTestResultRow,
	type NewHeliosUsageRecordRow,
	type NewHeliosWorkspaceRow,
} from '../helios-schema';
import type {
	CostPolicyConfig,
	KillSwitchState,
	UsageSource,
} from '../../../shared/helios/cost-policy';
import type {
	InferenceProviderId,
	QuotaReservationStatus,
} from '../../../shared/helios/intelligence';
import type { AgentRoleId } from '../../../shared/helios/agents';
import type {
	ApprovalStatus,
	SdlcStage,
	TaskDependencyType,
	TaskState,
	VerificationEvidence,
} from '../../../shared/helios/orchestration';
import type {
	AuditSeverity,
	DataGovernancePolicy,
	SecurityAuditCategory,
} from '../../../shared/helios/github-mcp-security';

export interface HeliosTaskGraphSnapshot {
	project: HeliosProjectRow;
	nodes: HeliosTaskRow[];
	dependencies: HeliosTaskDependencyRow[];
}

export interface HeliosVerificationSummary {
	latestBuild: HeliosBuildResultRow | null;
	latestTypecheck: HeliosBuildResultRow | null;
	latestLint: HeliosBuildResultRow | null;
	latestTest: HeliosTestResultRow | null;
	openFindings: HeliosReviewFindingRow[];
	openCriticalCount: number;
	openHighCount: number;
}

export interface HeliosRetentionCleanupOptions {
	eventRetentionDays?: number;
	auditRetentionDays?: number;
	usageRetentionDays?: number;
	expireReservationsBefore?: Date;
}

export interface HeliosRetentionCleanupResult {
	expiredReservations: number;
	prunedEvents: number;
	prunedUsageRecords: number;
	prunedAuditRecords: number;
	executedAt: string;
}

export class HeliosService extends BaseService {
	// ========================================
	// PROJECTS & REPOSITORIES
	// ========================================

	async createProject(
		userId: string,
		input: Omit<NewHeliosProjectRow, 'userId' | 'createdAt' | 'updatedAt'>,
	): Promise<HeliosProjectRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosProjects)
				.values({
					...input,
					userId,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'createProject', { userId, projectId: input.id });
		}
	}

	async getProject(userId: string, projectId: string): Promise<HeliosProjectRow | null> {
		try {
			const [row] = await this.getReadDb('fresh')
				.select()
				.from(heliosProjects)
				.where(and(eq(heliosProjects.id, projectId), eq(heliosProjects.userId, userId)))
				.limit(1);
			return row ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'getProject', { userId, projectId });
		}
	}

	async listProjects(
		userId: string,
		options: {
			status?: HeliosProjectRow['status'];
			limit?: number;
			offset?: number;
		} = {},
	): Promise<HeliosProjectRow[]> {
		try {
			const whereClause = this.buildWhereConditions([
				eq(heliosProjects.userId, userId),
				options.status ? eq(heliosProjects.status, options.status) : undefined,
			]);
			return await this.getReadDb()
				.select()
				.from(heliosProjects)
				.where(whereClause)
				.orderBy(desc(heliosProjects.updatedAt))
				.limit(options.limit ?? 50)
				.offset(options.offset ?? 0);
		} catch (error) {
			this.handleDatabaseError(error, 'listProjects', { userId });
		}
	}

	async updateProject(
		userId: string,
		projectId: string,
		patch: Partial<
			Pick<
				HeliosProjectRow,
				| 'name'
				| 'description'
				| 'projectType'
				| 'status'
				| 'currentSdlcStage'
				| 'defaultHarness'
				| 'teamId'
				| 'linkedAppId'
				| 'costPolicyJson'
				| 'dataGovernanceJson'
				| 'metadataJson'
				| 'archivedAt'
			>
		>,
	): Promise<HeliosProjectRow | null> {
		try {
			const [updated] = await this.database
				.update(heliosProjects)
				.set({
					...patch,
					updatedAt: new Date(),
				})
				.where(and(eq(heliosProjects.id, projectId), eq(heliosProjects.userId, userId)))
				.returning();
			return updated ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'updateProject', { userId, projectId });
		}
	}

	async archiveProject(userId: string, projectId: string): Promise<HeliosProjectRow | null> {
		return this.updateProject(userId, projectId, {
			status: 'archived',
			archivedAt: new Date(),
		});
	}

	async upsertRepository(
		userId: string,
		input: Omit<NewHeliosRepositoryRow, 'userId' | 'createdAt' | 'updatedAt'>,
	): Promise<HeliosRepositoryRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosRepositories)
				.values({
					...input,
					userId,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: [heliosRepositories.userId, heliosRepositories.fullName],
					set: {
						projectId: input.projectId,
						defaultBranch: input.defaultBranch,
						activeBranch: input.activeBranch,
						visibility: input.visibility,
						htmlUrl: input.htmlUrl,
						cloneUrl: input.cloneUrl,
						installationId: input.installationId,
						externalRepoId: input.externalRepoId,
						lastCommitSha: input.lastCommitSha,
						lastSyncedAt: input.lastSyncedAt ?? now,
						updatedAt: now,
					},
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'upsertRepository', {
				userId,
				fullName: input.fullName,
			});
		}
	}

	async listProjectRepositories(
		userId: string,
		projectId: string,
	): Promise<HeliosRepositoryRow[]> {
		try {
			return await this.getReadDb()
				.select()
				.from(heliosRepositories)
				.where(
					and(
						eq(heliosRepositories.userId, userId),
						eq(heliosRepositories.projectId, projectId),
					),
				)
				.orderBy(desc(heliosRepositories.updatedAt));
		} catch (error) {
			this.handleDatabaseError(error, 'listProjectRepositories', { userId, projectId });
		}
	}

	// ========================================
	// AGENTS, TEAMS & SESSIONS
	// ========================================

	async upsertAgent(
		input: Omit<NewHeliosAgentRow, 'createdAt' | 'updatedAt'>,
	): Promise<HeliosAgentRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosAgents)
				.values({
					...input,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: heliosAgents.id,
					set: {
						name: input.name,
						description: input.description,
						systemInstructions: input.systemInstructions,
						modelRequirementsJson: input.modelRequirementsJson,
						harnessPreference: input.harnessPreference,
						fallbackHarnessesJson: input.fallbackHarnessesJson,
						allowedToolsJson: input.allowedToolsJson,
						mcpServerAllowlistJson: input.mcpServerAllowlistJson,
						workspacePermissions: input.workspacePermissions,
						maxExecutionSteps: input.maxExecutionSteps,
						tokenBudget: input.tokenBudget,
						retryBudget: input.retryBudget,
						inputSchemaJson: input.inputSchemaJson,
						outputSchemaJson: input.outputSchemaJson,
						approvalRequirementsJson: input.approvalRequirementsJson,
						enabled: input.enabled,
						version: input.version,
						updatedAt: now,
					},
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'upsertAgent', { agentId: input.id });
		}
	}

	async listAgents(
		userId: string,
		options: { roleId?: AgentRoleId; enabledOnly?: boolean } = {},
	): Promise<HeliosAgentRow[]> {
		try {
			const ownershipFilter = or(eq(heliosAgents.userId, userId), isNull(heliosAgents.userId));
			const whereClause = this.buildWhereConditions([
				ownershipFilter,
				options.roleId ? eq(heliosAgents.roleId, options.roleId) : undefined,
				options.enabledOnly ? eq(heliosAgents.enabled, true) : undefined,
			]);
			return await this.getReadDb()
				.select()
				.from(heliosAgents)
				.where(whereClause)
				.orderBy(heliosAgents.roleId, heliosAgents.name);
		} catch (error) {
			this.handleDatabaseError(error, 'listAgents', { userId });
		}
	}

	async getAgent(userId: string, agentId: string): Promise<HeliosAgentRow | null> {
		try {
			const [row] = await this.getReadDb()
				.select()
				.from(heliosAgents)
				.where(
					and(
						eq(heliosAgents.id, agentId),
						or(eq(heliosAgents.userId, userId), isNull(heliosAgents.userId)),
					),
				)
				.limit(1);
			return row ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'getAgent', { userId, agentId });
		}
	}

	async createAgentTeam(
		userId: string,
		input: Omit<NewHeliosAgentTeamRow, 'userId' | 'createdAt' | 'updatedAt'>,
	): Promise<HeliosAgentTeamRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosAgentTeams)
				.values({
					...input,
					userId,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'createAgentTeam', { userId, teamId: input.id });
		}
	}

	async listAgentTeams(userId: string): Promise<HeliosAgentTeamRow[]> {
		try {
			return await this.getReadDb()
				.select()
				.from(heliosAgentTeams)
				.where(eq(heliosAgentTeams.userId, userId))
				.orderBy(desc(heliosAgentTeams.isDefault), desc(heliosAgentTeams.updatedAt));
		} catch (error) {
			this.handleDatabaseError(error, 'listAgentTeams', { userId });
		}
	}

	async createAgentSession(
		userId: string,
		input: Omit<NewHeliosAgentSessionRow, 'userId' | 'startedAt' | 'lastHeartbeatAt'>,
	): Promise<HeliosAgentSessionRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosAgentSessions)
				.values({
					...input,
					userId,
					startedAt: now,
					lastHeartbeatAt: now,
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'createAgentSession', {
				userId,
				sessionId: input.id,
			});
		}
	}

	async updateAgentSession(
		userId: string,
		sessionId: string,
		patch: Partial<
			Pick<
				HeliosAgentSessionRow,
				| 'status'
				| 'currentStep'
				| 'tokensUsed'
				| 'retriesUsed'
				| 'activeProviderId'
				| 'activeModelId'
				| 'checkpointId'
				| 'checkpointPayloadJson'
				| 'durableObjectId'
				| 'sandboxSessionId'
				| 'lastError'
				| 'completedAt'
			>
		>,
	): Promise<HeliosAgentSessionRow | null> {
		try {
			const [row] = await this.database
				.update(heliosAgentSessions)
				.set({
					...patch,
					lastHeartbeatAt: new Date(),
				})
				.where(
					and(
						eq(heliosAgentSessions.id, sessionId),
						eq(heliosAgentSessions.userId, userId),
					),
				)
				.returning();
			return row ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'updateAgentSession', { userId, sessionId });
		}
	}

	async listProjectSessions(
		userId: string,
		projectId: string,
		limit = 50,
	): Promise<HeliosAgentSessionRow[]> {
		try {
			return await this.getReadDb()
				.select()
				.from(heliosAgentSessions)
				.where(
					and(
						eq(heliosAgentSessions.userId, userId),
						eq(heliosAgentSessions.projectId, projectId),
					),
				)
				.orderBy(desc(heliosAgentSessions.lastHeartbeatAt))
				.limit(limit);
		} catch (error) {
			this.handleDatabaseError(error, 'listProjectSessions', { userId, projectId });
		}
	}

	// ========================================
	// ORCHESTRATION (TASKS, DAGS, EVENTS, APPROVALS)
	// ========================================

	async createTask(
		userId: string,
		input: Omit<NewHeliosTaskRow, 'userId' | 'createdAt' | 'updatedAt'>,
	): Promise<HeliosTaskRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosTasks)
				.values({
					...input,
					userId,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'createTask', { userId, taskId: input.id });
		}
	}

	async getTask(userId: string, taskId: string): Promise<HeliosTaskRow | null> {
		try {
			const [row] = await this.getReadDb('fresh')
				.select()
				.from(heliosTasks)
				.where(and(eq(heliosTasks.id, taskId), eq(heliosTasks.userId, userId)))
				.limit(1);
			return row ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'getTask', { userId, taskId });
		}
	}

	async listProjectTasks(
		userId: string,
		projectId: string,
		options: { state?: TaskState; sdlcStage?: SdlcStage } = {},
	): Promise<HeliosTaskRow[]> {
		try {
			const whereClause = this.buildWhereConditions([
				eq(heliosTasks.userId, userId),
				eq(heliosTasks.projectId, projectId),
				options.state ? eq(heliosTasks.state, options.state) : undefined,
				options.sdlcStage ? eq(heliosTasks.sdlcStage, options.sdlcStage) : undefined,
			]);
			return await this.getReadDb('fresh')
				.select()
				.from(heliosTasks)
				.where(whereClause)
				.orderBy(desc(heliosTasks.priority), heliosTasks.createdAt);
		} catch (error) {
			this.handleDatabaseError(error, 'listProjectTasks', { userId, projectId });
		}
	}

	async updateTaskState(
		userId: string,
		taskId: string,
		update: {
			state: TaskState;
			actorType?: HeliosEventRow['actorType'];
			actorId?: string;
			sessionId?: string;
			outputPayloadJson?: Record<string, unknown>;
			verificationEvidenceJson?: VerificationEvidence;
			tokensUsed?: number;
			retryCount?: number;
			waitingReason?: string | null;
			resumeAfter?: Date | null;
			errorMessage?: string | null;
		},
	): Promise<HeliosTaskRow | null> {
		try {
			const existing = await this.getTask(userId, taskId);
			if (!existing) return null;

			const now = new Date();
			const [updated] = await this.database
				.update(heliosTasks)
				.set({
					state: update.state,
					outputPayloadJson:
						update.outputPayloadJson !== undefined
							? update.outputPayloadJson
							: existing.outputPayloadJson,
					verificationEvidenceJson:
						update.verificationEvidenceJson !== undefined
							? update.verificationEvidenceJson
							: existing.verificationEvidenceJson,
					tokensUsed: update.tokensUsed ?? existing.tokensUsed,
					retryCount: update.retryCount ?? existing.retryCount,
					waitingReason:
						update.waitingReason !== undefined ? update.waitingReason : existing.waitingReason,
					resumeAfter:
						update.resumeAfter !== undefined ? update.resumeAfter : existing.resumeAfter,
					errorMessage:
						update.errorMessage !== undefined ? update.errorMessage : existing.errorMessage,
					startedAt:
						update.state === 'RUNNING' && !existing.startedAt ? now : existing.startedAt,
					completedAt:
						update.state === 'COMPLETED' ||
						update.state === 'FAILED' ||
						update.state === 'CANCELLED'
							? now
							: existing.completedAt,
					updatedAt: now,
				})
				.where(and(eq(heliosTasks.id, taskId), eq(heliosTasks.userId, userId)))
				.returning();

			if (updated) {
				await this.recordEvent(userId, {
					id: crypto.randomUUID(),
					projectId: existing.projectId,
					taskId: existing.id,
					sessionId: update.sessionId,
					eventType: 'task.state_changed',
					actorType: update.actorType ?? 'system',
					actorId: update.actorId,
					fromState: existing.state,
					toState: update.state,
					payloadJson: {
						waitingReason: update.waitingReason ?? null,
						errorMessage: update.errorMessage ?? null,
					},
				});
			}

			return updated ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'updateTaskState', { userId, taskId, state: update.state });
		}
	}

	async addTaskDependency(
		userId: string,
		projectId: string,
		taskId: string,
		dependsOnTaskId: string,
		dependencyType: TaskDependencyType = 'finish_to_start',
	): Promise<HeliosTaskDependencyRow> {
		try {
			const project = await this.getProject(userId, projectId);
			if (!project) {
				throw new Error(`Project ${projectId} not found for user`);
			}
			const [row] = await this.database
				.insert(heliosTaskDependencies)
				.values({
					id: crypto.randomUUID(),
					projectId,
					taskId,
					dependsOnTaskId,
					dependencyType,
					createdAt: new Date(),
				})
				.onConflictDoNothing({
					target: [heliosTaskDependencies.taskId, heliosTaskDependencies.dependsOnTaskId],
				})
				.returning();

			if (row) return row;

			const [existing] = await this.database
				.select()
				.from(heliosTaskDependencies)
				.where(
					and(
						eq(heliosTaskDependencies.taskId, taskId),
						eq(heliosTaskDependencies.dependsOnTaskId, dependsOnTaskId),
					),
				)
				.limit(1);
			return existing;
		} catch (error) {
			this.handleDatabaseError(error, 'addTaskDependency', {
				userId,
				projectId,
				taskId,
				dependsOnTaskId,
			});
		}
	}

	async getTaskGraph(
		userId: string,
		projectId: string,
	): Promise<HeliosTaskGraphSnapshot | null> {
		try {
			const project = await this.getProject(userId, projectId);
			if (!project) return null;

			const [nodes, dependencies] = await Promise.all([
				this.listProjectTasks(userId, projectId),
				this.getReadDb('fresh')
					.select()
					.from(heliosTaskDependencies)
					.where(eq(heliosTaskDependencies.projectId, projectId)),
			]);

			return { project, nodes, dependencies };
		} catch (error) {
			this.handleDatabaseError(error, 'getTaskGraph', { userId, projectId });
		}
	}

	async recordEvent(
		userId: string,
		input: Omit<NewHeliosEventRow, 'userId' | 'createdAt'>,
	): Promise<HeliosEventRow> {
		try {
			const [row] = await this.database
				.insert(heliosEvents)
				.values({
					...input,
					userId,
					createdAt: new Date(),
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'recordEvent', {
				userId,
				projectId: input.projectId,
				eventType: input.eventType,
			});
		}
	}

	async listProjectEvents(
		userId: string,
		projectId: string,
		limit = 100,
	): Promise<HeliosEventRow[]> {
		try {
			return await this.getReadDb()
				.select()
				.from(heliosEvents)
				.where(and(eq(heliosEvents.userId, userId), eq(heliosEvents.projectId, projectId)))
				.orderBy(desc(heliosEvents.createdAt))
				.limit(limit);
		} catch (error) {
			this.handleDatabaseError(error, 'listProjectEvents', { userId, projectId });
		}
	}

	async createApproval(
		userId: string,
		input: Omit<NewHeliosApprovalRow, 'userId' | 'createdAt'>,
	): Promise<HeliosApprovalRow> {
		try {
			const [row] = await this.database
				.insert(heliosApprovals)
				.values({
					...input,
					userId,
					createdAt: new Date(),
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'createApproval', { userId, approvalId: input.id });
		}
	}

	async listPendingApprovals(
		userId: string,
		projectId?: string,
	): Promise<HeliosApprovalRow[]> {
		try {
			const whereClause = this.buildWhereConditions([
				eq(heliosApprovals.userId, userId),
				eq(heliosApprovals.status, 'pending'),
				projectId ? eq(heliosApprovals.projectId, projectId) : undefined,
			]);
			return await this.getReadDb('fresh')
				.select()
				.from(heliosApprovals)
				.where(whereClause)
				.orderBy(desc(heliosApprovals.createdAt));
		} catch (error) {
			this.handleDatabaseError(error, 'listPendingApprovals', { userId, projectId });
		}
	}

	async decideApproval(
		userId: string,
		approvalId: string,
		decision: {
			status: Extract<ApprovalStatus, 'approved' | 'rejected' | 'cancelled'>;
			decidedBy: string;
			decisionComment?: string;
		},
	): Promise<HeliosApprovalRow | null> {
		try {
			const [updated] = await this.database
				.update(heliosApprovals)
				.set({
					status: decision.status,
					decidedBy: decision.decidedBy,
					decisionComment: decision.decisionComment ?? null,
					decidedAt: new Date(),
				})
				.where(
					and(
						eq(heliosApprovals.id, approvalId),
						eq(heliosApprovals.userId, userId),
						eq(heliosApprovals.status, 'pending'),
					),
				)
				.returning();

			if (updated) {
				await this.writeAuditRecord({
					id: crypto.randomUUID(),
					userId,
					projectId: updated.projectId,
					taskId: updated.taskId,
					category: 'approval_gate',
					action: `approval.${decision.status}`,
					actorType: 'user',
					actorId: decision.decidedBy,
					resourceType: 'helios_approval',
					resourceId: updated.id,
					outcome: decision.status === 'approved' ? 'allowed' : 'blocked',
					severity: updated.riskLevel === 'critical' ? 'high' : 'info',
					summary: `Approval "${updated.title}" marked ${decision.status}`,
					metadataJson: {
						actionType: updated.actionType,
						decisionComment: decision.decisionComment ?? null,
					},
				});
			}

			return updated ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'decideApproval', { userId, approvalId });
		}
	}

	// ========================================
	// INTELLIGENCE PLANE (PROVIDERS, PROFILES, QUOTAS, USAGE)
	// ========================================

	async upsertModelProvider(
		input: Omit<NewHeliosModelProviderRow, 'createdAt' | 'updatedAt'>,
	): Promise<HeliosModelProviderRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosModelProviders)
				.values({
					...input,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: heliosModelProviders.id,
					set: {
						displayName: input.displayName,
						baseUrl: input.baseUrl,
						classification: input.classification,
						freeEligible: input.freeEligible,
						requiresPaymentMethod: input.requiresPaymentMethod,
						prototypingOnly: input.prototypingOnly,
						requiresNonEeaConsent: input.requiresNonEeaConsent,
						secretRefId: input.secretRefId,
						quotaPolicyJson: input.quotaPolicyJson,
						circuitState: input.circuitState,
						consecutiveFailures: input.consecutiveFailures,
						cooldownUntil: input.cooldownUntil,
						enabled: input.enabled,
						priority: input.priority,
						updatedAt: now,
					},
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'upsertModelProvider', { providerId: input.providerId });
		}
	}

	async listModelProviders(
		userId: string,
		options: { freeOnly?: boolean; enabledOnly?: boolean } = {},
	): Promise<HeliosModelProviderRow[]> {
		try {
			const ownershipFilter = or(
				eq(heliosModelProviders.userId, userId),
				isNull(heliosModelProviders.userId),
			);
			const whereClause = this.buildWhereConditions([
				ownershipFilter,
				options.freeOnly ? eq(heliosModelProviders.freeEligible, true) : undefined,
				options.enabledOnly ? eq(heliosModelProviders.enabled, true) : undefined,
			]);
			return await this.getReadDb()
				.select()
				.from(heliosModelProviders)
				.where(whereClause)
				.orderBy(heliosModelProviders.priority);
		} catch (error) {
			this.handleDatabaseError(error, 'listModelProviders', { userId });
		}
	}

	async upsertModelProfile(
		input: Omit<NewHeliosModelProfileRow, 'createdAt' | 'updatedAt'>,
	): Promise<HeliosModelProfileRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosModelProfiles)
				.values({
					...input,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: [heliosModelProfiles.providerId, heliosModelProfiles.modelId],
					set: {
						displayName: input.displayName,
						classification: input.classification,
						freeEligible: input.freeEligible,
						contextWindow: input.contextWindow,
						maxOutputTokens: input.maxOutputTokens,
						supportsToolCalls: input.supportsToolCalls,
						supportsStructuredOutput: input.supportsStructuredOutput,
						supportsStreaming: input.supportsStreaming,
						supportsVision: input.supportsVision,
						supportsReasoning: input.supportsReasoning,
						categoriesJson: input.categoriesJson,
						qualityTier: input.qualityTier,
						latencyTier: input.latencyTier,
						maxRecommendedPromptTokens: input.maxRecommendedPromptTokens,
						neuronsPerMillionInput: input.neuronsPerMillionInput,
						neuronsPerMillionOutput: input.neuronsPerMillionOutput,
						requiresFreeSuffix: input.requiresFreeSuffix,
						requiresNonEeaConsent: input.requiresNonEeaConsent,
						prototypingOnly: input.prototypingOnly,
						dataRetentionPolicy: input.dataRetentionPolicy,
						enabled: input.enabled,
						updatedAt: now,
					},
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'upsertModelProfile', {
				providerId: input.providerId,
				modelId: input.modelId,
			});
		}
	}

	async listModelProfiles(
		options: {
			providerId?: InferenceProviderId;
			freeOnly?: boolean;
			enabledOnly?: boolean;
		} = {},
	): Promise<HeliosModelProfileRow[]> {
		try {
			const whereClause = this.buildWhereConditions([
				options.providerId ? eq(heliosModelProfiles.providerId, options.providerId) : undefined,
				options.freeOnly ? eq(heliosModelProfiles.freeEligible, true) : undefined,
				options.enabledOnly ? eq(heliosModelProfiles.enabled, true) : undefined,
			]);
			return await this.getReadDb()
				.select()
				.from(heliosModelProfiles)
				.where(whereClause)
				.orderBy(heliosModelProfiles.providerId, heliosModelProfiles.modelId);
		} catch (error) {
			this.handleDatabaseError(error, 'listModelProfiles', { ...options });
		}
	}

	async createQuotaReservation(
		userId: string,
		input: Omit<NewHeliosQuotaReservationRow, 'userId' | 'reservedAt'>,
	): Promise<HeliosQuotaReservationRow> {
		try {
			const [row] = await this.database
				.insert(heliosQuotaReservations)
				.values({
					...input,
					userId,
					reservedAt: new Date(),
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'createQuotaReservation', {
				userId,
				providerId: input.providerId,
			});
		}
	}

	async settleQuotaReservation(
		userId: string,
		reservationId: string,
		settlement: {
			status: Extract<QuotaReservationStatus, 'committed' | 'released' | 'expired'>;
			actualInputTokens?: number;
			actualOutputTokens?: number;
			actualNeurons?: number;
		},
	): Promise<HeliosQuotaReservationRow | null> {
		try {
			const [row] = await this.database
				.update(heliosQuotaReservations)
				.set({
					status: settlement.status,
					actualInputTokens: settlement.actualInputTokens ?? null,
					actualOutputTokens: settlement.actualOutputTokens ?? null,
					actualNeurons: settlement.actualNeurons ?? null,
					settledAt: new Date(),
				})
				.where(
					and(
						eq(heliosQuotaReservations.id, reservationId),
						eq(heliosQuotaReservations.userId, userId),
					),
				)
				.returning();
			return row ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'settleQuotaReservation', { userId, reservationId });
		}
	}

	async listActiveQuotaReservations(
		userId: string,
		providerId?: InferenceProviderId,
	): Promise<HeliosQuotaReservationRow[]> {
		try {
			const whereClause = this.buildWhereConditions([
				eq(heliosQuotaReservations.userId, userId),
				eq(heliosQuotaReservations.status, 'reserved'),
				providerId ? eq(heliosQuotaReservations.providerId, providerId) : undefined,
			]);
			return await this.getReadDb('fresh')
				.select()
				.from(heliosQuotaReservations)
				.where(whereClause);
		} catch (error) {
			this.handleDatabaseError(error, 'listActiveQuotaReservations', { userId, providerId });
		}
	}

	async recordUsage(
		userId: string,
		input: Omit<NewHeliosUsageRecordRow, 'userId' | 'capturedAt'>,
	): Promise<HeliosUsageRecordRow> {
		try {
			const [row] = await this.database
				.insert(heliosUsageRecords)
				.values({
					...input,
					userId,
					capturedAt: new Date(),
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'recordUsage', { userId, providerId: input.providerId });
		}
	}

	async listUsageRecords(
		userId: string,
		options: {
			providerId?: string;
			projectId?: string;
			source?: UsageSource;
			limit?: number;
		} = {},
	): Promise<HeliosUsageRecordRow[]> {
		try {
			const whereClause = this.buildWhereConditions([
				eq(heliosUsageRecords.userId, userId),
				options.providerId ? eq(heliosUsageRecords.providerId, options.providerId) : undefined,
				options.projectId ? eq(heliosUsageRecords.projectId, options.projectId) : undefined,
				options.source ? eq(heliosUsageRecords.source, options.source) : undefined,
			]);
			return await this.getReadDb()
				.select()
				.from(heliosUsageRecords)
				.where(whereClause)
				.orderBy(desc(heliosUsageRecords.capturedAt))
				.limit(options.limit ?? 100);
		} catch (error) {
			this.handleDatabaseError(error, 'listUsageRecords', { userId });
		}
	}

	// ========================================
	// EXECUTION, VERIFICATION & DEPLOYMENT
	// ========================================

	async upsertExecutionProvider(
		input: Omit<NewHeliosExecutionProviderRow, 'createdAt' | 'updatedAt'>,
	): Promise<HeliosExecutionProviderRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosExecutionProviders)
				.values({
					...input,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: heliosExecutionProviders.id,
					set: {
						displayName: input.displayName,
						classification: input.classification,
						freeEligible: input.freeEligible,
						requiresPaymentMethod: input.requiresPaymentMethod,
						endpointUrl: input.endpointUrl,
						secretRefId: input.secretRefId,
						monthlyCreditUsd: input.monthlyCreditUsd,
						workspaceSpendLimitUsd: input.workspaceSpendLimitUsd,
						workspaceBudgetUsd: input.workspaceBudgetUsd,
						maxConcurrentSandboxes: input.maxConcurrentSandboxes,
						defaultTimeoutSeconds: input.defaultTimeoutSeconds,
						supportedProjectTypesJson: input.supportedProjectTypesJson,
						enabled: input.enabled,
						status: input.status,
						lastHealthCheckAt: input.lastHealthCheckAt,
						updatedAt: now,
					},
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'upsertExecutionProvider', {
				providerId: input.providerId,
			});
		}
	}

	async listExecutionProviders(
		userId: string,
		options: { freeOnly?: boolean; enabledOnly?: boolean } = {},
	): Promise<HeliosExecutionProviderRow[]> {
		try {
			const ownershipFilter = or(
				eq(heliosExecutionProviders.userId, userId),
				isNull(heliosExecutionProviders.userId),
			);
			const whereClause = this.buildWhereConditions([
				ownershipFilter,
				options.freeOnly ? eq(heliosExecutionProviders.freeEligible, true) : undefined,
				options.enabledOnly ? eq(heliosExecutionProviders.enabled, true) : undefined,
			]);
			return await this.getReadDb()
				.select()
				.from(heliosExecutionProviders)
				.where(whereClause);
		} catch (error) {
			this.handleDatabaseError(error, 'listExecutionProviders', { userId });
		}
	}

	async createWorkspace(
		userId: string,
		input: Omit<NewHeliosWorkspaceRow, 'userId' | 'createdAt' | 'updatedAt'>,
	): Promise<HeliosWorkspaceRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosWorkspaces)
				.values({
					...input,
					userId,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'createWorkspace', { userId, workspaceId: input.id });
		}
	}

	async updateWorkspace(
		userId: string,
		workspaceId: string,
		patch: Partial<
			Pick<
				HeliosWorkspaceRow,
				| 'externalSandboxId'
				| 'status'
				| 'previewTier'
				| 'previewUrl'
				| 'opencodeEndpoint'
				| 'computeSecondsUsed'
				| 'estimatedCreditUsd'
				| 'expiresAt'
				| 'terminatedAt'
			>
		>,
	): Promise<HeliosWorkspaceRow | null> {
		try {
			const now = new Date();
			const [row] = await this.database
				.update(heliosWorkspaces)
				.set({
					...patch,
					lastActivityAt: now,
					updatedAt: now,
				})
				.where(and(eq(heliosWorkspaces.id, workspaceId), eq(heliosWorkspaces.userId, userId)))
				.returning();
			return row ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'updateWorkspace', { userId, workspaceId });
		}
	}

	async listProjectWorkspaces(
		userId: string,
		projectId: string,
	): Promise<HeliosWorkspaceRow[]> {
		try {
			return await this.getReadDb()
				.select()
				.from(heliosWorkspaces)
				.where(
					and(eq(heliosWorkspaces.userId, userId), eq(heliosWorkspaces.projectId, projectId)),
				)
				.orderBy(desc(heliosWorkspaces.updatedAt));
		} catch (error) {
			this.handleDatabaseError(error, 'listProjectWorkspaces', { userId, projectId });
		}
	}

	async recordBuildResult(
		userId: string,
		input: Omit<NewHeliosBuildResultRow, 'userId' | 'createdAt'>,
	): Promise<HeliosBuildResultRow> {
		try {
			const [row] = await this.database
				.insert(heliosBuildResults)
				.values({
					...input,
					userId,
					createdAt: new Date(),
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'recordBuildResult', {
				userId,
				projectId: input.projectId,
			});
		}
	}

	async recordTestResult(
		userId: string,
		input: Omit<NewHeliosTestResultRow, 'userId' | 'createdAt'>,
	): Promise<HeliosTestResultRow> {
		try {
			const [row] = await this.database
				.insert(heliosTestResults)
				.values({
					...input,
					userId,
					createdAt: new Date(),
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'recordTestResult', {
				userId,
				projectId: input.projectId,
			});
		}
	}

	async recordReviewFinding(
		userId: string,
		input: Omit<NewHeliosReviewFindingRow, 'userId' | 'createdAt' | 'updatedAt'>,
	): Promise<HeliosReviewFindingRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosReviewFindings)
				.values({
					...input,
					userId,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'recordReviewFinding', {
				userId,
				projectId: input.projectId,
			});
		}
	}

	async resolveReviewFinding(
		userId: string,
		findingId: string,
		resolution: {
			status: Extract<HeliosReviewFindingRow['status'], 'acknowledged' | 'fixed' | 'waived' | 'false_positive'>;
			resolvedBy: string;
		},
	): Promise<HeliosReviewFindingRow | null> {
		try {
			const now = new Date();
			const [row] = await this.database
				.update(heliosReviewFindings)
				.set({
					status: resolution.status,
					resolvedBy: resolution.resolvedBy,
					resolvedAt: now,
					updatedAt: now,
				})
				.where(
					and(
						eq(heliosReviewFindings.id, findingId),
						eq(heliosReviewFindings.userId, userId),
					),
				)
				.returning();
			return row ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'resolveReviewFinding', { userId, findingId });
		}
	}

	async getProjectVerificationSummary(
		userId: string,
		projectId: string,
	): Promise<HeliosVerificationSummary> {
		try {
			const readDb = this.getReadDb('fresh');
			const [latestBuilds, [latestTest], openFindings] = await Promise.all([
				readDb
					.select()
					.from(heliosBuildResults)
					.where(
						and(
							eq(heliosBuildResults.userId, userId),
							eq(heliosBuildResults.projectId, projectId),
						),
					)
					.orderBy(desc(heliosBuildResults.createdAt))
					.limit(20),
				readDb
					.select()
					.from(heliosTestResults)
					.where(
						and(
							eq(heliosTestResults.userId, userId),
							eq(heliosTestResults.projectId, projectId),
						),
					)
					.orderBy(desc(heliosTestResults.createdAt))
					.limit(1),
				readDb
					.select()
					.from(heliosReviewFindings)
					.where(
						and(
							eq(heliosReviewFindings.userId, userId),
							eq(heliosReviewFindings.projectId, projectId),
							eq(heliosReviewFindings.status, 'open'),
						),
					)
					.orderBy(desc(heliosReviewFindings.createdAt)),
			]);

			const latestBuild = latestBuilds.find((b) => b.checkType === 'build') ?? null;
			const latestTypecheck = latestBuilds.find((b) => b.checkType === 'typecheck') ?? null;
			const latestLint = latestBuilds.find((b) => b.checkType === 'lint') ?? null;

			let openCriticalCount = 0;
			let openHighCount = 0;
			for (const finding of openFindings) {
				if (finding.severity === 'critical') openCriticalCount += 1;
				if (finding.severity === 'high') openHighCount += 1;
			}

			return {
				latestBuild,
				latestTypecheck,
				latestLint,
				latestTest: latestTest ?? null,
				openFindings,
				openCriticalCount,
				openHighCount,
			};
		} catch (error) {
			this.handleDatabaseError(error, 'getProjectVerificationSummary', { userId, projectId });
		}
	}

	async createDeployment(
		userId: string,
		input: Omit<NewHeliosDeploymentRow, 'userId' | 'createdAt' | 'updatedAt'>,
	): Promise<HeliosDeploymentRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosDeployments)
				.values({
					...input,
					userId,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'createDeployment', {
				userId,
				deploymentId: input.id,
			});
		}
	}

	async updateDeployment(
		userId: string,
		deploymentId: string,
		patch: Partial<
			Pick<
				HeliosDeploymentRow,
				| 'status'
				| 'deploymentUrl'
				| 'externalDeploymentId'
				| 'compatibilityReportJson'
				| 'verificationEvidenceJson'
				| 'approvalId'
				| 'logsSummary'
				| 'errorMessage'
				| 'deployedAt'
			>
		>,
	): Promise<HeliosDeploymentRow | null> {
		try {
			const [row] = await this.database
				.update(heliosDeployments)
				.set({
					...patch,
					updatedAt: new Date(),
				})
				.where(
					and(eq(heliosDeployments.id, deploymentId), eq(heliosDeployments.userId, userId)),
				)
				.returning();
			return row ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'updateDeployment', { userId, deploymentId });
		}
	}

	async listProjectDeployments(
		userId: string,
		projectId: string,
		limit = 25,
	): Promise<HeliosDeploymentRow[]> {
		try {
			return await this.getReadDb()
				.select()
				.from(heliosDeployments)
				.where(
					and(
						eq(heliosDeployments.userId, userId),
						eq(heliosDeployments.projectId, projectId),
					),
				)
				.orderBy(desc(heliosDeployments.createdAt))
				.limit(limit);
		} catch (error) {
			this.handleDatabaseError(error, 'listProjectDeployments', { userId, projectId });
		}
	}

	// ========================================
	// MCP SERVERS, COST CONTROLS, AUDIT & RETENTION
	// ========================================

	async upsertMcpServer(
		userId: string,
		input: Omit<NewHeliosMcpServerRow, 'userId' | 'createdAt' | 'updatedAt'>,
	): Promise<HeliosMcpServerRow> {
		try {
			const now = new Date();
			const [row] = await this.database
				.insert(heliosMcpServers)
				.values({
					...input,
					userId,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: [heliosMcpServers.userId, heliosMcpServers.name],
					set: {
						projectId: input.projectId,
						description: input.description,
						transport: input.transport,
						endpointUrl: input.endpointUrl,
						command: input.command,
						authType: input.authType,
						secretRefId: input.secretRefId,
						permissionsJson: input.permissionsJson,
						agentRoleAllowlistJson: input.agentRoleAllowlistJson,
						allowedToolsJson: input.allowedToolsJson,
						deniedToolsJson: input.deniedToolsJson,
						capabilitiesJson: input.capabilitiesJson,
						requiresApproval: input.requiresApproval,
						freeOnlyApproved: input.freeOnlyApproved,
						timeoutMs: input.timeoutMs,
						status: input.status,
						lastHealthCheckAt: input.lastHealthCheckAt,
						updatedAt: now,
					},
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'upsertMcpServer', { userId, name: input.name });
		}
	}

	async listMcpServers(userId: string, projectId?: string): Promise<HeliosMcpServerRow[]> {
		try {
			const projectScope = projectId
				? or(eq(heliosMcpServers.projectId, projectId), isNull(heliosMcpServers.projectId))
				: undefined;
			const whereClause = this.buildWhereConditions([
				eq(heliosMcpServers.userId, userId),
				projectScope,
			]);
			return await this.getReadDb()
				.select()
				.from(heliosMcpServers)
				.where(whereClause)
				.orderBy(heliosMcpServers.name);
		} catch (error) {
			this.handleDatabaseError(error, 'listMcpServers', { userId, projectId });
		}
	}

	async getCostControl(
		userId: string,
		projectId?: string,
	): Promise<HeliosCostControlRow | null> {
		try {
			const readDb = this.getReadDb('fresh');
			if (projectId) {
				const [projectControl] = await readDb
					.select()
					.from(heliosCostControls)
					.where(
						and(
							eq(heliosCostControls.userId, userId),
							eq(heliosCostControls.scope, 'project'),
							eq(heliosCostControls.projectId, projectId),
						),
					)
					.limit(1);
				if (projectControl) return projectControl;
			}

			const [userControl] = await readDb
				.select()
				.from(heliosCostControls)
				.where(
					and(
						eq(heliosCostControls.userId, userId),
						eq(heliosCostControls.scope, 'user'),
						isNull(heliosCostControls.projectId),
					),
				)
				.limit(1);
			return userControl ?? null;
		} catch (error) {
			this.handleDatabaseError(error, 'getCostControl', { userId, projectId });
		}
	}

	async upsertCostControl(
		userId: string,
		input: {
			id: string;
			scope: 'global' | 'user' | 'project';
			projectId?: string | null;
			policy: CostPolicyConfig;
			killSwitch: KillSwitchState;
			dataGovernance: DataGovernancePolicy;
			updatedBy?: string;
		},
	): Promise<HeliosCostControlRow> {
		try {
			const now = new Date();
			const values: NewHeliosCostControlRow = {
				id: input.id,
				userId,
				scope: input.scope,
				projectId: input.projectId ?? null,
				freeOnly: input.policy.FREE_ONLY,
				allowPaidModels: input.policy.ALLOW_PAID_MODELS,
				allowPaidFallback: input.policy.ALLOW_PAID_FALLBACK,
				allowAutomaticUpgrades: input.policy.ALLOW_AUTOMATIC_UPGRADES,
				maxOutOfPocketSpendUsd: input.policy.MAX_OUT_OF_POCKET_SPEND_USD,
				profileName: input.policy.profileName,
				policyJson: input.policy,
				killSwitchJson: input.killSwitch,
				dataGovernanceJson: input.dataGovernance,
				updatedBy: input.updatedBy ?? userId,
				createdAt: now,
				updatedAt: now,
			};

			const [row] = await this.database
				.insert(heliosCostControls)
				.values(values)
				.onConflictDoUpdate({
					target: heliosCostControls.id,
					set: {
						freeOnly: values.freeOnly,
						allowPaidModels: values.allowPaidModels,
						allowPaidFallback: values.allowPaidFallback,
						allowAutomaticUpgrades: values.allowAutomaticUpgrades,
						maxOutOfPocketSpendUsd: values.maxOutOfPocketSpendUsd,
						profileName: values.profileName,
						policyJson: values.policyJson,
						killSwitchJson: values.killSwitchJson,
						dataGovernanceJson: values.dataGovernanceJson,
						updatedBy: values.updatedBy,
						updatedAt: now,
					},
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'upsertCostControl', {
				userId,
				scope: input.scope,
				projectId: input.projectId,
			});
		}
	}

	async writeAuditRecord(
		input: Omit<NewHeliosAuditRecordRow, 'createdAt'>,
	): Promise<HeliosAuditRecordRow> {
		try {
			const [row] = await this.database
				.insert(heliosAuditRecords)
				.values({
					...input,
					createdAt: new Date(),
				})
				.returning();
			return row;
		} catch (error) {
			this.handleDatabaseError(error, 'writeAuditRecord', {
				category: input.category,
				action: input.action,
			});
		}
	}

	async listAuditRecords(
		userId: string,
		options: {
			projectId?: string;
			category?: SecurityAuditCategory;
			severity?: AuditSeverity;
			limit?: number;
		} = {},
	): Promise<HeliosAuditRecordRow[]> {
		try {
			const whereClause = this.buildWhereConditions([
				eq(heliosAuditRecords.userId, userId),
				options.projectId ? eq(heliosAuditRecords.projectId, options.projectId) : undefined,
				options.category ? eq(heliosAuditRecords.category, options.category) : undefined,
				options.severity ? eq(heliosAuditRecords.severity, options.severity) : undefined,
			]);
			return await this.getReadDb()
				.select()
				.from(heliosAuditRecords)
				.where(whereClause)
				.orderBy(desc(heliosAuditRecords.createdAt))
				.limit(options.limit ?? 100);
		} catch (error) {
			this.handleDatabaseError(error, 'listAuditRecords', { userId });
		}
	}

	/**
	 * Retention & quota cleanup helper designed for Cloudflare D1 Free tier
	 * (500 MB DB cap, 100K rows written/day cap). Expires stale reservations
	 * and prunes historical event, usage, and audit rows beyond configured windows.
	 */
	async runRetentionCleanup(
		options: HeliosRetentionCleanupOptions = {},
	): Promise<HeliosRetentionCleanupResult> {
		try {
			const now = new Date();
			const expireBefore = options.expireReservationsBefore ?? now;
			const eventCutoff = new Date(
				now.getTime() - (options.eventRetentionDays ?? 14) * 24 * 60 * 60 * 1000,
			);
			const usageCutoff = new Date(
				now.getTime() - (options.usageRetentionDays ?? 30) * 24 * 60 * 60 * 1000,
			);
			const auditCutoff = new Date(
				now.getTime() - (options.auditRetentionDays ?? 60) * 24 * 60 * 60 * 1000,
			);

			const expiredRes = await this.database
				.update(heliosQuotaReservations)
				.set({
					status: 'expired',
					settledAt: now,
				})
				.where(
					and(
						eq(heliosQuotaReservations.status, 'reserved'),
						lt(heliosQuotaReservations.expiresAt, expireBefore),
					),
				)
				.returning({ id: heliosQuotaReservations.id });

			const prunedEvents = await this.database
				.delete(heliosEvents)
				.where(lt(heliosEvents.createdAt, eventCutoff))
				.returning({ id: heliosEvents.id });

			const prunedUsage = await this.database
				.delete(heliosUsageRecords)
				.where(lt(heliosUsageRecords.capturedAt, usageCutoff))
				.returning({ id: heliosUsageRecords.id });

			const prunedAudit = await this.database
				.delete(heliosAuditRecords)
				.where(
					and(
						lt(heliosAuditRecords.createdAt, auditCutoff),
						sql`${heliosAuditRecords.severity} NOT IN ('high', 'critical')`,
					),
				)
				.returning({ id: heliosAuditRecords.id });

			return {
				expiredReservations: expiredRes.length,
				prunedEvents: prunedEvents.length,
				prunedUsageRecords: prunedUsage.length,
				prunedAuditRecords: prunedAudit.length,
				executedAt: now.toISOString(),
			};
		} catch (error) {
			this.handleDatabaseError(error, 'runRetentionCleanup');
		}
	}
}
