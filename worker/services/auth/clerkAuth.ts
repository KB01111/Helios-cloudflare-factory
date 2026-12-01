/**
 * Clerk Authentication Service for Cloudflare Workers
 *
 * Verifies Clerk session JWTs using `@clerk/backend`'s WebCrypto-compatible
 * `verifyToken()` (zero Node-only runtime dependencies) and maps/provisions
 * a matching local D1 `users` record (`provider: 'clerk'`, `providerId: sub`)
 * so all downstream VibeSDK & Helios D1 foreign keys and `TenantIsolationGuard`
 * checks work seamlessly.
 */

import { createClerkClient, verifyToken } from '@clerk/backend';
import { createLogger } from '../../logger';
import { UserService } from '../../database/services/UserService';
import type { NewUser, User } from '../../database/schema';
import type { AuthUser, AuthUserSession } from '../../types/auth-types';
import { enforceAllowedEmail, mapUserResponse, parseCookies } from '../../utils/authUtils';
import { getAllowedOrigins, isOriginAllowed } from '../../config/security';

const logger = createLogger('ClerkAuth');

export interface ClerkTokenClaims {
	sub: string;
	sid?: string;
	email?: string;
	email_address?: string;
	email_verified?: boolean;
	name?: string;
	full_name?: string;
	first_name?: string;
	last_name?: string;
	username?: string;
	image_url?: string;
	picture?: string;
	azp?: string;
	exp?: number;
	iat?: number;
	[key: string]: unknown;
}

export interface ClerkVerifyOptions {
	secretKey: string;
	jwtKey?: string;
	authorizedParties?: string[];
}

export type ClerkTokenVerifier = (
	token: string,
	options: ClerkVerifyOptions,
) => Promise<ClerkTokenClaims | null>;

export interface ClerkUserProfile {
	id: string;
	email?: string;
	emailVerified?: boolean;
	displayName?: string;
	username?: string;
	avatarUrl?: string;
}

export type ClerkUserLookup = (
	clerkUserId: string,
	secretKey: string,
) => Promise<ClerkUserProfile | null>;

export interface ClerkUserProvisioningStore {
	findByProvider(provider: string, providerId: string): Promise<User | null>;
	findByEmail(email: string): Promise<User | null>;
	isUsernameAvailable(username: string, excludeUserId?: string): Promise<boolean>;
	createUser(userData: NewUser): Promise<User>;
	updateProfile(
		userId: string,
		data: { displayName?: string; avatarUrl?: string },
	): Promise<void>;
	touchActivity(userId: string): Promise<void>;
}

export interface ClerkAuthOptions {
	verifyTokenFn?: ClerkTokenVerifier;
	fetchUserFn?: ClerkUserLookup;
	userStore?: ClerkUserProvisioningStore;
}

export interface ClerkExtractedToken {
	token: string;
	source: 'bearer' | 'cookie';
}

let testAuthOverrides: ClerkAuthOptions | null = null;

/**
 * Configure deterministic test overrides (custom JWT verifier / in-memory user store)
 * so unit tests run completely offline without live Clerk network calls.
 * Always reset with `setClerkAuthTestOverrides(null)` in `afterEach`.
 */
export function setClerkAuthTestOverrides(overrides: ClerkAuthOptions | null): void {
	testAuthOverrides = overrides;
}

function readTrimmedEnvValue(env: Env, key: keyof Env): string | null {
	const raw = env[key];
	if (typeof raw !== 'string') {
		return null;
	}
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * Public Clerk Publishable Key (safe to expose to SPA clients).
 */
export function getClerkPublishableKey(env: Env): string | null {
	return readTrimmedEnvValue(env, 'CLERK_PUBLISHABLE_KEY');
}

/**
 * Private Clerk Secret Key (server-side only — NEVER expose to clients).
 */
export function getClerkSecretKey(env: Env): string | null {
	return readTrimmedEnvValue(env, 'CLERK_SECRET_KEY');
}

/**
 * Optional PEM public key for networkless JWT verification on Cloudflare Workers.
 */
export function getClerkJwtKey(env: Env): string | null {
	return readTrimmedEnvValue(env, 'CLERK_JWT_KEY');
}

/**
 * Returns true when backend Clerk JWT verification is configured (`CLERK_SECRET_KEY`).
 */
export function isClerkBackendConfigured(env: Env): boolean {
	return getClerkSecretKey(env) !== null;
}

/**
 * Returns true when full end-to-end Clerk auth is configured
 * (both `CLERK_SECRET_KEY` and `CLERK_PUBLISHABLE_KEY` are set).
 */
export function isClerkConfigured(env: Env): boolean {
	return getClerkSecretKey(env) !== null && getClerkPublishableKey(env) !== null;
}

/**
 * Decode the Clerk Frontend API hostname encoded inside a `pk_test_*` or `pk_live_*`
 * publishable key (used for strict CSP allowlisting).
 */
export function decodeClerkFrontendApiHost(publishableKey: string): string | null {
	const match = /^pk_(?:test|live)_([A-Za-z0-9+/=_-]+)$/.exec(publishableKey.trim());
	if (!match?.[1]) {
		return null;
	}
	try {
		const normalizedBase64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
		const padded = normalizedBase64.padEnd(
			normalizedBase64.length + ((4 - (normalizedBase64.length % 4)) % 4),
			'=',
		);
		const decoded = atob(padded).replace(/\$$/, '').trim();
		if (/^[a-zA-Z0-9.-]+$/.test(decoded) && decoded.includes('.')) {
			return decoded;
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Extract Clerk session JWT from `Authorization: Bearer <token>` or `__session` cookie.
 */
export function extractClerkToken(request: Request): ClerkExtractedToken | null {
	const authHeader = request.headers.get('Authorization')?.trim();
	if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
		const bearerToken = authHeader.slice('bearer '.length).trim();
		if (bearerToken.length > 0) {
			return { token: bearerToken, source: 'bearer' };
		}
	}

	const cookieHeader = request.headers.get('Cookie');
	if (cookieHeader) {
		const cookies = parseCookies(cookieHeader);
		const sessionCookie = cookies['__session']?.trim();
		if (sessionCookie && sessionCookie.length > 0) {
			return { token: sessionCookie, source: 'cookie' };
		}
	}

	return null;
}

/**
 * Extract Bearer token ONLY from `Authorization: Bearer <token>` header.
 */
export function extractBearerToken(request: Request): string | null {
	const authHeader = request.headers.get('Authorization')?.trim();
	if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) {
		return null;
	}
	const token = authHeader.slice('bearer '.length).trim();
	return token.length > 0 ? token : null;
}

/**
 * Build the list of authorized parties (`azp`) permitted for Clerk session tokens.
 */
export function getClerkAuthorizedParties(request: Request, env: Env): string[] | undefined {
	const parties = new Set<string>(getAllowedOrigins(env));

	const explicitParties = readTrimmedEnvValue(env, 'CLERK_AUTHORIZED_PARTIES');
	if (explicitParties) {
		for (const item of explicitParties.split(',')) {
			const trimmed = item.trim();
			if (trimmed) {
				parties.add(trimmed);
			}
		}
	}

	try {
		const requestOrigin = new URL(request.url).origin;
		if (
			isOriginAllowed(env, requestOrigin) ||
			requestOrigin.startsWith('http://localhost:') ||
			requestOrigin.startsWith('http://127.0.0.1:')
		) {
			parties.add(requestOrigin);
		}
	} catch {
		// Ignore malformed request URLs
	}

	const requestOriginHeader = request.headers.get('Origin')?.trim();
	if (requestOriginHeader && isOriginAllowed(env, requestOriginHeader)) {
		parties.add(requestOriginHeader);
	}

	return parties.size > 0 ? Array.from(parties) : undefined;
}

async function defaultVerifyClerkToken(
	token: string,
	options: ClerkVerifyOptions,
): Promise<ClerkTokenClaims | null> {
	const payload = await verifyToken(token, {
		secretKey: options.secretKey,
		jwtKey: options.jwtKey,
		authorizedParties: options.authorizedParties,
	});
	if (!payload || typeof payload.sub !== 'string' || payload.sub.trim().length === 0) {
		return null;
	}
	return payload as unknown as ClerkTokenClaims;
}

async function defaultFetchClerkUserProfile(
	clerkUserId: string,
	secretKey: string,
): Promise<ClerkUserProfile | null> {
	try {
		const client = createClerkClient({ secretKey });
		const clerkUser = await client.users.getUser(clerkUserId);
		const primaryEmail =
			clerkUser.emailAddresses.find((e) => e.id === clerkUser.primaryEmailAddressId) ??
			clerkUser.emailAddresses[0];

		const fullName =
			[clerkUser.firstName, clerkUser.lastName].filter(Boolean).join(' ').trim() ||
			clerkUser.username ||
			undefined;

		return {
			id: clerkUser.id,
			email: primaryEmail?.emailAddress,
			emailVerified: primaryEmail?.verification?.status === 'verified',
			displayName: fullName,
			username: clerkUser.username ?? undefined,
			avatarUrl: clerkUser.imageUrl || undefined,
		};
	} catch (error) {
		logger.debug('Clerk user profile lookup unavailable; falling back to JWT claims', {
			clerkUserId,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

function createD1ClerkUserStore(env: Env): ClerkUserProvisioningStore | null {
	if (!env.DB) {
		return null;
	}
	const userService = new UserService(env);
	return {
		findByProvider: (provider, providerId) =>
			userService.findUser({ provider: { name: provider, id: providerId } }),
		findByEmail: (email) => userService.findUser({ email }),
		isUsernameAvailable: (username, excludeUserId) =>
			userService.isUsernameAvailable(username, excludeUserId),
		createUser: (userData) => userService.createUser(userData),
		updateProfile: (userId, data) => userService.updateUserProfile(userId, data),
		touchActivity: (userId) => userService.updateUserActivity(userId),
	};
}

function readOptionalClaimString(
	claims: ClerkTokenClaims,
	keys: ReadonlyArray<keyof ClerkTokenClaims>,
): string | undefined {
	for (const key of keys) {
		const value = claims[key];
		if (typeof value === 'string') {
			const trimmed = value.trim();
			if (trimmed.length > 0) {
				return trimmed;
			}
		}
	}
	return undefined;
}

function buildFallbackEmail(clerkUserId: string): string {
	const safeId = clerkUserId.replace(/[^a-zA-Z0-9._-]/g, '_');
	return `${safeId}@clerk.users.local`;
}

function isLocalUserEligible(user: User): boolean {
	if (user.deletedAt || user.isSuspended || user.isActive === false) {
		return false;
	}
	if (user.lockedUntil && user.lockedUntil > new Date()) {
		return false;
	}
	return true;
}

async function provisionOrResolveClerkUser(
	claims: ClerkTokenClaims,
	env: Env,
	secretKey: string,
	options: ClerkAuthOptions,
): Promise<AuthUser | null> {
	const clerkUserId = claims.sub.trim();
	const userStore = options.userStore ?? createD1ClerkUserStore(env);

	// 1. Check if this Clerk user is already mapped in D1 (fast path: zero external API calls)
	if (userStore) {
		const existing = await userStore.findByProvider('clerk', clerkUserId);
		if (existing) {
			if (!isLocalUserEligible(existing)) {
				logger.warn('Blocked inactive or suspended Clerk-linked local user', {
					userId: existing.id,
					clerkUserId,
				});
				return null;
			}

			const claimName =
				readOptionalClaimString(claims, ['name', 'full_name']) ??
				([
					readOptionalClaimString(claims, ['first_name']),
					readOptionalClaimString(claims, ['last_name']),
				]
					.filter(Boolean)
					.join(' ')
					.trim() ||
					undefined);
			const claimAvatar = readOptionalClaimString(claims, ['image_url', 'picture']);

			const needsProfileSync =
				(claimName && claimName !== existing.displayName) ||
				(claimAvatar && claimAvatar !== existing.avatarUrl);

			if (needsProfileSync) {
				try {
					await userStore.updateProfile(existing.id, {
						displayName: claimName ?? existing.displayName,
						avatarUrl: claimAvatar ?? existing.avatarUrl ?? undefined,
					});
				} catch (error) {
					logger.debug('Non-fatal Clerk profile sync update skipped', {
						userId: existing.id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}

			try {
				await userStore.touchActivity(existing.id);
			} catch {
				// Non-fatal activity touch
			}

			return mapUserResponse({
				...existing,
				displayName: claimName ?? existing.displayName,
				avatarUrl: claimAvatar ?? existing.avatarUrl,
			});
		}
	}

	// 2. Gather identity metadata from JWT claims, enriching from Clerk Backend API only if needed
	let email = readOptionalClaimString(claims, ['email', 'email_address']);
	let emailVerified = typeof claims.email_verified === 'boolean' ? claims.email_verified : false;
	let displayName =
		readOptionalClaimString(claims, ['name', 'full_name']) ??
		([
			readOptionalClaimString(claims, ['first_name']),
			readOptionalClaimString(claims, ['last_name']),
		]
			.filter(Boolean)
			.join(' ')
			.trim() ||
			undefined);
	let username = readOptionalClaimString(claims, ['username']);
	let avatarUrl = readOptionalClaimString(claims, ['image_url', 'picture']);

	if (!email && options.fetchUserFn !== undefined) {
		const profile = await options.fetchUserFn(clerkUserId, secretKey);
		if (profile) {
			email = profile.email ?? email;
			emailVerified = profile.emailVerified ?? emailVerified;
			displayName = profile.displayName ?? displayName;
			username = profile.username ?? username;
			avatarUrl = profile.avatarUrl ?? avatarUrl;
		}
	} else if (!email && !options.verifyTokenFn) {
		// Only call live Clerk Backend API when using live verification (never in unit tests with mocked verifier)
		const profile = await defaultFetchClerkUserProfile(clerkUserId, secretKey);
		if (profile) {
			email = profile.email ?? email;
			emailVerified = profile.emailVerified ?? emailVerified;
			displayName = profile.displayName ?? displayName;
			username = profile.username ?? username;
			avatarUrl = profile.avatarUrl ?? avatarUrl;
		}
	}

	const resolvedEmail = (email ?? buildFallbackEmail(clerkUserId)).toLowerCase();
	const resolvedDisplayName =
		displayName ??
		username ??
		(email ? email.split('@')[0] : 'Clerk User');

	// Enforce deployment-level ALLOWED_EMAIL admission policy if configured
	try {
		enforceAllowedEmail(env, resolvedEmail, 'oauth');
	} catch (error) {
		logger.warn('Clerk user blocked by ALLOWED_EMAIL policy', {
			clerkUserId,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}

	if (!userStore) {
		return {
			id: clerkUserId,
			email: resolvedEmail,
			displayName: resolvedDisplayName,
			username,
			avatarUrl,
			provider: 'clerk',
			emailVerified,
			isAnonymous: false,
		};
	}

	// 3. Handle email collision safely without cross-provider takeover
	let emailToInsert = resolvedEmail;
	const existingByEmail = await userStore.findByEmail(resolvedEmail);
	if (existingByEmail) {
		if (emailVerified && isLocalUserEligible(existingByEmail)) {
			return mapUserResponse(existingByEmail);
		}
		emailToInsert = buildFallbackEmail(clerkUserId);
	}

	// Only set username if unique in local D1
	let safeUsername: string | undefined;
	if (username) {
		try {
			const available = await userStore.isUsernameAvailable(username);
			if (available) {
				safeUsername = username;
			}
		} catch {
			safeUsername = undefined;
		}
	}

	// 4. Provision local D1 user record
	try {
		const created = await userStore.createUser({
			id: '',
			email: emailToInsert,
			displayName: resolvedDisplayName,
			username: safeUsername ?? null,
			avatarUrl: avatarUrl ?? null,
			provider: 'clerk',
			providerId: clerkUserId,
			emailVerified,
			isActive: true,
			isSuspended: false,
			lastActiveAt: new Date(),
		});
		logger.info('Auto-provisioned local D1 user for Clerk identity', {
			userId: created.id,
			clerkUserId,
		});
		return mapUserResponse(created);
	} catch (error) {
		// Handle concurrent first-request provisioning race cleanly
		const racedUser = await userStore.findByProvider('clerk', clerkUserId);
		if (racedUser && isLocalUserEligible(racedUser)) {
			return mapUserResponse(racedUser);
		}
		logger.error('Failed to provision local D1 user for Clerk identity', {
			clerkUserId,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

/**
 * Verify a request carrying a Clerk Bearer token or `__session` cookie.
 * Returns `AuthUserSession` mapped to a local D1 `users` row, or `null` if
 * unconfigured, absent, invalid, expired, or disallowed.
 */
export async function verifyClerkRequest(
	request: Request,
	env: Env,
	options?: ClerkAuthOptions,
): Promise<AuthUserSession | null> {
	const secretKey = getClerkSecretKey(env);
	if (!secretKey) {
		return null;
	}

	const extracted = extractClerkToken(request);
	if (!extracted) {
		return null;
	}

	const mergedOptions: ClerkAuthOptions = {
		...testAuthOverrides,
		...options,
	};

	const verifier = mergedOptions.verifyTokenFn ?? defaultVerifyClerkToken;
	const jwtKey = getClerkJwtKey(env) ?? undefined;
	const authorizedParties = getClerkAuthorizedParties(request, env);

	let claims: ClerkTokenClaims | null = null;
	try {
		claims = await verifier(extracted.token, {
			secretKey,
			jwtKey,
			authorizedParties,
		});
	} catch (error) {
		logger.debug('Clerk token verification rejected', {
			source: extracted.source,
			error: error instanceof Error ? error.message : 'Verification failed',
		});
		return null;
	}

	if (!claims || typeof claims.sub !== 'string' || claims.sub.trim().length === 0) {
		return null;
	}

	const user = await provisionOrResolveClerkUser(claims, env, secretKey, mergedOptions);
	if (!user) {
		return null;
	}

	const sessionId =
		typeof claims.sid === 'string' && claims.sid.trim().length > 0
			? claims.sid.trim()
			: `clerk:${claims.sub.trim()}`;

	return { user, sessionId };
}

/**
 * Verify a Bearer-header-only Clerk token (explicitly ignores cookies).
 * Used by CSRF middleware to confirm Bearer authentication before bypassing
 * double-submit cookie CSRF enforcement.
 */
export async function verifyClerkBearerRequest(
	request: Request,
	env: Env,
	options?: ClerkAuthOptions,
): Promise<AuthUserSession | null> {
	const bearerToken = extractBearerToken(request);
	if (!bearerToken) {
		return null;
	}

	const bearerHeaders = new Headers();
	bearerHeaders.set('Authorization', `Bearer ${bearerToken}`);
	const origin = request.headers.get('Origin');
	if (origin) {
		bearerHeaders.set('Origin', origin);
	}

	const bearerOnlyRequest = new Request(request.url, {
		method: request.method,
		headers: bearerHeaders,
	});

	return verifyClerkRequest(bearerOnlyRequest, env, options);
}
