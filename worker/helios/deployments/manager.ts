import {
	ApprovalRequestSchema,
	DEFAULT_FREE_ONLY_COST_POLICY,
	DeploymentRecordSchema,
	type ApprovalRequest,
	type CostPolicyConfig,
	type DeploymentCompatibilityReport,
	type DeploymentEnvironment,
	type DeploymentRecord,
	type DeploymentTarget,
	type ProjectType,
} from 'shared/helios';
import {
	ProjectCompatibilityAnalyzer,
	type ProjectAnalysisResult,
} from './analyzer';
import {
	SourceExportProvider,
	type DeploymentHealthResult,
	type DeploymentProvider,
	type DeploymentRollbackResult,
} from './providers';

/**
 * Helios Deployment Manager
 *
 * Orchestrates zero-cost deployments across supported free providers while
 * strictly enforcing:
 * 1. Human approval gate BEFORE any production deployment (or production rollback).
 * 2. FREE_ONLY compatibility analysis via `ProjectCompatibilityAnalyzer` — blocks
 *    incompatible workloads with `source_export_blocked` rather than silently
 *    provisioning paid hosting.
 * 3. Deployment history tracking, rollback, and post-deploy runtime health verification.
 */

export interface DeploymentStore {
	save(record: DeploymentRecord): Promise<void> | void;
	getById(id: string): Promise<DeploymentRecord | undefined> | DeploymentRecord | undefined;
	listByProject(projectId: string): Promise<DeploymentRecord[]> | DeploymentRecord[];
}

export class InMemoryDeploymentStore implements DeploymentStore {
	private readonly records = new Map<string, DeploymentRecord>();

	save(record: DeploymentRecord): void {
		this.records.set(record.id, record);
	}

	getById(id: string): DeploymentRecord | undefined {
		return this.records.get(id);
	}

	listByProject(projectId: string): DeploymentRecord[] {
		return [...this.records.values()]
			.filter((r) => r.projectId === projectId)
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	}
}

export interface DeploymentRequestInput {
	projectId: string;
	userId: string;
	projectName: string;
	environment: DeploymentEnvironment;
	files: string[];
	fileContents?: Record<string, string>;
	explicitProjectType?: ProjectType;
	requestedTarget?: DeploymentTarget;
	hasPersistentBackgroundProcess?: boolean;
	commitSha?: string;
	branchName?: string;
	repoOwner?: string;
	repoName?: string;
	artifactArchiveUrl?: string;
	verificationEvidenceId?: string;
	approval?: ApprovalRequest;
	requestedBy?: string;
	verifyHealthAfterDeploy?: boolean;
}

export interface DeploymentOutcome {
	allowed: boolean;
	requiresApproval: boolean;
	pendingApprovalRequest?: ApprovalRequest;
	record: DeploymentRecord;
	analysis: ProjectAnalysisResult;
	health?: DeploymentHealthResult;
	reasonCode:
		| 'DEPLOYED_LIVE'
		| 'BLOCKED_APPROVAL_REQUIRED'
		| 'BLOCKED_INCOMPATIBLE_SOURCE_EXPORT'
		| 'BLOCKED_PROVIDER_NOT_CONFIGURED'
		| 'DEPLOY_FAILED';
	message: string;
}

export interface DeploymentManagerConfig {
	analyzer?: ProjectCompatibilityAnalyzer;
	providers?: DeploymentProvider[];
	store?: DeploymentStore;
	costPolicy?: CostPolicyConfig;
	now?: () => Date;
}

export class DeploymentManager {
	private readonly analyzer: ProjectCompatibilityAnalyzer;
	private readonly providers = new Map<DeploymentTarget, DeploymentProvider>();
	private readonly store: DeploymentStore;
	private readonly costPolicy: CostPolicyConfig;
	private readonly now: () => Date;

	constructor(config: DeploymentManagerConfig = {}) {
		this.analyzer = config.analyzer ?? new ProjectCompatibilityAnalyzer();
		this.store = config.store ?? new InMemoryDeploymentStore();
		this.costPolicy = config.costPolicy ?? DEFAULT_FREE_ONLY_COST_POLICY;
		this.now = config.now ?? (() => new Date());

		// Always register SourceExportProvider as the honest zero-cost fallback
		this.registerProvider(new SourceExportProvider(this.now));
		for (const provider of config.providers ?? []) {
			this.registerProvider(provider);
		}
	}

	registerProvider(provider: DeploymentProvider): void {
		this.providers.set(provider.target, provider);
	}

	getProvider(target: DeploymentTarget): DeploymentProvider | undefined {
		return this.providers.get(target);
	}

	/**
	 * Validates an approval artifact for production deployment / rollback.
	 */
	validateProductionApproval(
		approval: ApprovalRequest | undefined,
		projectId: string,
	): { valid: boolean; reason?: string } {
		if (!approval) {
			return {
				valid: false,
				reason: 'Production deployment requires explicit human approval (ApprovalRequest missing).',
			};
		}
		if (approval.actionType !== 'deploy_production') {
			return {
				valid: false,
				reason: `Approval actionType must be 'deploy_production' (got '${approval.actionType}').`,
			};
		}
		if (approval.projectId !== projectId) {
			return {
				valid: false,
				reason: `Approval belongs to project '${approval.projectId}', not '${projectId}'.`,
			};
		}
		if (approval.status !== 'approved' || !approval.decidedBy?.trim()) {
			return {
				valid: false,
				reason: `Approval '${approval.id}' is not approved (status='${approval.status}').`,
			};
		}
		if (approval.expiresAt && Date.parse(approval.expiresAt) <= this.now().getTime()) {
			return {
				valid: false,
				reason: `Approval '${approval.id}' expired at ${approval.expiresAt}.`,
			};
		}
		return { valid: true };
	}

	async deploy(input: DeploymentRequestInput): Promise<DeploymentOutcome> {
		const nowIso = this.now().toISOString();
		const deploymentId = `dep_${crypto.randomUUID()}`;

		// Step 1: Run FREE_ONLY project compatibility analysis
		const analysis = this.analyzer.analyze({
			files: input.files,
			fileContents: input.fileContents,
			explicitProjectType: input.explicitProjectType,
			requestedTarget: input.requestedTarget,
			hasPersistentBackgroundProcess: input.hasPersistentBackgroundProcess,
			costPolicy: this.costPolicy,
		});
		const report: DeploymentCompatibilityReport = analysis.report;

		// Step 2: Block incompatible / non-free projects cleanly with `source_export_blocked`
		if (
			!report.compatible ||
			report.recommendedTarget === 'source_export_blocked' ||
			(this.costPolicy.FREE_ONLY && !report.freeOnlyEligible)
		) {
			const sourceProvider = this.providers.get('source_export_blocked') as SourceExportProvider;
			const exportRes = await sourceProvider.deploy({
				deploymentId,
				projectId: input.projectId,
				userId: input.userId,
				projectName: input.projectName,
				projectType: analysis.projectType,
				environment: input.environment,
				commitSha: input.commitSha,
				branchName: input.branchName,
				repoOwner: input.repoOwner,
				repoName: input.repoName,
			});

			const record = DeploymentRecordSchema.parse({
				id: deploymentId,
				projectId: input.projectId,
				userId: input.userId,
				target: 'source_export_blocked',
				projectType: analysis.projectType,
				status: 'blocked',
				environment: input.environment,
				commitSha: input.commitSha,
				branchName: input.branchName,
				compatibilityReport: report,
				verificationEvidenceId: input.verificationEvidenceId,
				logsSummary: exportRes.logsSummary,
				errorMessage: report.blockingReasons.join(' ') || exportRes.errorMessage,
				createdAt: nowIso,
				updatedAt: nowIso,
			});
			await this.store.save(record);

			return {
				allowed: false,
				requiresApproval: false,
				record,
				analysis,
				reasonCode: 'BLOCKED_INCOMPATIBLE_SOURCE_EXPORT',
				message: record.errorMessage ?? 'Project cannot deploy to a free hosting target.',
			};
		}

		// Step 3: Enforce mandatory human approval before production deployments!
		if (input.environment === 'production') {
			const approvalCheck = this.validateProductionApproval(input.approval, input.projectId);
			if (!approvalCheck.valid) {
				const pendingApproval = ApprovalRequestSchema.parse({
					id: `appr_${crypto.randomUUID()}`,
					projectId: input.projectId,
					userId: input.userId,
					actionType: 'deploy_production',
					title: `Approve production deployment of ${input.projectName}`,
					description: `Deploy '${input.projectName}' (${analysis.projectType}) to ${report.recommendedTarget} (commit: ${input.commitSha ?? 'HEAD'}).`,
					requestedBy: input.requestedBy ?? 'helios-release-agent',
					status: 'pending',
					riskLevel: 'high',
					payload: {
						deploymentId,
						target: report.recommendedTarget,
						projectType: analysis.projectType,
						commitSha: input.commitSha,
						branchName: input.branchName,
					},
					createdAt: nowIso,
				});

				const blockedRecord = DeploymentRecordSchema.parse({
					id: deploymentId,
					projectId: input.projectId,
					userId: input.userId,
					target: report.recommendedTarget,
					projectType: analysis.projectType,
					status: 'blocked',
					environment: 'production',
					commitSha: input.commitSha,
					branchName: input.branchName,
					compatibilityReport: report,
					verificationEvidenceId: input.verificationEvidenceId,
					approvalId: pendingApproval.id,
					errorMessage: approvalCheck.reason,
					createdAt: nowIso,
					updatedAt: nowIso,
				});
				await this.store.save(blockedRecord);

				return {
					allowed: false,
					requiresApproval: true,
					pendingApprovalRequest: pendingApproval,
					record: blockedRecord,
					analysis,
					reasonCode: 'BLOCKED_APPROVAL_REQUIRED',
					message: approvalCheck.reason ?? 'Human approval required before production deployment.',
				};
			}
		}

		// Step 4: Locate registered free deployment provider
		const provider = this.providers.get(report.recommendedTarget);
		if (!provider) {
			const record = DeploymentRecordSchema.parse({
				id: deploymentId,
				projectId: input.projectId,
				userId: input.userId,
				target: report.recommendedTarget,
				projectType: analysis.projectType,
				status: 'blocked',
				environment: input.environment,
				commitSha: input.commitSha,
				branchName: input.branchName,
				compatibilityReport: report,
				errorMessage: `Deployment provider '${report.recommendedTarget}' is not configured.`,
				createdAt: nowIso,
				updatedAt: nowIso,
			});
			await this.store.save(record);

			return {
				allowed: false,
				requiresApproval: false,
				record,
				analysis,
				reasonCode: 'BLOCKED_PROVIDER_NOT_CONFIGURED',
				message: record.errorMessage ?? 'Deployment provider not configured.',
			};
		}

		if (this.costPolicy.FREE_ONLY && !provider.freeOnlyEligible) {
			const record = DeploymentRecordSchema.parse({
				id: deploymentId,
				projectId: input.projectId,
				userId: input.userId,
				target: report.recommendedTarget,
				projectType: analysis.projectType,
				status: 'blocked',
				environment: input.environment,
				commitSha: input.commitSha,
				branchName: input.branchName,
				compatibilityReport: report,
				errorMessage: `Provider '${provider.displayName}' is not FREE_ONLY eligible.`,
				createdAt: nowIso,
				updatedAt: nowIso,
			});
			await this.store.save(record);

			return {
				allowed: false,
				requiresApproval: false,
				record,
				analysis,
				reasonCode: 'BLOCKED_INCOMPATIBLE_SOURCE_EXPORT',
				message: record.errorMessage ?? 'Provider ineligible under FREE_ONLY.',
			};
		}

		// Step 5: Execute deployment
		const execRes = await provider.deploy({
			deploymentId,
			projectId: input.projectId,
			userId: input.userId,
			projectName: input.projectName,
			projectType: analysis.projectType,
			environment: input.environment,
			commitSha: input.commitSha,
			branchName: input.branchName,
			repoOwner: input.repoOwner,
			repoName: input.repoName,
			outputDirectory: report.outputDirectory,
			artifactArchiveUrl: input.artifactArchiveUrl,
		});

		const completedAt = this.now().toISOString();
		let health: DeploymentHealthResult | undefined;
		let finalStatus: DeploymentRecord['status'] = execRes.success ? 'live' : 'failed';
		let logsSummary = execRes.logsSummary;
		let errorMessage = execRes.errorMessage;

		if (execRes.success && execRes.deploymentUrl && input.verifyHealthAfterDeploy !== false) {
			health = await provider.checkHealth(execRes.deploymentUrl);
			logsSummary = `${logsSummary} | ${health.summary}`;
			if (!health.healthy) {
				finalStatus = 'failed';
				errorMessage = health.summary;
			}
		}

		const record = DeploymentRecordSchema.parse({
			id: deploymentId,
			projectId: input.projectId,
			userId: input.userId,
			target: report.recommendedTarget,
			projectType: analysis.projectType,
			status: finalStatus,
			environment: input.environment,
			commitSha: input.commitSha,
			branchName: input.branchName,
			deploymentUrl: execRes.deploymentUrl,
			externalDeploymentId: execRes.externalDeploymentId,
			compatibilityReport: report,
			verificationEvidenceId: input.verificationEvidenceId,
			approvalId: input.approval?.id,
			logsSummary,
			errorMessage,
			deployedAt: finalStatus === 'live' ? completedAt : undefined,
			createdAt: nowIso,
			updatedAt: completedAt,
		});
		await this.store.save(record);

		return {
			allowed: finalStatus === 'live',
			requiresApproval: false,
			record,
			analysis,
			health,
			reasonCode: finalStatus === 'live' ? 'DEPLOYED_LIVE' : 'DEPLOY_FAILED',
			message:
				finalStatus === 'live'
					? `Deployment live at ${record.deploymentUrl}.`
					: (record.errorMessage ?? 'Deployment failed.'),
		};
	}

	async getDeployment(deploymentId: string): Promise<DeploymentRecord | undefined> {
		return this.store.getById(deploymentId);
	}

	async listDeployments(projectId: string): Promise<DeploymentRecord[]> {
		return this.store.listByProject(projectId);
	}

	async verifyDeploymentHealth(deploymentId: string): Promise<DeploymentHealthResult> {
		const record = await this.store.getById(deploymentId);
		if (!record) {
			throw new Error(`Deployment '${deploymentId}' not found.`);
		}
		if (!record.deploymentUrl) {
			return {
				healthy: false,
				latencyMs: 0,
				checkedAt: this.now().toISOString(),
				summary: `Deployment '${deploymentId}' has no live deploymentUrl.`,
			};
		}
		const provider = this.providers.get(record.target);
		if (!provider) {
			throw new Error(`Deployment provider '${record.target}' is not registered.`);
		}

		const health = await provider.checkHealth(record.deploymentUrl);
		const updated: DeploymentRecord = {
			...record,
			logsSummary: `${record.logsSummary ?? ''}${record.logsSummary ? ' | ' : ''}${health.summary}`,
			updatedAt: this.now().toISOString(),
		};
		await this.store.save(updated);
		return health;
	}

	async rollback(
		deploymentId: string,
		options?: { targetCommitSha?: string; approval?: ApprovalRequest },
	): Promise<{ record: DeploymentRecord; rollback: DeploymentRollbackResult }> {
		const record = await this.store.getById(deploymentId);
		if (!record) {
			throw new Error(`Deployment '${deploymentId}' not found.`);
		}

		if (record.environment === 'production') {
			const approvalCheck = this.validateProductionApproval(options?.approval, record.projectId);
			if (!approvalCheck.valid) {
				throw new Error(
					approvalCheck.reason ?? 'Production rollback requires explicit human approval.',
				);
			}
		}

		const provider = this.providers.get(record.target);
		if (!provider) {
			throw new Error(`Deployment provider '${record.target}' is not registered.`);
		}

		const rollback = await provider.rollback(record, options?.targetCommitSha);
		const updated: DeploymentRecord = {
			...record,
			status: rollback.success ? 'rolled_back' : record.status,
			logsSummary: `${record.logsSummary ?? ''}${record.logsSummary ? ' | ' : ''}${rollback.summary}`,
			errorMessage: rollback.success ? record.errorMessage : rollback.errorMessage,
			updatedAt: this.now().toISOString(),
		};
		await this.store.save(updated);
		return { record: updated, rollback };
	}
}
