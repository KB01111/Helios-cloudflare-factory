import { z } from 'zod';

/**
 * Helios Execution, Preview & Deployment Plane Contracts
 *
 * Covers zero-cost sandbox execution providers (Modal Starter HTTPS endpoint,
 * optional BYOK E2B, local WSL2 runner, GitHub Actions CI, browser preview),
 * polyglot project types, 4-tier previews, and zero-cost deployment targets.
 */

export const ExecutionProviderIdSchema = z.enum([
	'modal',
	'e2b',
	'local_wsl',
	'github_actions',
	'browser_preview',
]);
export type ExecutionProviderId = z.infer<typeof ExecutionProviderIdSchema>;

export const ProjectTypeSchema = z.enum([
	'static',
	'react_vite',
	'cloudflare_worker',
	'cloudflare_fullstack',
	'node',
	'python',
	'nextjs',
	'rust',
	'dotnet',
	'tauri',
	'electron',
	'swift_ios',
	'existing_github',
]);
export type ProjectType = z.infer<typeof ProjectTypeSchema>;

export const SandboxNetworkPolicySchema = z.enum([
	'restricted_egress',
	'package_registries_only',
	'offline',
	'open',
]);
export type SandboxNetworkPolicy = z.infer<typeof SandboxNetworkPolicySchema>;

export const WorkspaceSpecSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	userId: z.string().min(1),
	projectType: ProjectTypeSchema,
	providerId: ExecutionProviderIdSchema,
	repoFullName: z.string().optional(),
	branchName: z.string().min(1).default('main'),
	baseCommitSha: z.string().optional(),
	workingDirectory: z.string().min(1).default('/workspace'),
	imageTag: z.string().optional(),
	cpuLimit: z.number().positive().max(16).default(2),
	memoryLimitMiB: z.number().int().positive().max(32768).default(2048),
	diskLimitMiB: z.number().int().positive().max(65536).default(8192),
	timeoutSeconds: z.number().int().positive().max(3600).default(900),
	envVarKeys: z.array(z.string()).default([]),
	networkPolicy: SandboxNetworkPolicySchema.default('package_registries_only'),
	createdAt: z.string().min(1),
});
export type WorkspaceSpec = z.infer<typeof WorkspaceSpecSchema>;

export const SandboxSessionStatusSchema = z.enum([
	'provisioning',
	'ready',
	'executing',
	'idle',
	'terminating',
	'terminated',
	'failed',
	'timed_out',
]);
export type SandboxSessionStatus = z.infer<typeof SandboxSessionStatusSchema>;

export const SandboxSessionSchema = z.object({
	id: z.string().min(1),
	workspaceId: z.string().min(1),
	projectId: z.string().min(1),
	userId: z.string().min(1),
	providerId: ExecutionProviderIdSchema,
	externalSandboxId: z.string().optional(),
	status: SandboxSessionStatusSchema,
	previewUrl: z.string().url().optional(),
	opencodeEndpoint: z.string().url().optional(),
	cpuLimit: z.number().positive(),
	memoryLimitMiB: z.number().int().positive(),
	timeoutSeconds: z.number().int().positive(),
	computeSecondsUsed: z.number().nonnegative().default(0),
	estimatedCreditUsd: z.number().nonnegative().default(0),
	startedAt: z.string().min(1),
	lastActivityAt: z.string().min(1),
	expiresAt: z.string().optional(),
	terminatedAt: z.string().optional(),
	errorMessage: z.string().optional(),
});
export type SandboxSession = z.infer<typeof SandboxSessionSchema>;

export const CommandExecutionRequestSchema = z.object({
	commandId: z.string().min(1),
	sandboxSessionId: z.string().min(1),
	command: z.string().min(1),
	cwd: z.string().optional(),
	timeoutSeconds: z.number().int().positive().max(1800).default(300),
	envOverrides: z.record(z.string(), z.string()).optional(),
});
export type CommandExecutionRequest = z.infer<typeof CommandExecutionRequestSchema>;

export const CommandExecutionResultSchema = z.object({
	commandId: z.string().min(1),
	sandboxSessionId: z.string().min(1),
	command: z.string().min(1),
	cwd: z.string(),
	exitCode: z.number().int(),
	stdout: z.string(),
	stderr: z.string(),
	timedOut: z.boolean().default(false),
	truncated: z.boolean().default(false),
	durationMs: z.number().nonnegative(),
	startedAt: z.string().min(1),
	completedAt: z.string().min(1),
});
export type CommandExecutionResult = z.infer<typeof CommandExecutionResultSchema>;

export const PreviewTierSchema = z.enum([
	'tier1_browser',
	'tier2_modal_dev',
	'tier3_ci_static',
	'tier4_free_worker',
]);
export type PreviewTier = z.infer<typeof PreviewTierSchema>;

export const PreviewSessionStatusSchema = z.enum([
	'starting',
	'live',
	'stopped',
	'failed',
	'expired',
]);
export type PreviewSessionStatus = z.infer<typeof PreviewSessionStatusSchema>;

export const PreviewSessionSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	userId: z.string().min(1),
	workspaceId: z.string().optional(),
	sandboxSessionId: z.string().optional(),
	tier: PreviewTierSchema,
	status: PreviewSessionStatusSchema,
	url: z.string().url().optional(),
	port: z.number().int().positive().max(65535).optional(),
	isPublic: z.boolean().default(false),
	healthCheckedAt: z.string().optional(),
	expiresAt: z.string().optional(),
	errorMessage: z.string().optional(),
	createdAt: z.string().min(1),
	updatedAt: z.string().min(1),
});
export type PreviewSession = z.infer<typeof PreviewSessionSchema>;

export const DeploymentTargetSchema = z.enum([
	'cloudflare_workers_assets',
	'cloudflare_pages',
	'github_pages',
	'source_export_blocked',
]);
export type DeploymentTarget = z.infer<typeof DeploymentTargetSchema>;

export const DeploymentCompatibilityReportSchema = z.object({
	projectType: ProjectTypeSchema,
	requestedTarget: DeploymentTargetSchema.optional(),
	recommendedTarget: DeploymentTargetSchema,
	supportedFreeTargets: z.array(DeploymentTargetSchema),
	compatible: z.boolean(),
	freeOnlyEligible: z.boolean(),
	blockingReasons: z.array(z.string()).default([]),
	warnings: z.array(z.string()).default([]),
	requiredBuildCommand: z.string().optional(),
	outputDirectory: z.string().optional(),
	wranglerConfigPath: z.string().optional(),
	evaluatedAt: z.string().min(1),
});
export type DeploymentCompatibilityReport = z.infer<typeof DeploymentCompatibilityReportSchema>;

export const DeploymentStatusSchema = z.enum([
	'pending',
	'building',
	'deploying',
	'live',
	'failed',
	'rolled_back',
	'blocked',
]);
export type DeploymentStatus = z.infer<typeof DeploymentStatusSchema>;

export const DeploymentEnvironmentSchema = z.enum([
	'preview',
	'staging',
	'production',
]);
export type DeploymentEnvironment = z.infer<typeof DeploymentEnvironmentSchema>;

export const DeploymentRecordSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	userId: z.string().min(1),
	target: DeploymentTargetSchema,
	projectType: ProjectTypeSchema,
	status: DeploymentStatusSchema,
	environment: DeploymentEnvironmentSchema.default('preview'),
	commitSha: z.string().optional(),
	branchName: z.string().optional(),
	deploymentUrl: z.string().url().optional(),
	externalDeploymentId: z.string().optional(),
	compatibilityReport: DeploymentCompatibilityReportSchema.optional(),
	verificationEvidenceId: z.string().optional(),
	approvalId: z.string().optional(),
	logsSummary: z.string().optional(),
	errorMessage: z.string().optional(),
	deployedAt: z.string().optional(),
	createdAt: z.string().min(1),
	updatedAt: z.string().min(1),
});
export type DeploymentRecord = z.infer<typeof DeploymentRecordSchema>;
