/**
 * Centralized Security Configuration
 * Provides comprehensive security settings for Hono middleware
 */

import { DEFAULT_RATE_LIMIT_SETTINGS, RateLimitSettings } from "../services/rate-limit/config";
import { Context } from "hono";
import { isDev } from "../utils/envs";
import { getPreviewDomain, isSeparatePreviewDomain } from "../utils/urls";

// Type definitions for security configurations
export interface CORSConfig {
    origin: string | string[] | ((origin: string, c: Context) => string | undefined | null);
    allowMethods?: string[];
    allowHeaders?: string[];
    maxAge?: number;
    credentials?: boolean;
    exposeHeaders?: string[];
}

export interface CSRFConfig {
    origin: string | string[] | ((origin: string, c: Context) => boolean);
    tokenTTL: number; // Token Time-To-Live in milliseconds
    rotateOnAuth: boolean; // Rotate token on authentication state changes
    cookieName: string;
    headerName: string;
}

// These settings can be altered dynamically via e.g, admin panel
export interface ConfigurableSecuritySettings {
    rateLimit: RateLimitSettings;
}

export function getConfigurableSecurityDefaults(): ConfigurableSecuritySettings {
    return {
        rateLimit: DEFAULT_RATE_LIMIT_SETTINGS,
    };
}

/**
 * Get allowed origins based on environment
 */
export function getAllowedOrigins(env: Env): string[] {
    const origins: string[] = [];
    
    // Production domains
    if (env.CUSTOM_DOMAIN) {
        origins.push(`https://${env.CUSTOM_DOMAIN}`);
    }

    if (isSeparatePreviewDomain(env)) {
        origins.push(`https://${getPreviewDomain(env)}`);
    }
    
    // Development origins (only in development)
    if (isDev(env)) {
        origins.push('http://localhost:3000');
        origins.push('http://localhost:5173');
        origins.push('http://localhost:8787');
        origins.push('http://127.0.0.1:3000');
        origins.push('http://127.0.0.1:5173');
        origins.push('http://127.0.0.1:8787');
    }
    
    return origins;
}

function isWorkersDevOrigin(origin: string): boolean {
    try {
        const parsed = new URL(origin);
        if (parsed.protocol !== 'https:') return false;
        const hostname = parsed.hostname.toLowerCase();
        return hostname.endsWith('.workers.dev') && hostname.split('.').length >= 3;
    } catch {
        return false;
    }
}

export function isOriginAllowed(env: Env, origin: string): boolean {
    if (!origin) return false;
    const allowedOrigins = getAllowedOrigins(env);

    // Check against explicitly configured origins
    if (allowedOrigins.includes(origin)) {
        return true;
    }

    // In FREE_ONLY / default workers.dev deployments where CUSTOM_DOMAIN is unset,
    // allow HTTPS *.workers.dev origins cleanly.
    const hasCustomDomain = Boolean(env.CUSTOM_DOMAIN && env.CUSTOM_DOMAIN.trim() !== '');
    if (!hasCustomDomain && isWorkersDevOrigin(origin)) {
        return true;
    }

    return false;
}

/**
 * CORS Configuration
 * Strict origin validation with environment-aware settings
 */
export function getCORSConfig(env: Env): CORSConfig {
    return {
        origin: (origin: string) => (isOriginAllowed(env, origin) ? origin : undefined),
        allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
        allowHeaders: [
            'Content-Type',
            'Authorization',
            'X-Request-ID',
            'X-Session-Token',
            'X-CSRF-Token'
        ],
        exposeHeaders: [
            'X-Request-ID',
            'X-RateLimit-Limit',
            'X-RateLimit-Remaining',
            'X-RateLimit-Reset'
        ],
        maxAge: 86400, // 24 hours
        credentials: true
    };
}

/**
 * CSRF Protection Configuration
 * Double-submit cookie pattern with origin validation
 */
export function getCSRFConfig(env: Env): CSRFConfig {
    return {
        origin: (origin: string) => isOriginAllowed(env, origin),
        tokenTTL: 2 * 60 * 60 * 1000, // 2 hours
        rotateOnAuth: true,
        cookieName: 'csrf-token',
        headerName: 'X-CSRF-Token'
    };
}

// Type for CSP directives
interface ContentSecurityPolicyConfig {
    defaultSrc?: string[];
    scriptSrc?: string[];
    styleSrc?: string[];
    fontSrc?: string[];
    imgSrc?: string[];
    connectSrc?: string[];
    frameSrc?: string[];
    objectSrc?: string[];
    mediaSrc?: string[];
    workerSrc?: string[];
    formAction?: string[];
    frameAncestors?: string[];
    baseUri?: string[];
    manifestSrc?: string[];
    upgradeInsecureRequests?: string[];
}

// Type for secure headers configuration
interface SecureHeadersConfig {
    contentSecurityPolicy?: ContentSecurityPolicyConfig;
    strictTransportSecurity?: string;
    xFrameOptions?: string | false;
    xContentTypeOptions?: string;
    xXssProtection?: string | false;
    referrerPolicy?: string;
    crossOriginEmbedderPolicy?: string | false;
    crossOriginResourcePolicy?: string | false;
    crossOriginOpenerPolicy?: string | false;
    originAgentCluster?: string;
    xDnsPrefetchControl?: string;
    xDownloadOptions?: string;
    xPermittedCrossDomainPolicies?: string;
    permissionsPolicy?: Record<string, string[]>;
}

/**
 * Secure Headers Configuration
 * Comprehensive security headers with CSP
 */
export function getSecureHeadersConfig(env: Env): SecureHeadersConfig {
    const isDevelopment = isDev(env);
    const previewDomain = getPreviewDomain(env);
    const clerkPublishableKey =
        typeof env.CLERK_PUBLISHABLE_KEY === 'string' && env.CLERK_PUBLISHABLE_KEY.trim().length > 0
            ? env.CLERK_PUBLISHABLE_KEY.trim()
            : null;
    const clerkEnabled = Boolean(clerkPublishableKey);
    const clerkOrigins: string[] = [];
    if (clerkPublishableKey) {
        clerkOrigins.push(
            'https://*.clerk.accounts.dev',
            'https://*.clerk.com',
            'https://*.protect.clerk.com',
        );
        const match = /^pk_(?:test|live)_([A-Za-z0-9+/=_-]+)$/.exec(clerkPublishableKey);
        if (match?.[1]) {
            try {
                const b64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
                const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '=');
                const host = atob(padded).replace(/\$$/, '').trim();
                if (/^[a-zA-Z0-9.-]+$/.test(host) && host.includes('.')) {
                    clerkOrigins.push(`https://${host}`);
                }
            } catch {
                // Ignore malformed key format
            }
        }
    }

    const connectSources = [
        "'self'",
        // WebSocket connections
        "ws://localhost:*",
        "wss://localhost:*",
        `wss://${env.CUSTOM_DOMAIN || '*'}`,
        // API endpoints
        "https://api.github.com",
        "https://api.cloudflare.com",
        ...(clerkEnabled
            ? [...clerkOrigins, "https://*.protect.clerk.com:*", "https://clerk-telemetry.com"]
            : []),
    ];

    if (isSeparatePreviewDomain(env)) {
        connectSources.push(`wss://${previewDomain}`);
    }
    
    return {
        // Content Security Policy - strict by default
        contentSecurityPolicy: {
            defaultSrc: ["'self'"],
            scriptSrc: [
                "'self'",
                ...(clerkEnabled
                    ? [...clerkOrigins, "https://challenges.cloudflare.com"]
                    : ["'strict-dynamic'"]),
                // Development only - for hot reload
                ...(isDevelopment ? ["'unsafe-eval'"] : [])
            ],
            styleSrc: [
                "'self'",
                "'unsafe-inline'", // Required for Tailwind CSS and Clerk runtime styles
                "https://fonts.googleapis.com"
            ],
            fontSrc: [
                "'self'",
                "https://fonts.gstatic.com",
                "data:"
            ],
            imgSrc: [
                "'self'",
                "data:",
                "blob:",
                "https://avatars.githubusercontent.com", // GitHub avatars
                "https://lh3.googleusercontent.com", // Google avatars
                "https://*.cloudflare.com", // Cloudflare assets
                ...(clerkEnabled ? ["https://img.clerk.com", "https://images.clerk.dev"] : []),
            ],
            connectSrc: [
                ...connectSources
            ],
            frameSrc: clerkEnabled
                ? ["'self'", ...clerkOrigins, "https://challenges.cloudflare.com"]
                : ["'none'"],
            objectSrc: ["'none'"],
            mediaSrc: ["'self'"],
            workerSrc: ["'self'", "blob:"],
            formAction: ["'self'"],
            frameAncestors: ["'none'"],
            baseUri: ["'self'"],
            manifestSrc: ["'self'"],
            upgradeInsecureRequests: !isDevelopment ? [] : undefined
        },
        
        // Strict Transport Security (HSTS)
        strictTransportSecurity: isDevelopment 
            ? undefined // Don't set in development
            : 'max-age=31536000; includeSubDomains; preload',
        
        // X-Frame-Options - Prevent clickjacking
        xFrameOptions: 'DENY',
        
        // X-Content-Type-Options - Prevent MIME sniffing
        xContentTypeOptions: 'nosniff',
        
        // X-XSS-Protection - Legacy XSS protection
        xXssProtection: '1; mode=block',
        
        // Referrer Policy - Privacy-focused
        referrerPolicy: 'strict-origin-when-cross-origin',
        
        // Cross-Origin policies (allow Clerk scripts/avatars & OAuth popups when Clerk is enabled)
        crossOriginEmbedderPolicy: clerkEnabled ? false : 'require-corp',
        crossOriginResourcePolicy: clerkEnabled ? 'cross-origin' : 'same-origin',
        crossOriginOpenerPolicy: clerkEnabled ? 'same-origin-allow-popups' : 'same-origin',
        
        // Origin Agent Cluster
        originAgentCluster: '?1',
        
        // X-DNS-Prefetch-Control
        xDnsPrefetchControl: 'off',
        
        // X-Download-Options - IE specific
        xDownloadOptions: 'noopen',
        
        // X-Permitted-Cross-Domain-Policies
        xPermittedCrossDomainPolicies: 'none',
        
        // Permissions Policy - Feature restrictions
        permissionsPolicy: {
            camera: [],
            microphone: [],
            geolocation: [],
            usb: [],
            payment: [],
            magnetometer: [],
            gyroscope: [],
            accelerometer: [],
            autoplay: ['self'],
            fullscreen: ['self'],
            clipboard: ['self']
        }
    };
}