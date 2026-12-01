/**
 * Authentication Middleware
 * Handles JWT validation and session management
 */

import { AuthUserSession } from '../../types/auth-types';
import { createLogger } from '../../logger';
import { AuthService } from '../../database/services/AuthService';
import { extractToken } from '../../utils/authUtils';
import {
    extractClerkToken,
    isClerkBackendConfigured,
    verifyClerkRequest,
} from '../../services/auth/clerkAuth';

const logger = createLogger('AuthMiddleware');
/**
 * Validate JWT token and return user
 */
export async function validateToken(
    token: string,
    env: Env
): Promise<AuthUserSession | null> {
    try {
        if (!env.DB) {
            return null;
        }
        // Use AuthService for token validation and user retrieval
        const authService = new AuthService(env);
        return authService.validateTokenAndGetUser(token, env);
    } catch (error) {
        logger.error('Token validation error', error);
        return null;
    }
}

/**
 * Authentication middleware
 */
export async function authMiddleware(
    request: Request,
    env: Env
): Promise<AuthUserSession | null> {
    try {
        // 1. Prefer Clerk JWT verification when CLERK_SECRET_KEY is configured and
        //    a Clerk Bearer token or __session cookie is present.
        if (isClerkBackendConfigured(env) && extractClerkToken(request)) {
            const clerkSession = await verifyClerkRequest(request, env);
            if (clerkSession) {
                logger.debug('User authenticated via Clerk', { userId: clerkSession.user.id });
                return clerkSession;
            }
        }

        // 2. Fallback to VibeSDK session / API-key JWT authentication
        const token = extractToken(request);
        
        if (token) {
            const userResponse = await validateToken(token, env);
            if (userResponse) {
                logger.debug('User authenticated', { userId: userResponse.user.id });
                return userResponse;
            }
        }
        
        logger.debug('No authentication found');
        return null;
    } catch (error) {
        logger.error('Auth middleware error', error);
        return null;
    }
}