export type SandboxTokenScope =
	| 'workspace:read'
	| 'workspace:write'
	| 'command:exec'
	| 'git:branch'
	| 'preview:expose'
	| 'mcp:invoke';

export interface SandboxTokenPayload {
	readonly jti: string;
	readonly iss: 'helios-control-plane';
	readonly aud: 'helios-sandbox';
	readonly sub: string;
	readonly userId: string;
	readonly projectId: string;
	readonly taskId?: string;
	readonly sandboxSessionId?: string;
	readonly scopes: SandboxTokenScope[];
	readonly iat: number;
	readonly exp: number;
}

export interface MintSandboxTokenInput {
	readonly userId: string;
	readonly projectId: string;
	readonly taskId?: string;
	readonly sandboxSessionId?: string;
	readonly subject?: string;
	readonly scopes: ReadonlyArray<SandboxTokenScope>;
	readonly ttlSeconds?: number;
	readonly nowEpochSeconds?: number;
}

export interface MintedSandboxToken {
	readonly token: string;
	readonly payload: SandboxTokenPayload;
	readonly envVarName: 'HELIOS_SANDBOX_TOKEN';
}

export type SandboxTokenErrorCode =
	| 'INVALID_FORMAT'
	| 'INVALID_SIGNATURE'
	| 'MALFORMED_PAYLOAD'
	| 'INVALID_ISSUER_OR_AUDIENCE'
	| 'EXPIRED'
	| 'NOT_YET_VALID'
	| 'USER_MISMATCH'
	| 'PROJECT_MISMATCH'
	| 'TASK_MISMATCH'
	| 'INSUFFICIENT_SCOPE'
	| 'REVOKED';

export type VerifySandboxTokenResult =
	| {
			readonly valid: true;
			readonly payload: SandboxTokenPayload;
	  }
	| {
			readonly valid: false;
			readonly code: SandboxTokenErrorCode;
			readonly reason: string;
	  };

export interface VerifySandboxTokenOptions {
	readonly expectedUserId?: string;
	readonly expectedProjectId?: string;
	readonly expectedTaskId?: string;
	readonly requiredScopes?: ReadonlyArray<SandboxTokenScope>;
	readonly nowEpochSeconds?: number;
	readonly clockSkewSeconds?: number;
}

export interface SandboxTokenServiceOptions {
	readonly signingSecret: string;
	readonly defaultTtlSeconds?: number;
	readonly maxTtlSeconds?: number;
}

const TOKEN_PREFIX = 'hlst_';
const VALID_SCOPES: ReadonlySet<string> = new Set<SandboxTokenScope>([
	'workspace:read',
	'workspace:write',
	'command:exec',
	'git:branch',
	'preview:expose',
	'mcp:invoke',
]);

const FORBIDDEN_SANDBOX_ENV_PATTERNS: ReadonlyArray<RegExp> = [
	/API_KEY/i,
	/SECRET/i,
	/TOKEN/i,
	/PASSWORD/i,
	/PASSWD/i,
	/PRIVATE_KEY/i,
	/CLOUDFLARE_/i,
	/^CF_/i,
	/^GITHUB_/i,
	/^GH_/i,
	/^MODAL_/i,
	/^AWS_/i,
	/^OPENAI_/i,
	/^GROQ_/i,
	/^OPENROUTER_/i,
	/^GEMINI_/i,
	/^NVIDIA_/i,
	/^JWT_/i,
];

function bytesToBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += 1) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(encoded: string): Uint8Array | null {
	if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
		return null;
	}
	const padded = encoded
		.replace(/-/g, '+')
		.replace(/_/g, '/')
		.padEnd(encoded.length + ((4 - (encoded.length % 4)) % 4), '=');
	try {
		const binary = atob(padded);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i += 1) {
			bytes[i] = binary.charCodeAt(i);
		}
		return bytes;
	} catch {
		return null;
	}
}

/**
 * Constant-time equality comparison for equal-length signature byte arrays.
 */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) {
		return false;
	}
	let diff = 0;
	for (let i = 0; i < a.length; i += 1) {
		diff |= a[i] ^ b[i];
	}
	return diff === 0;
}

function isValidPayloadShape(raw: unknown): raw is SandboxTokenPayload {
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
		return false;
	}
	const obj = raw as Record<string, unknown>;
	if (
		typeof obj.jti !== 'string' ||
		obj.jti.length === 0 ||
		typeof obj.iss !== 'string' ||
		typeof obj.aud !== 'string' ||
		typeof obj.sub !== 'string' ||
		typeof obj.userId !== 'string' ||
		obj.userId.length === 0 ||
		typeof obj.projectId !== 'string' ||
		obj.projectId.length === 0 ||
		typeof obj.iat !== 'number' ||
		!Number.isFinite(obj.iat) ||
		typeof obj.exp !== 'number' ||
		!Number.isFinite(obj.exp) ||
		!Array.isArray(obj.scopes)
	) {
		return false;
	}
	if (
		obj.taskId !== undefined &&
		(typeof obj.taskId !== 'string' || obj.taskId.length === 0)
	) {
		return false;
	}
	if (
		obj.sandboxSessionId !== undefined &&
		(typeof obj.sandboxSessionId !== 'string' || obj.sandboxSessionId.length === 0)
	) {
		return false;
	}
	return obj.scopes.every(
		(scope) => typeof scope === 'string' && VALID_SCOPES.has(scope),
	);
}

export class SandboxTokenService {
	private readonly signingSecret: string;
	private readonly defaultTtlSeconds: number;
	private readonly maxTtlSeconds: number;
	private readonly revokedJtis = new Set<string>();
	private cachedKeyPromise: Promise<CryptoKey> | null = null;

	constructor(options: SandboxTokenServiceOptions) {
		if (!options.signingSecret || options.signingSecret.length < 16) {
			throw new Error(
				'SandboxTokenService requires a signingSecret of at least 16 characters.',
			);
		}
		this.signingSecret = options.signingSecret;
		this.defaultTtlSeconds = options.defaultTtlSeconds ?? 900;
		this.maxTtlSeconds = options.maxTtlSeconds ?? 3600;
	}

	public revoke(jti: string): void {
		this.revokedJtis.add(jti);
	}

	public isRevoked(jti: string): boolean {
		return this.revokedJtis.has(jti);
	}

	public async mint(input: MintSandboxTokenInput): Promise<MintedSandboxToken> {
		if (!input.userId.trim() || !input.projectId.trim()) {
			throw new Error('userId and projectId are required to mint a sandbox token.');
		}
		if (input.scopes.length === 0) {
			throw new Error('At least one SandboxTokenScope is required.');
		}

		const requestedTtl = input.ttlSeconds ?? this.defaultTtlSeconds;
		if (!Number.isInteger(requestedTtl) || requestedTtl <= 0) {
			throw new Error('ttlSeconds must be a positive integer.');
		}
		const ttl = Math.min(requestedTtl, this.maxTtlSeconds);
		const now = input.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
		const uniqueScopes = Array.from(new Set(input.scopes));

		const payload: SandboxTokenPayload = {
			jti: crypto.randomUUID(),
			iss: 'helios-control-plane',
			aud: 'helios-sandbox',
			sub: input.subject ?? input.sandboxSessionId ?? `sandbox:${input.projectId}`,
			userId: input.userId,
			projectId: input.projectId,
			...(input.taskId ? { taskId: input.taskId } : {}),
			...(input.sandboxSessionId
				? { sandboxSessionId: input.sandboxSessionId }
				: {}),
			scopes: uniqueScopes,
			iat: now,
			exp: now + ttl,
		};

		const payloadEncoded = bytesToBase64Url(
			new TextEncoder().encode(JSON.stringify(payload)),
		);
		const signingInput = `${TOKEN_PREFIX}${payloadEncoded}`;
		const signatureBytes = await this.signBytes(signingInput);
		const signatureEncoded = bytesToBase64Url(signatureBytes);

		return {
			token: `${signingInput}.${signatureEncoded}`,
			payload,
			envVarName: 'HELIOS_SANDBOX_TOKEN',
		};
	}

	public async verify(
		token: string,
		options?: VerifySandboxTokenOptions,
	): Promise<VerifySandboxTokenResult> {
		if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) {
			return {
				valid: false,
				code: 'INVALID_FORMAT',
				reason: 'Token must start with the Helios sandbox token prefix.',
			};
		}

		const dotIndex = token.indexOf('.');
		if (dotIndex === -1 || token.indexOf('.', dotIndex + 1) !== -1) {
			return {
				valid: false,
				code: 'INVALID_FORMAT',
				reason: 'Token must have exactly one payload.signature separator.',
			};
		}

		const signingInput = token.slice(0, dotIndex);
		const payloadEncoded = signingInput.slice(TOKEN_PREFIX.length);
		const signatureEncoded = token.slice(dotIndex + 1);

		const providedSignature = base64UrlToBytes(signatureEncoded);
		if (!providedSignature || providedSignature.length !== 32) {
			return {
				valid: false,
				code: 'INVALID_SIGNATURE',
				reason: 'Token signature is malformed.',
			};
		}

		const expectedSignature = await this.signBytes(signingInput);
		if (!constantTimeEqual(providedSignature, expectedSignature)) {
			return {
				valid: false,
				code: 'INVALID_SIGNATURE',
				reason: 'Token HMAC-SHA256 signature verification failed.',
			};
		}

		const payloadBytes = base64UrlToBytes(payloadEncoded);
		if (!payloadBytes) {
			return {
				valid: false,
				code: 'MALFORMED_PAYLOAD',
				reason: 'Token payload is not valid base64url.',
			};
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(new TextDecoder().decode(payloadBytes));
		} catch {
			return {
				valid: false,
				code: 'MALFORMED_PAYLOAD',
				reason: 'Token payload is not valid JSON.',
			};
		}

		if (!isValidPayloadShape(parsed)) {
			return {
				valid: false,
				code: 'MALFORMED_PAYLOAD',
				reason: 'Token payload failed schema validation.',
			};
		}

		if (
			parsed.iss !== 'helios-control-plane' ||
			parsed.aud !== 'helios-sandbox'
		) {
			return {
				valid: false,
				code: 'INVALID_ISSUER_OR_AUDIENCE',
				reason: 'Token issuer or audience mismatch.',
			};
		}

		if (this.revokedJtis.has(parsed.jti)) {
			return {
				valid: false,
				code: 'REVOKED',
				reason: 'Sandbox token has been revoked.',
			};
		}

		const now = options?.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
		const skew = options?.clockSkewSeconds ?? 0;

		if (now > parsed.exp + skew) {
			return {
				valid: false,
				code: 'EXPIRED',
				reason: 'Sandbox token has expired.',
			};
		}

		if (now + skew < parsed.iat) {
			return {
				valid: false,
				code: 'NOT_YET_VALID',
				reason: 'Sandbox token is not valid yet (iat in the future).',
			};
		}

		if (options?.expectedUserId && parsed.userId !== options.expectedUserId) {
			return {
				valid: false,
				code: 'USER_MISMATCH',
				reason: 'Token userId does not match expected user.',
			};
		}

		if (
			options?.expectedProjectId &&
			parsed.projectId !== options.expectedProjectId
		) {
			return {
				valid: false,
				code: 'PROJECT_MISMATCH',
				reason: 'Token projectId does not match expected project.',
			};
		}

		if (options?.expectedTaskId && parsed.taskId !== options.expectedTaskId) {
			return {
				valid: false,
				code: 'TASK_MISMATCH',
				reason: 'Token taskId does not match expected task.',
			};
		}

		if (options?.requiredScopes && options.requiredScopes.length > 0) {
			const granted = new Set<SandboxTokenScope>(parsed.scopes);
			const missing = options.requiredScopes.filter((s) => !granted.has(s));
			if (missing.length > 0) {
				return {
					valid: false,
					code: 'INSUFFICIENT_SCOPE',
					reason: `Token is missing required scope(s): ${missing.join(', ')}.`,
				};
			}
		}

		return {
			valid: true,
			payload: parsed,
		};
	}

	/**
	 * Builds a strictly sanitized sandbox environment dictionary containing ONLY
	 * the short-lived HELIOS_SANDBOX_TOKEN and non-secret env vars.
	 * Guarantees sandboxes never receive provider API keys or control-plane secrets.
	 */
	public buildSanitizedSandboxEnv(
		mintedToken: string,
		extraEnv?: Readonly<Record<string, string>>,
	): Record<string, string> {
		const sanitized: Record<string, string> = {};
		if (extraEnv) {
			for (const [key, value] of Object.entries(extraEnv)) {
				const isForbidden = FORBIDDEN_SANDBOX_ENV_PATTERNS.some((pattern) =>
					pattern.test(key),
				);
				if (!isForbidden) {
					sanitized[key] = value;
				}
			}
		}
		sanitized.HELIOS_SANDBOX_TOKEN = mintedToken;
		return sanitized;
	}

	private async getHmacKey(): Promise<CryptoKey> {
		if (!this.cachedKeyPromise) {
			const rawKey = new TextEncoder().encode(this.signingSecret);
			this.cachedKeyPromise = crypto.subtle.importKey(
				'raw',
				rawKey,
				{ name: 'HMAC', hash: 'SHA-256' },
				false,
				['sign'],
			);
		}
		return this.cachedKeyPromise;
	}

	private async signBytes(message: string): Promise<Uint8Array> {
		const key = await this.getHmacKey();
		const signature = await crypto.subtle.sign(
			'HMAC',
			key,
			new TextEncoder().encode(message),
		);
		return new Uint8Array(signature);
	}
}
