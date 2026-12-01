export type TenantErrorCode =
	| 'MISSING_TENANT_CONTEXT'
	| 'MISSING_RESOURCE_OWNER'
	| 'USER_TENANT_MISMATCH'
	| 'PROJECT_TENANT_MISMATCH'
	| 'PROJECT_ACCESS_DENIED';

export interface TenantContext {
	readonly userId: string;
	readonly projectId?: string;
	readonly allowedProjectIds?: ReadonlyArray<string>;
}

export interface TenantResource {
	readonly resourceType: string;
	readonly resourceId: string;
	readonly ownerUserId: string;
	readonly projectId?: string;
}

export interface TenantProjectDescriptor {
	readonly projectId: string;
	readonly ownerUserId: string;
	readonly collaboratorUserIds?: ReadonlyArray<string>;
}

export interface TenantAccessResult {
	readonly allowed: boolean;
	readonly code?: TenantErrorCode;
	readonly reason?: string;
}

export class TenantIsolationError extends Error {
	public readonly code: TenantErrorCode;
	public readonly statusCode: 401 | 403;
	public readonly resourceType: string;
	public readonly resourceId: string;

	constructor(params: {
		readonly code: TenantErrorCode;
		readonly message: string;
		readonly statusCode: 401 | 403;
		readonly resourceType: string;
		readonly resourceId: string;
	}) {
		super(params.message);
		this.name = 'TenantIsolationError';
		this.code = params.code;
		this.statusCode = params.statusCode;
		this.resourceType = params.resourceType;
		this.resourceId = params.resourceId;
	}
}

export class TenantIsolationGuard {
	public checkTenantMatch(
		context: TenantContext,
		resource: TenantResource,
	): TenantAccessResult {
		const actorUserId = context.userId?.trim();
		if (!actorUserId) {
			return {
				allowed: false,
				code: 'MISSING_TENANT_CONTEXT',
				reason: 'Authenticated userId is required for tenant isolation checks.',
			};
		}

		const ownerUserId = resource.ownerUserId?.trim();
		if (!ownerUserId) {
			return {
				allowed: false,
				code: 'MISSING_RESOURCE_OWNER',
				reason: `Resource ${resource.resourceType}:${resource.resourceId} has no ownerUserId.`,
			};
		}

		if (actorUserId !== ownerUserId) {
			return {
				allowed: false,
				code: 'USER_TENANT_MISMATCH',
				reason: `User "${actorUserId}" is not authorized to access ${resource.resourceType} "${resource.resourceId}".`,
			};
		}

		if (resource.projectId) {
			if (context.projectId && context.projectId !== resource.projectId) {
				return {
					allowed: false,
					code: 'PROJECT_TENANT_MISMATCH',
					reason: `Scoped project "${context.projectId}" does not match ${resource.resourceType} project "${resource.projectId}".`,
				};
			}
			if (
				context.allowedProjectIds &&
				!context.allowedProjectIds.includes(resource.projectId)
			) {
				return {
					allowed: false,
					code: 'PROJECT_ACCESS_DENIED',
					reason: `Project "${resource.projectId}" is outside the caller's allowed project set.`,
				};
			}
		}

		return { allowed: true };
	}

	public assertTenantMatch(
		context: TenantContext,
		resource: TenantResource,
	): void {
		const result = this.checkTenantMatch(context, resource);
		if (!result.allowed) {
			throw new TenantIsolationError({
				code: result.code ?? 'USER_TENANT_MISMATCH',
				message: result.reason ?? 'Tenant isolation check failed.',
				statusCode: result.code === 'MISSING_TENANT_CONTEXT' ? 401 : 403,
				resourceType: resource.resourceType,
				resourceId: resource.resourceId,
			});
		}
	}

	public checkProjectAccess(
		context: TenantContext,
		project: TenantProjectDescriptor,
	): TenantAccessResult {
		const actorUserId = context.userId?.trim();
		if (!actorUserId) {
			return {
				allowed: false,
				code: 'MISSING_TENANT_CONTEXT',
				reason: 'Authenticated userId is required to access a project.',
			};
		}

		const ownerUserId = project.ownerUserId?.trim();
		if (!ownerUserId) {
			return {
				allowed: false,
				code: 'MISSING_RESOURCE_OWNER',
				reason: `Project "${project.projectId}" has no ownerUserId.`,
			};
		}

		if (context.projectId && context.projectId !== project.projectId) {
			return {
				allowed: false,
				code: 'PROJECT_TENANT_MISMATCH',
				reason: `Active project context "${context.projectId}" cannot access project "${project.projectId}".`,
			};
		}

		const isOwner = actorUserId === ownerUserId;
		const isCollaborator = Boolean(
			project.collaboratorUserIds?.includes(actorUserId),
		);
		if (!isOwner && !isCollaborator) {
			return {
				allowed: false,
				code: 'PROJECT_ACCESS_DENIED',
				reason: `User "${actorUserId}" does not have access to project "${project.projectId}".`,
			};
		}

		if (
			context.allowedProjectIds &&
			!context.allowedProjectIds.includes(project.projectId)
		) {
			return {
				allowed: false,
				code: 'PROJECT_ACCESS_DENIED',
				reason: `Project "${project.projectId}" is not in the caller's scoped project allowlist.`,
			};
		}

		return { allowed: true };
	}

	public assertProjectAccess(
		context: TenantContext,
		project: TenantProjectDescriptor,
	): void {
		const result = this.checkProjectAccess(context, project);
		if (!result.allowed) {
			throw new TenantIsolationError({
				code: result.code ?? 'PROJECT_ACCESS_DENIED',
				message: result.reason ?? 'Project access denied.',
				statusCode: result.code === 'MISSING_TENANT_CONTEXT' ? 401 : 403,
				resourceType: 'project',
				resourceId: project.projectId,
			});
		}
	}

	public filterTenantResources<
		T extends { readonly id: string; readonly userId: string; readonly projectId?: string },
	>(
		context: TenantContext,
		resources: ReadonlyArray<T>,
		resourceType = 'resource',
	): T[] {
		return resources.filter(
			(item) =>
				this.checkTenantMatch(context, {
					resourceType,
					resourceId: item.id,
					ownerUserId: item.userId,
					projectId: item.projectId,
				}).allowed,
		);
	}
}
