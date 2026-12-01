import {
	PreviewSessionSchema,
	type PreviewSession,
	type PreviewTier,
	type ProjectType,
} from 'shared/helios';
import type { ExecutionProvider } from './types';

/**
 * Helios 4-Tier Preview System (Replaces Paid Cloudflare Dynamic Workers)
 *
 * - Tier 1 (`tier1_browser`): Sandboxed browser preview for frontend-only
 *   static/React/Vite projects. Generates strict CSP + `<iframe sandbox="allow-scripts">`
 *   isolation metadata (NO `allow-same-origin`). Strictly REFUSES backend preview claims.
 * - Tier 2 (`tier2_modal_dev`): Isolated Modal Linux dev server preview via
 *   encrypted HTTPS tunnel for Node/Python/Vite/full-stack/Rust/Next.js apps.
 * - Tier 3 (`tier3_ci_static`): CI-generated build artifacts & GitHub Pages
 *   static preview.
 * - Tier 4 (`tier4_free_worker`): Approval-gated free Cloudflare Worker
 *   deployment preview (`*.workers.dev`).
 *
 * Security Invariants:
 * - Signed HMAC-SHA256 preview authorization tokens (WebCrypto `crypto.subtle`).
 * - Separate preview origin enforcement (preview origin !== control-plane origin).
 * - Strict expiry, cancellation, token revocation, and cleanup.
 * - Zero control-plane cookie, Authorization, CSRF, or API credential leakage.
 */

const FRONTEND_ONLY_PROJECT_TYPES: ReadonlySet<ProjectType> = new Set([
	'static',
	'react_vite',
]);

const MODAL_PREVIEW_PROJECT_TYPES: ReadonlySet<ProjectType> = new Set([
	'static',
	'react_vite',
	'cloudflare_worker',
	'cloudflare_fullstack',
	'node',
	'python',
	'nextjs',
	'rust',
	'dotnet',
	'existing_github',
]);

const FREE_WORKER_PREVIEW_PROJECT_TYPES: ReadonlySet<ProjectType> = new Set([
	'static',
	'react_vite',
	'cloudflare_worker',
	'cloudflare_fullstack',
]);

const STRIPPED_CONTROL_PLANE_HEADERS: ReadonlySet<string> = new Set([
	'cookie',
	'set-cookie',
	'authorization',
	'proxy-authorization',
	'x-csrf-token',
	'x-xsrf-token',
	'x-helios-control-token',
	'x-api-key',
	'cf-access-jwt-assertion',
]);

export const STRICT_BROWSER_PREVIEW_IFRAME_SANDBOX = 'allow-scripts';

export const STRICT_BROWSER_PREVIEW_CSP = [
	"default-src 'none'",
	"script-src 'unsafe-inline' blob:",
	"style-src 'unsafe-inline' blob:",
	'img-src data: blob:',
	'font-src data:',
	"connect-src 'none'",
	"form-action 'none'",
	"base-uri 'none'",
	"object-src 'none'",
].join('; ');

export interface BrowserPreviewIsolationMetadata {
	iframeSandbox: string;
	contentSecurityPolicy: string;
	referrerPolicy: 'no-referrer';
	isolatedOrigin: true;
	allowSameOrigin: false;
	allowsBackendExecution: false;
	srcDocHtml?: string;
}

export interface PreviewTokenPayload {
	sid: string;
	uid: string;
	pid: string;
	tier: PreviewTier;
	iat: number;
	exp: number;
}

export interface PreviewTokenVerificationResult {
	valid: boolean;
	reason?: string;
	payload?: PreviewTokenPayload;
}

export interface StartPreviewRequest {
	projectId: string;
	userId: string;
	projectType: ProjectType;
	tier: PreviewTier;
	workspaceId?: string;
	sandboxSessionId?: string;
	requiresBackend?: boolean;
	previewUrl?: string;
	port?: number;
	htmlBundle?: string;
	ttlSeconds?: number;
	isPublic?: boolean;
	approvalId?: string;
	approvedBy?: string;
}

export interface ManagedPreviewRecord {
	session: PreviewSession;
	authToken: string;
	responseHeaders: Record<string, string>;
	isolation?: BrowserPreviewIsolationMetadata;
	approvalId?: string;
}

export interface PreviewManagerConfig {
	signingSecret: string;
	controlPlaneOrigin: string;
	defaultTtlSeconds?: number;
	maxTtlSeconds?: number;
	modalProvider?: ExecutionProvider;
	now?: () => Date;
}

export class PreviewPolicyError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = 'PreviewPolicyError';
		this.code = code;
	}
}

function toBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += 1) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(encoded: string): Uint8Array {
	const padded = encoded.replace(/-/g, '+').replace(/_/g, '/').padEnd(
		Math.ceil(encoded.length / 4) * 4,
		'=',
	);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
	const keyBytes = new TextEncoder().encode(secret);
	return crypto.subtle.importKey(
		'raw',
		keyBytes,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign', 'verify'],
	);
}

/**
 * Strips all control-plane cookies, tokens, and auth headers so preview
 * responses and proxied requests can never leak control-plane credentials.
 */
export function sanitizePreviewHeaders(
	rawHeaders: Record<string, string>,
): Record<string, string> {
	const safe: Record<string, string> = {};
	for (const [key, value] of Object.entries(rawHeaders)) {
		if (STRIPPED_CONTROL_PLANE_HEADERS.has(key.toLowerCase())) {
			continue;
		}
		safe[key] = value;
	}
	return safe;
}

/**
 * Enforces separate preview origin isolation so previewed untrusted code
 * never shares origin/cookies/storage/APIs with the Helios control plane.
 */
export function validatePreviewOrigin(
	previewUrl: string,
	controlPlaneOrigin: string,
): { valid: boolean; reason?: string; origin?: string } {
	let parsedPreview: URL;
	let parsedControl: URL;
	try {
		parsedPreview = new URL(previewUrl);
		parsedControl = new URL(controlPlaneOrigin);
	} catch {
		return { valid: false, reason: 'Invalid preview or control-plane URL.' };
	}

	const isLocalDev =
		parsedPreview.hostname === '127.0.0.1' || parsedPreview.hostname === 'localhost';
	if (parsedPreview.protocol !== 'https:' && !(isLocalDev && parsedPreview.protocol === 'http:')) {
		return {
			valid: false,
			reason: `Preview URL must use HTTPS (got '${parsedPreview.protocol}').`,
		};
	}

	if (parsedPreview.origin.toLowerCase() === parsedControl.origin.toLowerCase()) {
		return {
			valid: false,
			reason: `Preview origin (${parsedPreview.origin}) MUST be separate from control-plane origin (${parsedControl.origin}) to prevent cookie, token, and API leakage.`,
		};
	}

	return { valid: true, origin: parsedPreview.origin };
}

export class PreviewManager {
	private readonly signingSecret: string;
	private readonly controlPlaneOrigin: string;
	private readonly defaultTtlSeconds: number;
	private readonly maxTtlSeconds: number;
	private readonly modalProvider?: ExecutionProvider;
	private readonly now: () => Date;

	private readonly records = new Map<string, ManagedPreviewRecord>();
	private readonly revokedSessionIds = new Set<string>();

	constructor(config: PreviewManagerConfig) {
		if (!config.signingSecret || config.signingSecret.trim().length < 16) {
			throw new PreviewPolicyError(
				'PREVIEW_SIGNING_SECRET_TOO_SHORT',
				'PreviewManager requires a signingSecret of at least 16 characters.',
			);
		}
		this.signingSecret = config.signingSecret.trim();
		this.controlPlaneOrigin = config.controlPlaneOrigin.trim().replace(/\/+$/, '');
		this.defaultTtlSeconds = config.defaultTtlSeconds ?? 900;
		this.maxTtlSeconds = config.maxTtlSeconds ?? 3600;
		this.modalProvider = config.modalProvider;
		this.now = config.now ?? (() => new Date());
	}

	/**
	 * Starts a preview session under one of the 4 Helios preview tiers.
	 */
	async startPreview(request: StartPreviewRequest): Promise<ManagedPreviewRecord> {
		const nowDate = this.now();
		const nowMs = nowDate.getTime();
		const nowIso = nowDate.toISOString();
		const ttlSeconds = Math.min(
			Math.max(30, request.ttlSeconds ?? this.defaultTtlSeconds),
			this.maxTtlSeconds,
		);
		const expiresAtMs = nowMs + ttlSeconds * 1000;
		const expiresAtIso = new Date(expiresAtMs).toISOString();
		const sessionId = `prev_${crypto.randomUUID()}`;

		let resolvedUrl: string | undefined = request.previewUrl;
		let resolvedPort: number | undefined = request.port;
		let isolation: BrowserPreviewIsolationMetadata | undefined;
		let responseHeaders: Record<string, string>;

		switch (request.tier) {
			case 'tier1_browser': {
				// Strictly refuse backend preview claims in Tier 1 browser preview!
				if (request.requiresBackend || !FRONTEND_ONLY_PROJECT_TYPES.has(request.projectType)) {
					throw new PreviewPolicyError(
						'BACKEND_NOT_SUPPORTED_IN_BROWSER_PREVIEW',
						`Tier 1 browser preview only supports frontend-only static/React/Vite apps and strictly refuses backend preview claims (projectType='${request.projectType}', requiresBackend=${Boolean(request.requiresBackend)}). Use tier2_modal_dev or tier4_free_worker instead.`,
					);
				}

				if (resolvedUrl) {
					const originCheck = validatePreviewOrigin(resolvedUrl, this.controlPlaneOrigin);
					if (!originCheck.valid) {
						throw new PreviewPolicyError(
							'PREVIEW_ORIGIN_ISOLATION_VIOLATION',
							originCheck.reason ?? 'Preview origin violates isolation policy.',
						);
					}
				}

				isolation = {
					iframeSandbox: STRICT_BROWSER_PREVIEW_IFRAME_SANDBOX,
					contentSecurityPolicy: STRICT_BROWSER_PREVIEW_CSP,
					referrerPolicy: 'no-referrer',
					isolatedOrigin: true,
					allowSameOrigin: false,
					allowsBackendExecution: false,
					srcDocHtml: request.htmlBundle,
				};

				responseHeaders = this.buildSecurityHeaders(STRICT_BROWSER_PREVIEW_CSP);
				break;
			}

			case 'tier2_modal_dev': {
				if (!MODAL_PREVIEW_PROJECT_TYPES.has(request.projectType)) {
					throw new PreviewPolicyError(
						'TIER2_UNSUPPORTED_PROJECT_TYPE',
						`Tier 2 Modal Linux dev preview cannot run native desktop/mobile project type '${request.projectType}'.`,
					);
				}

				if (!resolvedUrl && request.sandboxSessionId && this.modalProvider) {
					const tunnels = await this.modalProvider.getPreviewTunnels(request.sandboxSessionId);
					const matching = request.port
						? tunnels.find((t) => t.port === request.port)
						: tunnels[0];
					if (matching) {
						resolvedUrl = matching.url;
						resolvedPort = matching.port;
					}
				}

				if (!resolvedUrl) {
					throw new PreviewPolicyError(
						'TIER2_TUNNEL_URL_REQUIRED',
						'Tier 2 Modal dev server preview requires an active Modal tunnel URL.',
					);
				}

				const originCheck = validatePreviewOrigin(resolvedUrl, this.controlPlaneOrigin);
				if (!originCheck.valid) {
					throw new PreviewPolicyError(
						'PREVIEW_ORIGIN_ISOLATION_VIOLATION',
						originCheck.reason ?? 'Modal preview URL violates origin isolation.',
					);
				}

				responseHeaders = this.buildSecurityHeaders(
					"default-src 'self'; frame-ancestors 'none'; base-uri 'self'",
				);
				break;
			}

			case 'tier3_ci_static': {
				if (request.requiresBackend) {
					throw new PreviewPolicyError(
						'TIER3_BACKEND_NOT_SUPPORTED',
						'Tier 3 CI static / GitHub Pages preview serves static build artifacts only and cannot run backend servers.',
					);
				}
				if (!resolvedUrl) {
					throw new PreviewPolicyError(
						'TIER3_ARTIFACT_URL_REQUIRED',
						'Tier 3 CI static preview requires a GitHub Pages or CI artifact preview URL.',
					);
				}

				const originCheck = validatePreviewOrigin(resolvedUrl, this.controlPlaneOrigin);
				if (!originCheck.valid) {
					throw new PreviewPolicyError(
						'PREVIEW_ORIGIN_ISOLATION_VIOLATION',
						originCheck.reason ?? 'Tier 3 preview URL violates origin isolation.',
					);
				}

				responseHeaders = this.buildSecurityHeaders(
					"default-src 'self' https:; object-src 'none'; base-uri 'self'",
				);
				break;
			}

			case 'tier4_free_worker': {
				if (!request.approvalId || !request.approvedBy) {
					throw new PreviewPolicyError(
						'TIER4_APPROVAL_REQUIRED',
						'Tier 4 free Cloudflare Worker deployment preview requires explicit human approval (approvalId and approvedBy).',
					);
				}

				if (!FREE_WORKER_PREVIEW_PROJECT_TYPES.has(request.projectType)) {
					throw new PreviewPolicyError(
						'TIER4_INCOMPATIBLE_PROJECT_TYPE',
						`Project type '${request.projectType}' is not compatible with free Cloudflare Worker preview.`,
					);
				}

				if (!resolvedUrl) {
					throw new PreviewPolicyError(
						'TIER4_WORKER_URL_REQUIRED',
						'Tier 4 free Worker preview requires a deployed *.workers.dev preview URL.',
					);
				}

				const originCheck = validatePreviewOrigin(resolvedUrl, this.controlPlaneOrigin);
				if (!originCheck.valid) {
					throw new PreviewPolicyError(
						'PREVIEW_ORIGIN_ISOLATION_VIOLATION',
						originCheck.reason ?? 'Tier 4 Worker preview URL violates origin isolation.',
					);
				}

				responseHeaders = this.buildSecurityHeaders(
					"default-src 'self' https:; object-src 'none'; base-uri 'self'",
				);
				break;
			}
		}

		const session = PreviewSessionSchema.parse({
			id: sessionId,
			projectId: request.projectId,
			userId: request.userId,
			workspaceId: request.workspaceId,
			sandboxSessionId: request.sandboxSessionId,
			tier: request.tier,
			status: 'live',
			url: resolvedUrl,
			port: resolvedPort,
			isPublic: request.isPublic ?? false,
			healthCheckedAt: nowIso,
			expiresAt: expiresAtIso,
			createdAt: nowIso,
			updatedAt: nowIso,
		});

		const authToken = await this.issuePreviewToken({
			sid: session.id,
			uid: session.userId,
			pid: session.projectId,
			tier: session.tier,
			iat: Math.floor(nowMs / 1000),
			exp: Math.floor(expiresAtMs / 1000),
		});

		const record: ManagedPreviewRecord = {
			session,
			authToken,
			responseHeaders,
			isolation,
			approvalId: request.approvalId,
		};

		this.records.set(session.id, record);
		return record;
	}

	async issuePreviewToken(payload: PreviewTokenPayload): Promise<string> {
		const encodedPayload = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
		const key = await importHmacKey(this.signingSecret);
		const sigBuffer = await crypto.subtle.sign(
			'HMAC',
			key,
			new TextEncoder().encode(encodedPayload),
		);
		const encodedSig = toBase64Url(new Uint8Array(sigBuffer));
		return `${encodedPayload}.${encodedSig}`;
	}

	async verifyPreviewToken(
		token: string,
		expectedSessionId?: string,
	): Promise<PreviewTokenVerificationResult> {
		const parts = token.split('.');
		if (parts.length !== 2 || !parts[0] || !parts[1]) {
			return { valid: false, reason: 'Malformed preview authorization token.' };
		}

		const [encodedPayload, encodedSig] = parts;
		try {
			const key = await importHmacKey(this.signingSecret);
			const sigBytes = fromBase64Url(encodedSig);
			const verified = await crypto.subtle.verify(
				'HMAC',
				key,
				sigBytes,
				new TextEncoder().encode(encodedPayload),
			);
			if (!verified) {
				return { valid: false, reason: 'Invalid preview authorization token signature.' };
			}

			const payloadJson = new TextDecoder().decode(fromBase64Url(encodedPayload));
			const payload = JSON.parse(payloadJson) as PreviewTokenPayload;

			if (expectedSessionId && payload.sid !== expectedSessionId) {
				return { valid: false, reason: 'Preview token does not match requested session.' };
			}

			if (this.revokedSessionIds.has(payload.sid)) {
				return { valid: false, reason: 'Preview session has been cancelled or revoked.' };
			}

			const nowSec = Math.floor(this.now().getTime() / 1000);
			if (payload.exp <= nowSec) {
				return { valid: false, reason: 'Preview authorization token has expired.' };
			}

			const record = this.records.get(payload.sid);
			if (record && (record.session.status === 'stopped' || record.session.status === 'expired')) {
				return { valid: false, reason: `Preview session is ${record.session.status}.` };
			}

			return { valid: true, payload };
		} catch {
			return { valid: false, reason: 'Failed to decode or verify preview token.' };
		}
	}

	getPreview(sessionId: string): ManagedPreviewRecord | undefined {
		return this.records.get(sessionId);
	}

	listPreviews(projectId?: string): ManagedPreviewRecord[] {
		const all = [...this.records.values()];
		return projectId ? all.filter((r) => r.session.projectId === projectId) : all;
	}

	async cancelPreview(sessionId: string, terminateSandbox = false): Promise<PreviewSession> {
		const record = this.records.get(sessionId);
		if (!record) {
			throw new PreviewPolicyError('PREVIEW_NOT_FOUND', `Preview '${sessionId}' not found.`);
		}

		this.revokedSessionIds.add(sessionId);

		if (terminateSandbox && record.session.sandboxSessionId && this.modalProvider) {
			await this.modalProvider.terminateWorkspace(
				record.session.sandboxSessionId,
				'preview_cancelled',
			);
		}

		const updated: PreviewSession = {
			...record.session,
			status: 'stopped',
			updatedAt: this.now().toISOString(),
		};
		record.session = updated;
		return updated;
	}

	async cleanupExpiredPreviews(terminateSandboxes = false): Promise<string[]> {
		const nowMs = this.now().getTime();
		const nowIso = new Date(nowMs).toISOString();
		const expiredIds: string[] = [];

		for (const [sessionId, record] of this.records.entries()) {
			if (record.session.status !== 'live' && record.session.status !== 'starting') {
				continue;
			}
			const expiresMs = record.session.expiresAt ? Date.parse(record.session.expiresAt) : NaN;
			if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
				this.revokedSessionIds.add(sessionId);
				if (terminateSandboxes && record.session.sandboxSessionId && this.modalProvider) {
					await this.modalProvider.terminateWorkspace(
						record.session.sandboxSessionId,
						'preview_expired',
					);
				}
				record.session = {
					...record.session,
					status: 'expired',
					updatedAt: nowIso,
				};
				expiredIds.push(sessionId);
			}
		}

		return expiredIds;
	}

	private buildSecurityHeaders(contentSecurityPolicy: string): Record<string, string> {
		return {
			'Content-Security-Policy': contentSecurityPolicy,
			'Referrer-Policy': 'no-referrer',
			'X-Content-Type-Options': 'nosniff',
			'Cross-Origin-Opener-Policy': 'same-origin',
			'Cross-Origin-Resource-Policy': 'cross-origin',
			'Cache-Control': 'no-store, max-age=0',
			'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
		};
	}
}
