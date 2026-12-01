/**
 * Hono Double-Submit Cookie CSRF Middleware with Verified Bearer Bypass
 *
 * Requests authenticated with a verified `Authorization: Bearer <token>` header
 * (e.g., Clerk JWT or VibeSDK Bearer JWT) are immune to ambient cookie-based CSRF
 * and safely bypass double-submit cookie CSRF validation.
 * Cookie-based requests (`__session`, `accessToken`, etc.) and unauthenticated
 * mutations retain full double-submit cookie CSRF enforcement.
 */

import type { MiddlewareHandler } from 'hono';
import { SecurityError, SecurityErrorType } from 'shared/types/errors';
import { validateToken } from './auth/auth';
import {
	extractBearerToken,
	verifyClerkBearerRequest,
} from '../services/auth/clerkAuth';
import { CsrfService } from '../services/csrf/CsrfService';
import type { AppEnv } from '../types/appenv';

export function createCsrfMiddleware(env: Env): MiddlewareHandler<AppEnv> {
	return async (c, next) => {
		const method = c.req.method.toUpperCase();

		// Skip for WebSocket upgrades
		const upgradeHeader = c.req.header('upgrade');
		if (upgradeHeader?.toLowerCase() === 'websocket') {
			return next();
		}

		const pathname = new URL(c.req.url).pathname;

		// Skip cookie-based CSRF for HMAC-verified webhooks (e.g., /webhooks/github)
		if (pathname.startsWith('/webhooks/')) {
			return next();
		}

		try {
			// Handle safe methods - establish CSRF token cookie on successful /api/* responses
			if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
				await next();

				if (pathname.startsWith('/api/') && c.res.status < 400) {
					await CsrfService.enforce(c.req.raw, c.res);
				}

				return;
			}

			// Verified Bearer authentication is immune to cookie-based CSRF
			const bearerToken = extractBearerToken(c.req.raw);
			if (bearerToken) {
				if (pathname === '/api/auth/exchange-api-key') {
					await next();
					return;
				}
				const verifiedBearer =
					(await verifyClerkBearerRequest(c.req.raw, env)) ??
					(await validateToken(bearerToken, env));
				if (verifiedBearer) {
					await next();
					return;
				}
			}

			if (c.req.raw.headers.get('X-API-Key')) {
				await next();
				return;
			}

			// Enforce double-submit cookie CSRF for cookie-based and unauthenticated mutations
			if (!CsrfService.validateDoubleSubmitToken(c.req.raw)) {
				throw new SecurityError(
					SecurityErrorType.CSRF_VIOLATION,
					'CSRF token validation failed',
					403,
				);
			}
			await next();
		} catch (error) {
			if (
				error instanceof SecurityError &&
				error.type === SecurityErrorType.CSRF_VIOLATION
			) {
				return new Response(
					JSON.stringify({
						error: {
							message: 'CSRF validation failed',
							type: SecurityErrorType.CSRF_VIOLATION,
						},
					}),
					{
						status: 403,
						headers: { 'Content-Type': 'application/json' },
					},
				);
			}
			throw error;
		}
	};
}
