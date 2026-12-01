import {
	DEFAULT_DATA_GOVERNANCE_POLICY,
	type DataGovernancePolicy,
} from '../../../shared/helios/github-mcp-security';
import type {
	DataGovernanceTags,
	InferenceProviderId,
	ModelCapabilityProfile,
	ProviderDataRetentionPolicy,
} from '../../../shared/helios/intelligence';

export type GovernanceDeploymentEnvironment =
	| 'development'
	| 'staging'
	| 'production';

export type DataGovernanceBlockCode =
	| 'EEA_GEMINI_FREE_PROHIBITED'
	| 'SHARED_EU_GEMINI_FREE_PROHIBITED'
	| 'CONFIDENTIAL_REPO_TRAINING_PROVIDER'
	| 'PRIVATE_REPO_TRAINING_PROVIDER'
	| 'PII_OR_SECRETS_ON_TRAINING_PROVIDER'
	| 'PROTOTYPING_PROVIDER_IN_PRODUCTION'
	| 'PROTOTYPING_PROVIDER_DISABLED'
	| 'REGION_NOT_ALLOWED';

export interface DataGovernanceEvaluationInput {
	readonly providerId: InferenceProviderId;
	readonly modelProfile?: Partial<ModelCapabilityProfile>;
	readonly policy?: Partial<DataGovernancePolicy>;
	readonly tags?: Partial<DataGovernanceTags>;
	readonly environment?: GovernanceDeploymentEnvironment;
	readonly userRegion?: string;
	readonly sharedEuDeployment?: boolean;
	readonly isPrivateRepo?: boolean;
	readonly isFreeTier?: boolean;
	readonly providerRetentionPolicy?: ProviderDataRetentionPolicy;
}

export interface DataGovernanceDecision {
	readonly allowed: boolean;
	readonly providerId: InferenceProviderId;
	readonly reasons: string[];
	readonly blockedByCodes: DataGovernanceBlockCode[];
	readonly warnings: string[];
	readonly requiresSecretRedaction: boolean;
}

/**
 * ISO 3166-1 alpha-2 codes for the 27 EU member states + EEA (IS, LI, NO) + CH + UK (GB/UK) + aggregate codes.
 */
export const EEA_UK_CH_REGION_CODES: ReadonlySet<string> = new Set([
	'AT',
	'BE',
	'BG',
	'HR',
	'CY',
	'CZ',
	'DK',
	'EE',
	'FI',
	'FR',
	'DE',
	'GR',
	'HU',
	'IE',
	'IT',
	'LV',
	'LT',
	'LU',
	'MT',
	'NL',
	'PL',
	'PT',
	'RO',
	'SK',
	'SI',
	'ES',
	'SE',
	// Non-EU EEA
	'IS',
	'LI',
	'NO',
	// Switzerland & United Kingdom
	'CH',
	'GB',
	'UK',
	// Regional aliases
	'EU',
	'EEA',
]);

const DEFAULT_PROVIDER_RETENTION: Record<
	InferenceProviderId,
	ProviderDataRetentionPolicy
> = {
	groq: 'provider_standard',
	workers_ai: 'zero_retention',
	openrouter: 'trains_on_free_inputs',
	gemini: 'trains_on_free_inputs',
	nvidia_nim: 'provider_standard',
	ollama: 'local_private',
	openai_compatible: 'unknown',
};

export function isEeaOrUkOrChRegion(region?: string): boolean {
	if (!region) {
		return false;
	}
	const normalized = region.trim().toUpperCase();
	if (EEA_UK_CH_REGION_CODES.has(normalized)) {
		return true;
	}
	// Handle locale-style tags like "en-GB", "de-DE", "fr-CH"
	const parts = normalized.split(/[-_]/);
	if (parts.length >= 2 && EEA_UK_CH_REGION_CODES.has(parts[parts.length - 1])) {
		return true;
	}
	return false;
}

export class DataGovernanceGuard {
	private readonly basePolicy: DataGovernancePolicy;

	constructor(defaultPolicy?: Partial<DataGovernancePolicy>) {
		this.basePolicy = {
			...DEFAULT_DATA_GOVERNANCE_POLICY,
			...defaultPolicy,
		};
	}

	public evaluate(input: DataGovernanceEvaluationInput): DataGovernanceDecision {
		const policy: DataGovernancePolicy = {
			...this.basePolicy,
			...input.policy,
		};
		const tags = input.tags ?? {};
		const environment: GovernanceDeploymentEnvironment =
			input.environment ?? 'production';
		const isFreeTier = input.isFreeTier ?? true;
		const effectiveRegion = (input.userRegion ?? tags.region)?.trim().toUpperCase();
		const isEeaRegion =
			Boolean(tags.isEeaOrUkOrCh) || isEeaOrUkOrChRegion(effectiveRegion);
		const isSharedEuDeployment = Boolean(input.sharedEuDeployment);
		const isConfidentialRepo =
			Boolean(policy.confidentialRepo) || Boolean(tags.confidentialRepo);
		const isPrivateRepo = Boolean(input.isPrivateRepo) || isConfidentialRepo;
		const retentionPolicy: ProviderDataRetentionPolicy =
			input.providerRetentionPolicy ??
			input.modelProfile?.dataRetentionPolicy ??
			DEFAULT_PROVIDER_RETENTION[input.providerId];
		const trainsOnFreeInputs =
			retentionPolicy === 'trains_on_free_inputs' ||
			(input.providerId === 'gemini' && isFreeTier);

		const reasons: string[] = [];
		const blockedByCodes: DataGovernanceBlockCode[] = [];
		const warnings: string[] = [];

		// 1. Google Gemini Free EEA / Switzerland / UK & shared EU deployment prohibition
		if (input.providerId === 'gemini' && isFreeTier) {
			if (isSharedEuDeployment) {
				blockedByCodes.push('SHARED_EU_GEMINI_FREE_PROHIBITED');
				reasons.push(
					'Google Gemini Free (Unpaid Services) is prohibited for shared EU/EEA deployments under Gemini API Additional Terms.',
				);
			} else if (isEeaRegion) {
				blockedByCodes.push('EEA_GEMINI_FREE_PROHIBITED');
				reasons.push(
					`Google Gemini Free (Unpaid Services) is prohibited for users in EEA, Switzerland, or the UK (detected region: ${effectiveRegion ?? 'EEA/UK/CH'}).`,
				);
			} else if (!policy.allowEeaGemini && !effectiveRegion) {
				blockedByCodes.push('EEA_GEMINI_FREE_PROHIBITED');
				reasons.push(
					'Google Gemini Free requires an explicit non-EEA/CH/UK region or opt-in policy because Unpaid Services are restricted in EEA/CH/UK.',
				);
			} else {
				warnings.push(
					'Google Gemini Free may log prompts for product improvement outside EEA/CH/UK; ensure secret redaction is enabled.',
				);
			}
		}

		// 2. NVIDIA NIM & prototyping-only providers blocked in production workloads
		const isPrototypingProvider =
			input.providerId === 'nvidia_nim' ||
			Boolean(input.modelProfile?.prototypingOnly);
		if (isPrototypingProvider) {
			if (environment === 'production') {
				blockedByCodes.push('PROTOTYPING_PROVIDER_IN_PRODUCTION');
				reasons.push(
					`Provider "${input.providerId}" is governed by prototyping/trial terms (NVIDIA API Trial Terms) and is strictly forbidden in production workloads.`,
				);
			} else if (
				!policy.allowPrototypingProviders &&
				!tags.allowPrototypingProviders
			) {
				blockedByCodes.push('PROTOTYPING_PROVIDER_DISABLED');
				reasons.push(
					`Prototyping provider "${input.providerId}" requires explicit allowPrototypingProviders=true in ${environment} environments.`,
				);
			} else {
				warnings.push(
					`Prototyping provider "${input.providerId}" is active in ${environment}; do not promote to production.`,
				);
			}
		}

		// 3. Confidential / private repository & PII protection against training providers
		if (trainsOnFreeInputs && !tags.allowTrainingOnInputs) {
			if (isConfidentialRepo) {
				blockedByCodes.push('CONFIDENTIAL_REPO_TRAINING_PROVIDER');
				reasons.push(
					`Confidential repository workloads cannot be routed to provider "${input.providerId}" because its free tier may train on or retain prompts (${retentionPolicy}).`,
				);
			} else if (isPrivateRepo && policy.blockTrainingProvidersForPrivateRepos) {
				blockedByCodes.push('PRIVATE_REPO_TRAINING_PROVIDER');
				reasons.push(
					`Private repository blocked from provider "${input.providerId}" (retention: ${retentionPolicy}) by blockTrainingProvidersForPrivateRepos policy.`,
				);
			}

			if (tags.containsPiiOrSecrets) {
				blockedByCodes.push('PII_OR_SECRETS_ON_TRAINING_PROVIDER');
				reasons.push(
					`Requests flagged with PII or secrets cannot be sent to free-tier training provider "${input.providerId}".`,
				);
			}
		}

		// Also protect confidential repos from unknown retention policies
		if (
			isConfidentialRepo &&
			retentionPolicy === 'unknown' &&
			!tags.allowTrainingOnInputs
		) {
			blockedByCodes.push('CONFIDENTIAL_REPO_TRAINING_PROVIDER');
			reasons.push(
				`Confidential repository blocked from provider "${input.providerId}" due to unverified ("unknown") data retention policy.`,
			);
		}

		// 4. Allowed regions enforcement
		const allowedRegions = tags.allowedRegions ?? policy.allowedRegions;
		if (
			effectiveRegion &&
			allowedRegions.length > 0 &&
			!allowedRegions.map((r) => r.toUpperCase()).includes('GLOBAL')
		) {
			const normalizedAllowed = new Set(allowedRegions.map((r) => r.toUpperCase()));
			const matchesEuGroup =
				normalizedAllowed.has('EU') && isEeaOrUkOrChRegion(effectiveRegion);
			if (!normalizedAllowed.has(effectiveRegion) && !matchesEuGroup) {
				blockedByCodes.push('REGION_NOT_ALLOWED');
				reasons.push(
					`Region "${effectiveRegion}" is not permitted by allowedRegions (${allowedRegions.join(', ')}).`,
				);
			}
		}

		return {
			allowed: blockedByCodes.length === 0,
			providerId: input.providerId,
			reasons,
			blockedByCodes,
			warnings,
			requiresSecretRedaction: policy.redactSecretsBeforeInference,
		};
	}

	public filterAllowedModels(
		models: ReadonlyArray<ModelCapabilityProfile>,
		context: Omit<DataGovernanceEvaluationInput, 'providerId' | 'modelProfile'>,
	): {
		readonly allowed: ModelCapabilityProfile[];
		readonly blocked: Array<{
			readonly model: ModelCapabilityProfile;
			readonly decision: DataGovernanceDecision;
		}>;
	} {
		const allowed: ModelCapabilityProfile[] = [];
		const blocked: Array<{
			readonly model: ModelCapabilityProfile;
			readonly decision: DataGovernanceDecision;
		}> = [];

		for (const model of models) {
			const decision = this.evaluate({
				...context,
				providerId: model.providerId,
				modelProfile: model,
				providerRetentionPolicy: model.dataRetentionPolicy,
			});
			if (decision.allowed) {
				allowed.push(model);
			} else {
				blocked.push({ model, decision });
			}
		}

		return { allowed, blocked };
	}
}
