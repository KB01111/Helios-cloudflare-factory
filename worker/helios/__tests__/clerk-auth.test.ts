import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthController } from '../../api/controllers/auth/controller';
import type { RouteContext } from '../../api/types/route-context';
import { getSecureHeadersConfig } from '../../config/security';
import type { NewUser, User } from '../../database/schema';
import { authMiddleware } from '../../middleware/auth/auth';
import { createCsrfMiddleware } from '../../middleware/csrf';
import {
	decodeClerkFrontendApiHost,
	extractClerkToken,
	getClerkPublishableKey,
	isClerkBackendConfigured,
	isClerkConfigured,
	setClerkAuthTestOverrides,
	verifyClerkBearerRequest,
	verifyClerkRequest,
	type ClerkTokenClaims,
	type ClerkUserProvisioningStore,
} from '../../services/auth/clerkAuth';
import { CsrfService } from '../../services/csrf/CsrfService';
import type { AppEnv } from '../../types/appenv';

const EMPTY_EXEC_CTX = {
	waitUntil: () => undefined,
	passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

function makeRouteContext(
	request: Request,
	user: RouteContext['user'] = null,
	sessionId?: string,
): RouteContext {
	return {
		user,
		sessionId,
		config: {} as RouteContext['config'],
		pathParams: {},
		queryParams: new URL(request.url).searchParams,
	};
}

function createAuthTestApp(env: Env): Hono<AppEnv> {
	const app = new Hono<AppEnv>();
	app.use('*', createCsrfMiddleware(env));

	app.get('/api/auth/providers', (c) =>
		AuthController.getAuthProviders(
			c.req.raw,
			env,
			EMPTY_EXEC_CTX,
			makeRouteContext(c.req.raw),
		),
	);
	app.get('/api/auth/check', (c) =>
		AuthController.checkAuth(
			c.req.raw,
			env,
			EMPTY_EXEC_CTX,
			makeRouteContext(c.req.raw),
		),
	);
	app.get('/api/auth/profile', async (c) => {
		const session = await authMiddleware(c.req.raw, env);
		if (!session) {
			return c.json({ success: false, error: 'Authentication required' }, 401);
		}
		return AuthController.getProfile(
			c.req.raw,
			env,
			EMPTY_EXEC_CTX,
			makeRouteContext(c.req.raw, session.user, session.sessionId),
		);
	});
	app.post('/api/auth/logout', async (c) => {
		const session = await authMiddleware(c.req.raw, env);
		if (!session) {
			return c.json({ success: false, error: 'Authentication required' }, 401);
		}
		return AuthController.logout(
			c.req.raw,
			env,
			EMPTY_EXEC_CTX,
			makeRouteContext(c.req.raw, session.user, session.sessionId),
		);
	});

	return app;
}

const TEST_PUBLISHABLE_KEY = 'pk_test_aGVsaW9zLWZyb250ZW5kLmNsZXJrLmFjY291bnRzLmRldiQ='; // helios-frontend.clerk.accounts.dev$
const TEST_SECRET_KEY = 'sk_test_super_secret_clerk_key_must_never_leak_987654321';

class InMemoryClerkUserStore implements ClerkUserProvisioningStore {
	readonly users = new Map<string, User>();
	private nextSeq = 1;

	async findByProvider(provider: string, providerId: string): Promise<User | null> {
		for (const user of this.users.values()) {
			if (user.provider === provider && user.providerId === providerId) {
				return user;
			}
		}
		return null;
	}

	async findByEmail(email: string): Promise<User | null> {
		const lower = email.toLowerCase();
		for (const user of this.users.values()) {
			if (user.email.toLowerCase() === lower) {
				return user;
			}
		}
		return null;
	}

	async isUsernameAvailable(username: string, excludeUserId?: string): Promise<boolean> {
		for (const user of this.users.values()) {
			if (user.username === username && user.id !== excludeUserId) {
				return false;
			}
		}
		return true;
	}

	async createUser(userData: NewUser): Promise<User> {
		const id = `d1-user-${this.nextSeq++}`;
		const now = new Date();
		const created: User = {
			id,
			email: userData.email,
			username: userData.username ?? null,
			displayName: userData.displayName,
			avatarUrl: userData.avatarUrl ?? null,
			bio: userData.bio ?? null,
			provider: userData.provider,
			providerId: userData.providerId,
			emailVerified: userData.emailVerified ?? false,
			passwordHash: userData.passwordHash ?? null,
			failedLoginAttempts: 0,
			lockedUntil: null,
			passwordChangedAt: null,
			preferences: '{}',
			theme: 'system',
			timezone: 'UTC',
			aiGatewayEnabled: null,
			isActive: userData.isActive ?? true,
			isSuspended: userData.isSuspended ?? false,
			createdAt: now,
			updatedAt: now,
			lastActiveAt: userData.lastActiveAt ?? now,
			deletedAt: null,
		};
		this.users.set(id, created);
		return created;
	}

	async updateProfile(
		userId: string,
		data: { displayName?: string; avatarUrl?: string },
	): Promise<void> {
		const existing = this.users.get(userId);
		if (!existing) return;
		this.users.set(userId, {
			...existing,
			displayName: data.displayName ?? existing.displayName,
			avatarUrl: data.avatarUrl ?? existing.avatarUrl,
			updatedAt: new Date(),
		});
	}

	async touchActivity(userId: string): Promise<void> {
		const existing = this.users.get(userId);
		if (!existing) return;
		this.users.set(userId, {
			...existing,
			lastActiveAt: new Date(),
		});
	}
}

function createTestEnv(overrides: Record<string, unknown> = {}): Env {
	return {
		ENVIRONMENT: 'dev',
		FREE_ONLY: 'true',
		ALLOW_PAID_MODELS: 'false',
		ALLOW_PAID_FALLBACK: 'false',
		ALLOW_AUTOMATIC_UPGRADES: 'false',
		MAX_OUT_OF_POCKET_SPEND_USD: '0',
		JWT_SECRET: 'test-jwt-secret-for-unit-tests-0123456789abcdef',
		CLERK_PUBLISHABLE_KEY: TEST_PUBLISHABLE_KEY,
		CLERK_SECRET_KEY: TEST_SECRET_KEY,
		...overrides,
	} as unknown as Env;
}

function createTokenMapVerifier(
	tokens: Record<string, ClerkTokenClaims>,
): (token: string) => Promise<ClerkTokenClaims | null> {
	return async (token: string) => {
		const claims = tokens[token];
		if (!claims) {
			throw new Error(`Invalid or expired token (secret=${TEST_SECRET_KEY})`);
		}
		return claims;
	};
}

afterEach(() => {
	setClerkAuthTestOverrides(null);
});

describe('Clerk Authentication Service & Middleware', () => {
	it('correctly reports configuration status and decodes Clerk Frontend API host', () => {
		const configuredEnv = createTestEnv();
		expect(isClerkConfigured(configuredEnv)).toBe(true);
		expect(isClerkBackendConfigured(configuredEnv)).toBe(true);
		expect(getClerkPublishableKey(configuredEnv)).toBe(TEST_PUBLISHABLE_KEY);

		const unconfiguredEnv = createTestEnv({
			CLERK_PUBLISHABLE_KEY: '',
			CLERK_SECRET_KEY: '',
		});
		expect(isClerkConfigured(unconfiguredEnv)).toBe(false);
		expect(isClerkBackendConfigured(unconfiguredEnv)).toBe(false);
		expect(getClerkPublishableKey(unconfiguredEnv)).toBeNull();

		const partialEnv = createTestEnv({ CLERK_SECRET_KEY: '' });
		expect(isClerkConfigured(partialEnv)).toBe(false);
		expect(isClerkBackendConfigured(partialEnv)).toBe(false);

		expect(decodeClerkFrontendApiHost(TEST_PUBLISHABLE_KEY)).toBe(
			'helios-frontend.clerk.accounts.dev',
		);
		expect(decodeClerkFrontendApiHost('not-a-clerk-key')).toBeNull();
	});

	it('verifies a valid Clerk Bearer token and auto-provisions & reuses a D1 user record', async () => {
		const env = createTestEnv();
		const store = new InMemoryClerkUserStore();
		const verifier = createTokenMapVerifier({
			'valid-clerk-bearer-jwt': {
				sub: 'user_clerk_alice_123',
				sid: 'sess_clerk_alice_001',
				email: 'Alice@Helios.dev',
				email_verified: true,
				name: 'Alice Engineer',
				username: 'alice_eng',
				image_url: 'https://img.clerk.com/alice.png',
			},
		});

		const request = new Request('https://helios-free.workers.dev/api/helios/overview', {
			headers: {
				Authorization: 'Bearer valid-clerk-bearer-jwt',
			},
		});

		const firstResult = await verifyClerkRequest(request, env, {
			verifyTokenFn: verifier,
			userStore: store,
		});

		expect(firstResult).not.toBeNull();
		expect(firstResult?.sessionId).toBe('sess_clerk_alice_001');
		expect(firstResult?.user.id).toBe('d1-user-1');
		expect(firstResult?.user.email).toBe('alice@helios.dev');
		expect(firstResult?.user.displayName).toBe('Alice Engineer');
		expect(firstResult?.user.avatarUrl).toBe('https://img.clerk.com/alice.png');
		expect(firstResult?.user.provider).toBe('clerk');
		expect(store.users.size).toBe(1);

		const storedUser = await store.findByProvider('clerk', 'user_clerk_alice_123');
		expect(storedUser?.id).toBe('d1-user-1');

		// Second request reuses the exact same local D1 user ID (no duplicate provisioning)
		const secondResult = await verifyClerkRequest(request, env, {
			verifyTokenFn: verifier,
			userStore: store,
		});
		expect(secondResult?.user.id).toBe('d1-user-1');
		expect(store.users.size).toBe(1);
	});

	it('verifies a valid Clerk __session cookie and maps the local D1 user', async () => {
		const env = createTestEnv();
		const store = new InMemoryClerkUserStore();
		const verifier = createTokenMapVerifier({
			'valid-clerk-cookie-jwt': {
				sub: 'user_clerk_bob_456',
				sid: 'sess_clerk_bob_002',
				email: 'bob@helios.dev',
				email_verified: true,
				first_name: 'Bob',
				last_name: 'Builder',
			},
		});

		const request = new Request('https://helios-free.workers.dev/api/auth/profile', {
			headers: {
				Cookie: 'theme=dark; __session=valid-clerk-cookie-jwt; other=1',
			},
		});

		expect(extractClerkToken(request)).toEqual({
			token: 'valid-clerk-cookie-jwt',
			source: 'cookie',
		});

		const session = await verifyClerkRequest(request, env, {
			verifyTokenFn: verifier,
			userStore: store,
		});

		expect(session).not.toBeNull();
		expect(session?.sessionId).toBe('sess_clerk_bob_002');
		expect(session?.user.id).toBe('d1-user-1');
		expect(session?.user.email).toBe('bob@helios.dev');
		expect(session?.user.displayName).toBe('Bob Builder');
		expect(session?.user.provider).toBe('clerk');

		// verifyClerkBearerRequest must strictly ignore cookie-only requests
		const bearerOnly = await verifyClerkBearerRequest(request, env, {
			verifyTokenFn: verifier,
			userStore: store,
		});
		expect(bearerOnly).toBeNull();
	});

	it('provisions cleanly when JWT claims are minimal (no email or name claims)', async () => {
		const env = createTestEnv();
		const store = new InMemoryClerkUserStore();
		const verifier = createTokenMapVerifier({
			'minimal-clerk-jwt': {
				sub: 'user_minimal_789',
			},
		});

		const request = new Request('https://helios-free.workers.dev/api/auth/check', {
			headers: { Authorization: 'Bearer minimal-clerk-jwt' },
		});

		const session = await verifyClerkRequest(request, env, {
			verifyTokenFn: verifier,
			userStore: store,
		});

		expect(session).not.toBeNull();
		expect(session?.sessionId).toBe('clerk:user_minimal_789');
		expect(session?.user.email).toBe('user_minimal_789@clerk.users.local');
		expect(session?.user.displayName).toBe('Clerk User');
	});

	it('rejects invalid or expired Clerk tokens cleanly without throwing or leaking secrets', async () => {
		const env = createTestEnv();
		const store = new InMemoryClerkUserStore();
		const verifier = createTokenMapVerifier({});

		const request = new Request('https://helios-free.workers.dev/api/auth/profile', {
			headers: { Authorization: 'Bearer expired-or-forged-token' },
		});

		setClerkAuthTestOverrides({ verifyTokenFn: verifier, userStore: store });
		const session = await authMiddleware(request, env);
		expect(session).toBeNull();
		expect(store.users.size).toBe(0);
	});

	it('enforces ALLOWED_EMAIL policy and blocks suspended local users', async () => {
		const env = createTestEnv({ ALLOWED_EMAIL: 'owner@helios.dev' });
		const store = new InMemoryClerkUserStore();
		const verifier = createTokenMapVerifier({
			'outsider-jwt': {
				sub: 'user_outsider_1',
				email: 'intruder@example.com',
				email_verified: true,
			},
			'owner-jwt': {
				sub: 'user_owner_1',
				email: 'owner@helios.dev',
				email_verified: true,
				name: 'Helios Owner',
			},
		});

		const outsiderRes = await verifyClerkRequest(
			new Request('https://helios-free.workers.dev/api/auth/profile', {
				headers: { Authorization: 'Bearer outsider-jwt' },
			}),
			env,
			{ verifyTokenFn: verifier, userStore: store },
		);
		expect(outsiderRes).toBeNull();

		const ownerRes = await verifyClerkRequest(
			new Request('https://helios-free.workers.dev/api/auth/profile', {
				headers: { Authorization: 'Bearer owner-jwt' },
			}),
			env,
			{ verifyTokenFn: verifier, userStore: store },
		);
		expect(ownerRes?.user.email).toBe('owner@helios.dev');

		// Suspend the local user and ensure subsequent Clerk tokens are blocked
		const stored = store.users.get(ownerRes!.user.id)!;
		store.users.set(stored.id, { ...stored, isSuspended: true });

		const suspendedRes = await verifyClerkRequest(
			new Request('https://helios-free.workers.dev/api/auth/profile', {
				headers: { Authorization: 'Bearer owner-jwt' },
			}),
			env,
			{ verifyTokenFn: verifier, userStore: store },
		);
		expect(suspendedRes).toBeNull();
	});

	it('falls back gracefully when Clerk is unconfigured', async () => {
		const env = createTestEnv({
			CLERK_PUBLISHABLE_KEY: '',
			CLERK_SECRET_KEY: '',
		});
		const request = new Request('https://helios-free.workers.dev/api/auth/profile', {
			headers: { Authorization: 'Bearer some-token' },
		});

		expect(await verifyClerkRequest(request, env)).toBeNull();
		expect(await authMiddleware(request, env)).toBeNull();
	});

	it('configures CSP headers to allow Clerk domains only when Clerk is configured', () => {
		const withClerk = getSecureHeadersConfig(createTestEnv());
		expect(withClerk.contentSecurityPolicy?.scriptSrc).toContain(
			'https://helios-frontend.clerk.accounts.dev',
		);
		expect(withClerk.contentSecurityPolicy?.imgSrc).toContain('https://img.clerk.com');
		expect(withClerk.contentSecurityPolicy?.frameSrc).toContain(
			'https://challenges.cloudflare.com',
		);
		expect(withClerk.crossOriginEmbedderPolicy).toBe(false);

		const withoutClerk = getSecureHeadersConfig(
			createTestEnv({ CLERK_PUBLISHABLE_KEY: '', CLERK_SECRET_KEY: '' }),
		);
		expect(withoutClerk.contentSecurityPolicy?.frameSrc).toEqual(["'none'"]);
		expect(withoutClerk.crossOriginEmbedderPolicy).toBe('require-corp');
	});
});

describe('Hono App Integration: /api/auth/providers, /api/auth/check, & CSRF with Clerk Bearer vs Cookie', () => {
	it('GET /api/auth/providers exposes public publishableKey and NEVER leaks CLERK_SECRET_KEY', async () => {
		const env = createTestEnv();
		const app = createAuthTestApp(env);

		const res = await app.fetch(
			new Request('http://localhost:5173/api/auth/providers', { method: 'GET' }),
			env,
		);
		expect(res.status).toBe(200);

		const rawBody = await res.text();
		expect(rawBody).not.toContain(TEST_SECRET_KEY);
		expect(rawBody).not.toContain('CLERK_SECRET_KEY');

		const parsed = JSON.parse(rawBody) as {
			success: boolean;
			data: {
				clerk: { enabled: boolean; publishableKey: string | null };
				requiresEmailAuth: boolean;
			};
		};
		expect(parsed.success).toBe(true);
		expect(parsed.data.clerk).toEqual({
			enabled: true,
			publishableKey: TEST_PUBLISHABLE_KEY,
		});
		expect(parsed.data.requiresEmailAuth).toBe(false);
	});

	it('GET /api/auth/providers reports clerk disabled cleanly when Clerk env vars are absent', async () => {
		const env = createTestEnv({
			CLERK_PUBLISHABLE_KEY: '',
			CLERK_SECRET_KEY: '',
		});
		const app = createAuthTestApp(env);

		const res = await app.fetch(
			new Request('http://localhost:5173/api/auth/providers', { method: 'GET' }),
			env,
		);
		expect(res.status).toBe(200);

		const parsed = (await res.json()) as {
			success: boolean;
			data: { clerk: { enabled: boolean; publishableKey: string | null } };
		};
		expect(parsed.data.clerk).toEqual({
			enabled: false,
			publishableKey: null,
		});
	});

	it('GET /api/auth/check authenticates valid Clerk Bearer token and rejects invalid token without leaking secrets', async () => {
		const env = createTestEnv();
		const store = new InMemoryClerkUserStore();
		setClerkAuthTestOverrides({
			verifyTokenFn: createTokenMapVerifier({
				'good-token': {
					sub: 'user_check_001',
					sid: 'sess_check_001',
					email: 'check@helios.dev',
					email_verified: true,
					name: 'Check User',
				},
			}),
			userStore: store,
		});

		const app = createAuthTestApp(env);

		const validRes = await app.fetch(
			new Request('http://localhost:5173/api/auth/check', {
				headers: { Authorization: 'Bearer good-token' },
			}),
			env,
		);
		expect(validRes.status).toBe(200);
		const validJson = (await validRes.json()) as {
			success: boolean;
			data: {
				authenticated: boolean;
				user: { id: string; email: string; displayName?: string } | null;
				sessionId?: string;
			};
		};
		expect(validJson.data.authenticated).toBe(true);
		expect(validJson.data.user?.email).toBe('check@helios.dev');
		expect(validJson.data.sessionId).toBe('sess_check_001');

		const invalidRes = await app.fetch(
			new Request('http://localhost:5173/api/auth/profile', {
				headers: { Authorization: 'Bearer bad-token' },
			}),
			env,
		);
		expect(invalidRes.status).toBe(401);
		const invalidText = await invalidRes.text();
		expect(invalidText).not.toContain(TEST_SECRET_KEY);
	});

	it('verified Bearer mutation bypasses double-submit CSRF while unauthenticated & cookie-only mutations enforce CSRF', async () => {
		const env = createTestEnv();
		const store = new InMemoryClerkUserStore();
		setClerkAuthTestOverrides({
			verifyTokenFn: createTokenMapVerifier({
				'bearer-mutation-jwt': {
					sub: 'user_csrf_001',
					sid: 'sess_csrf_001',
					email: 'csrf@helios.dev',
					email_verified: true,
					name: 'CSRF Tester',
				},
			}),
			userStore: store,
		});

		const app = createAuthTestApp(env);

		// 1. Unauthenticated POST without CSRF token -> 403 CSRF_VIOLATION
		const unauthPost = await app.fetch(
			new Request('http://localhost:5173/api/auth/logout', { method: 'POST' }),
			env,
		);
		expect(unauthPost.status).toBe(403);
		const unauthBody = (await unauthPost.json()) as { error?: { type?: string } };
		expect(unauthBody.error?.type).toBe('CSRF_VIOLATION');

		// 2. Cookie-authenticated (__session) POST without CSRF token -> 403 CSRF_VIOLATION
		const cookieNoCsrfPost = await app.fetch(
			new Request('http://localhost:5173/api/auth/logout', {
				method: 'POST',
				headers: {
					Cookie: '__session=bearer-mutation-jwt',
				},
			}),
			env,
		);
		expect(cookieNoCsrfPost.status).toBe(403);
		const cookieBody = (await cookieNoCsrfPost.json()) as { error?: { type?: string } };
		expect(cookieBody.error?.type).toBe('CSRF_VIOLATION');

		// 3. Invalid Bearer token without CSRF token -> 403 CSRF_VIOLATION (does NOT bypass CSRF!)
		const forgedBearerPost = await app.fetch(
			new Request('http://localhost:5173/api/auth/logout', {
				method: 'POST',
				headers: {
					Authorization: 'Bearer forged-invalid-jwt',
				},
			}),
			env,
		);
		expect(forgedBearerPost.status).toBe(403);

		// 4. Verified Clerk Bearer token POST with NO CSRF cookie/header -> bypasses CSRF cleanly (200)
		const verifiedBearerPost = await app.fetch(
			new Request('http://localhost:5173/api/auth/logout', {
				method: 'POST',
				headers: {
					Authorization: 'Bearer bearer-mutation-jwt',
				},
			}),
			env,
		);
		expect(verifiedBearerPost.status).toBe(200);

		// 5. Cookie-authenticated (__session) POST WITH valid double-submit CSRF token -> passes CSRF (200)
		const csrfToken = CsrfService.generateToken();
		const csrfCookiePayload = encodeURIComponent(
			JSON.stringify({ token: csrfToken, timestamp: Date.now() }),
		);
		const cookieWithCsrfPost = await app.fetch(
			new Request('http://localhost:5173/api/auth/logout', {
				method: 'POST',
				headers: {
					Cookie: `__session=bearer-mutation-jwt; csrf-token=${csrfCookiePayload}`,
					'X-CSRF-Token': csrfToken,
				},
			}),
			env,
		);
		expect(cookieWithCsrfPost.status).toBe(200);
	});
});
