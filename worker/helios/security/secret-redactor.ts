import type {
	SecretRedactionMatch,
	SecretRedactionReport,
} from '../../../shared/helios/github-mcp-security';

export type SecretTargetContext = SecretRedactionReport['targetContext'];

export interface SecretPatternRule {
	readonly ruleId: string;
	readonly secretType: string;
	readonly regex: RegExp;
	readonly confidence: 'low' | 'medium' | 'high';
	readonly replacementToken: string;
	readonly captureGroup?: number;
	readonly validator?: (candidate: string) => boolean;
}

export interface SecretRedactionOptions {
	readonly targetContext?: SecretTargetContext;
	readonly fieldPath?: string;
	readonly customRules?: ReadonlyArray<SecretPatternRule>;
	readonly enableHighEntropy?: boolean;
	readonly minEntropy?: number;
	readonly minEntropyLength?: number;
}

export interface SecretRedactionResult {
	readonly redactedText: string;
	readonly report: SecretRedactionReport;
}

export interface ObjectRedactionResult<T> {
	readonly redactedValue: T;
	readonly report: SecretRedactionReport;
}

const REDACTED_MARKER_PREFIX = '[REDACTED:';

export function calculateShannonEntropy(value: string): number {
	if (value.length === 0) {
		return 0;
	}
	const frequencies = new Map<string, number>();
	for (let i = 0; i < value.length; i += 1) {
		const ch = value[i];
		frequencies.set(ch, (frequencies.get(ch) ?? 0) + 1);
	}
	let entropy = 0;
	for (const count of frequencies.values()) {
		const probability = count / value.length;
		entropy -= probability * Math.log2(probability);
	}
	return entropy;
}

function getLineNumber(text: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index && i < text.length; i += 1) {
		if (text.charCodeAt(i) === 10) {
			line += 1;
		}
	}
	return line;
}

function isAlreadyRedacted(value: string): boolean {
	return value.includes(REDACTED_MARKER_PREFIX);
}

function hasMixedCharClasses(value: string): boolean {
	let classes = 0;
	if (/[a-z]/.test(value)) classes += 1;
	if (/[A-Z]/.test(value)) classes += 1;
	if (/[0-9]/.test(value)) classes += 1;
	if (/[^A-Za-z0-9]/.test(value)) classes += 1;
	return classes >= 2;
}

export const BUILT_IN_SECRET_RULES: ReadonlyArray<SecretPatternRule> = [
	// PEM private key blocks (must run before line-oriented rules)
	{
		ruleId: 'pem_private_key',
		secretType: 'pem_private_key',
		regex:
			/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
		confidence: 'high',
		replacementToken: '[REDACTED:PEM_PRIVATE_KEY]',
	},
	// GitHub tokens (fine-grained PAT, classic PAT, OAuth, App installation, user, refresh)
	{
		ruleId: 'github_fine_grained_pat',
		secretType: 'github_pat',
		regex: /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:GITHUB_PAT]',
	},
	{
		ruleId: 'github_classic_pat',
		secretType: 'github_token',
		regex: /\bghp_[A-Za-z0-9]{20,255}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:GITHUB_TOKEN]',
	},
	{
		ruleId: 'github_oauth_token',
		secretType: 'github_oauth_token',
		regex: /\bgho_[A-Za-z0-9]{20,255}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:GITHUB_OAUTH_TOKEN]',
	},
	{
		ruleId: 'github_app_token',
		secretType: 'github_app_token',
		regex: /\bgh[sur]_[A-Za-z0-9]{20,255}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:GITHUB_APP_TOKEN]',
	},
	// OpenRouter, Anthropic, OpenAI, Groq, NVIDIA
	{
		ruleId: 'openrouter_api_key',
		secretType: 'openrouter_api_key',
		regex: /\bsk-or-(?:v1-)?[A-Za-z0-9_-]{20,256}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:OPENROUTER_API_KEY]',
	},
	{
		ruleId: 'anthropic_api_key',
		secretType: 'anthropic_api_key',
		regex: /\bsk-ant-[A-Za-z0-9_-]{20,256}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:ANTHROPIC_API_KEY]',
	},
	{
		ruleId: 'openai_api_key',
		secretType: 'openai_api_key',
		regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,256}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:OPENAI_API_KEY]',
	},
	{
		ruleId: 'groq_api_key',
		secretType: 'groq_api_key',
		regex: /\bgsk_[A-Za-z0-9_-]{20,256}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:GROQ_API_KEY]',
	},
	{
		ruleId: 'nvidia_api_key',
		secretType: 'nvidia_api_key',
		regex: /\bnvapi-[A-Za-z0-9_-]{20,256}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:NVIDIA_API_KEY]',
	},
	// Google API keys
	{
		ruleId: 'google_api_key',
		secretType: 'google_api_key',
		regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:GOOGLE_API_KEY]',
	},
	// Modal credentials (token id & token secret)
	{
		ruleId: 'modal_token_id',
		secretType: 'modal_token_id',
		regex: /\bak-[A-Za-z0-9]{16,128}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:MODAL_TOKEN_ID]',
	},
	{
		ruleId: 'modal_token_secret',
		secretType: 'modal_token_secret',
		regex: /\bas-[A-Za-z0-9]{16,128}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:MODAL_TOKEN_SECRET]',
	},
	// AWS Access Key IDs
	{
		ruleId: 'aws_access_key_id',
		secretType: 'aws_access_key_id',
		regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:AWS_ACCESS_KEY_ID]',
	},
	// Cloudflare API tokens (prefixed tokens, v1.0 tokens, and labeled assignments)
	{
		ruleId: 'cloudflare_prefixed_token',
		secretType: 'cloudflare_api_token',
		regex: /\b(?:cfat|cfut)_[A-Za-z0-9_-]{20,128}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:CLOUDFLARE_API_TOKEN]',
	},
	{
		ruleId: 'cloudflare_v1_token',
		secretType: 'cloudflare_api_token',
		regex: /\bv1\.0-[a-f0-9]{24}-[a-f0-9]{48,128}\b/gi,
		confidence: 'high',
		replacementToken: '[REDACTED:CLOUDFLARE_API_TOKEN]',
	},
	{
		ruleId: 'cloudflare_env_token',
		secretType: 'cloudflare_api_token',
		regex:
			/\b(?:CLOUDFLARE_API_TOKEN|CF_API_TOKEN|CLOUDFLARE_API_KEY|X-Auth-Key)\s*[:=]\s*['"]?([A-Za-z0-9_-]{32,128})['"]?/gi,
		confidence: 'high',
		replacementToken: '[REDACTED:CLOUDFLARE_API_TOKEN]',
		captureGroup: 1,
	},
	// Helios sandbox token
	{
		ruleId: 'helios_sandbox_token',
		secretType: 'helios_sandbox_token',
		regex: /\bhlst_[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:HELIOS_SANDBOX_TOKEN]',
	},
	// JSON Web Tokens (header.payload.signature)
	{
		ruleId: 'jwt_token',
		secretType: 'jwt',
		regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
		confidence: 'high',
		replacementToken: '[REDACTED:JWT]',
	},
	// Bearer authorization headers
	{
		ruleId: 'bearer_header',
		secretType: 'bearer_token',
		regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})\b/gi,
		confidence: 'high',
		replacementToken: '[REDACTED:BEARER_TOKEN]',
		captureGroup: 1,
		validator: (candidate) => !isAlreadyRedacted(candidate),
	},
	// URL embedded basic-auth credentials (https://user:pass@host)
	{
		ruleId: 'url_basic_auth',
		secretType: 'url_credentials',
		regex: /\bhttps?:\/\/[^:\s/@]{1,128}:([^@\s/]{4,256})@/gi,
		confidence: 'high',
		replacementToken: '[REDACTED:URL_PASSWORD]',
		captureGroup: 1,
		validator: (candidate) => !isAlreadyRedacted(candidate),
	},
];

const HIGH_ENTROPY_ASSIGNMENT_REGEX =
	/\b(?:[A-Z0-9_]*?(?:API_KEY|API_SECRET|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET|WEBHOOK_SECRET|SIGNING_SECRET|GATEWAY_SECRET|PASSWORD|PASSWD|TOKEN)|(?:api[_-]?key|api[_-]?secret|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|webhook[_-]?secret|signing[_-]?secret|password|passwd))\s*[:=]\s*['"]?([A-Za-z0-9/+_=-]{20,256})['"]?/gi;

export class SecretRedactor {
	private readonly defaultRules: ReadonlyArray<SecretPatternRule>;
	private readonly defaultMinEntropy: number;
	private readonly defaultMinEntropyLength: number;

	constructor(options?: {
		readonly customRules?: ReadonlyArray<SecretPatternRule>;
		readonly minEntropy?: number;
		readonly minEntropyLength?: number;
	}) {
		this.defaultRules = [
			...BUILT_IN_SECRET_RULES,
			...(options?.customRules ?? []),
		];
		this.defaultMinEntropy = options?.minEntropy ?? 3.4;
		this.defaultMinEntropyLength = options?.minEntropyLength ?? 20;
	}

	public redact(
		input: string,
		options?: SecretRedactionOptions,
	): SecretRedactionResult {
		const targetContext: SecretTargetContext = options?.targetContext ?? 'log';
		const fieldPath = options?.fieldPath;
		const scannedBytes = new TextEncoder().encode(input).byteLength;
		const scannedAt = new Date().toISOString();

		if (input.length === 0) {
			return {
				redactedText: input,
				report: {
					redacted: false,
					matchCount: 0,
					matches: [],
					scannedBytes: 0,
					targetContext,
					scannedAt,
				},
			};
		}

		const rules: ReadonlyArray<SecretPatternRule> = options?.customRules
			? [...this.defaultRules, ...options.customRules]
			: this.defaultRules;

		const matches: SecretRedactionMatch[] = [];
		let currentText = input;

		for (const rule of rules) {
			const flags = rule.regex.flags.includes('g')
				? rule.regex.flags
				: `${rule.regex.flags}g`;
			const regex = new RegExp(rule.regex.source, flags);

			currentText = this.applyRule(currentText, rule, regex, matches, fieldPath);
		}

		const enableHighEntropy = options?.enableHighEntropy ?? true;
		if (enableHighEntropy) {
			const minEntropy = options?.minEntropy ?? this.defaultMinEntropy;
			const minLength = options?.minEntropyLength ?? this.defaultMinEntropyLength;
			const highEntropyRule: SecretPatternRule = {
				ruleId: 'high_entropy_assignment',
				secretType: 'high_entropy_secret',
				regex: HIGH_ENTROPY_ASSIGNMENT_REGEX,
				confidence: 'medium',
				replacementToken: '[REDACTED:HIGH_ENTROPY_SECRET]',
				captureGroup: 1,
				validator: (candidate: string) =>
					!isAlreadyRedacted(candidate) &&
					candidate.length >= minLength &&
					hasMixedCharClasses(candidate) &&
					calculateShannonEntropy(candidate) >= minEntropy,
			};
			const regex = new RegExp(
				HIGH_ENTROPY_ASSIGNMENT_REGEX.source,
				HIGH_ENTROPY_ASSIGNMENT_REGEX.flags,
			);
			currentText = this.applyRule(
				currentText,
				highEntropyRule,
				regex,
				matches,
				fieldPath,
			);
		}

		return {
			redactedText: currentText,
			report: {
				redacted: matches.length > 0,
				matchCount: matches.length,
				matches,
				scannedBytes,
				targetContext,
				scannedAt,
			},
		};
	}

	public redactObject<T>(
		value: T,
		options?: SecretRedactionOptions,
	): ObjectRedactionResult<T> {
		const targetContext: SecretTargetContext = options?.targetContext ?? 'tool_output';
		const aggregatedMatches: SecretRedactionMatch[] = [];
		let totalScannedBytes = 0;

		const visit = (node: unknown, path: string): unknown => {
			if (typeof node === 'string') {
				const result = this.redact(node, {
					...options,
					targetContext,
					fieldPath: path || options?.fieldPath,
				});
				totalScannedBytes += result.report.scannedBytes;
				aggregatedMatches.push(...result.report.matches);
				return result.redactedText;
			}
			if (Array.isArray(node)) {
				return node.map((item, idx) => visit(item, `${path}[${idx}]`));
			}
			if (node !== null && typeof node === 'object') {
				const out: Record<string, unknown> = {};
				for (const [key, entry] of Object.entries(node as Record<string, unknown>)) {
					const nextPath = path ? `${path}.${key}` : key;
					out[key] = visit(entry, nextPath);
				}
				return out;
			}
			return node;
		};

		const redactedValue = visit(value, options?.fieldPath ?? '') as T;
		return {
			redactedValue,
			report: {
				redacted: aggregatedMatches.length > 0,
				matchCount: aggregatedMatches.length,
				matches: aggregatedMatches,
				scannedBytes: totalScannedBytes,
				targetContext,
				scannedAt: new Date().toISOString(),
			},
		};
	}

	private applyRule(
		text: string,
		rule: SecretPatternRule,
		regex: RegExp,
		matches: SecretRedactionMatch[],
		fieldPath?: string,
	): string {
		let result = '';
		let lastIndex = 0;
		let execMatch: RegExpExecArray | null = regex.exec(text);

		while (execMatch !== null) {
			const fullMatch = execMatch[0];
			const matchStart = execMatch.index;
			const matchEnd = matchStart + fullMatch.length;

			const captureIndex = rule.captureGroup;
			const candidate =
				captureIndex !== undefined ? execMatch[captureIndex] : fullMatch;

			if (
				candidate !== undefined &&
				candidate.length > 0 &&
				!isAlreadyRedacted(candidate) &&
				(!rule.validator || rule.validator(candidate))
			) {
				let replacedSegment: string;
				if (captureIndex !== undefined) {
					const innerOffset = fullMatch.indexOf(candidate);
					if (innerOffset >= 0) {
						replacedSegment =
							fullMatch.slice(0, innerOffset) +
							rule.replacementToken +
							fullMatch.slice(innerOffset + candidate.length);
					} else {
						replacedSegment = rule.replacementToken;
					}
				} else {
					replacedSegment = rule.replacementToken;
				}

				result += text.slice(lastIndex, matchStart) + replacedSegment;
				lastIndex = matchEnd;

				matches.push({
					ruleId: rule.ruleId,
					secretType: rule.secretType,
					...(fieldPath ? { fieldPath } : {}),
					lineNumber: getLineNumber(text, matchStart),
					replacementToken: rule.replacementToken,
					confidence: rule.confidence,
				});
			}

			if (fullMatch.length === 0) {
				regex.lastIndex += 1;
			}
			execMatch = regex.exec(text);
		}

		if (lastIndex === 0) {
			return text;
		}
		return result + text.slice(lastIndex);
	}
}

export function redactSecrets(
	input: string,
	options?: SecretRedactionOptions,
): SecretRedactionResult {
	return new SecretRedactor().redact(input, options);
}
