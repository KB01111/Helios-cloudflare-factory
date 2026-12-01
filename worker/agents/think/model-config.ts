import { ModelSize, type AIModelConfig } from '../inferutils/config.types';
import {
	resolveFreeOnlyThinkModel,
	resolveFreeOnlyThinkModelConfig,
} from '../../helios/think-bridge';

export const THINK_MODEL_ID = 'google-ai-studio/gemini-3.6-flash';

export const THINK_MODEL_CONFIG: AIModelConfig = {
	name: 'Gemini 3.6 Flash',
	size: ModelSize.REGULAR,
	provider: 'google-ai-studio',
	creditCost: 2,
	contextSize: 1_048_576,
};

function isFreeOnlyEnv(env?: Env | Readonly<Record<string, unknown>>): boolean {
	if (!env || typeof env !== 'object') return false;
	return (env as Readonly<Record<string, unknown>>).FREE_ONLY === 'true';
}

/**
 * Resolves the ThinkAgent model ID for the active environment.
 * When `FREE_ONLY === 'true'`, enforces a verified free-eligible model via
 * `resolveFreeOnlyThinkModel(env)` and never returns paid defaults.
 */
export function getThinkModelId(env?: Env | Readonly<Record<string, unknown>>): string {
	if (isFreeOnlyEnv(env)) {
		return resolveFreeOnlyThinkModel(env);
	}
	return THINK_MODEL_ID;
}

/**
 * Resolves the ThinkAgent model config for the active environment.
 */
export function getThinkModelConfig(
	env?: Env | Readonly<Record<string, unknown>>,
): AIModelConfig {
	if (isFreeOnlyEnv(env)) {
		return resolveFreeOnlyThinkModelConfig(env).config;
	}
	return THINK_MODEL_CONFIG;
}
