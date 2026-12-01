/**
 * Clerk Auth Bridge
 *
 * Dynamically initializes `@clerk/react`'s `<ClerkProvider>` from either:
 *   1. Build-time `import.meta.env.VITE_CLERK_PUBLISHABLE_KEY`, OR
 *   2. Runtime `GET /api/auth/providers` (`clerk.publishableKey`)
 *
 * When a publishable key is configured:
 *   - Wraps the application in `<ClerkProvider>`
 *   - Registers `setClerkTokenGetter(() => getToken())` so both `apiClient` and
 *     `heliosApi` automatically attach `Authorization: Bearer <token>` on API calls
 *   - Exposes live Clerk auth/user state via `useClerkBridge()` for `AuthContext`
 *     and all VibeSDK / Helios UI views
 *
 * When Clerk is not configured, gracefully falls back without mounting Clerk
 * so local development without Clerk keys never crashes.
 */

import React, {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
} from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import {
	ClerkProvider,
	SignInButton,
	SignUpButton,
	UserButton,
	useAuth as useClerkAuth,
	useClerk,
	useUser as useClerkUser,
} from '@clerk/react';
import { SignInIcon, UserPlusIcon } from '@phosphor-icons/react';
import { cn } from '@cloudflare/kumo';
import { apiClient } from '@/lib/api-client';
import { setClerkTokenGetter } from '@/lib/clerk-token';
import { queryKeys } from '@/lib/query-keys';
import type { AuthProvidersResponseData, AuthUser } from '@/api-types';

export interface ClerkBridgeState {
	/** True when Clerk is active (publishableKey resolved and ClerkProvider mounted). */
	enabled: boolean;
	/** True while probing `/api/auth/providers` for runtime Clerk config when build-time key is unset. */
	isBootstrapping: boolean;
	publishableKey: string | null;
	isLoaded: boolean;
	isSignedIn: boolean;
	userId: string | null;
	sessionId: string | null;
	user: AuthUser | null;
	signOut: () => Promise<void>;
	openSignIn: () => void;
	openSignUp: () => void;
}

const DISABLED_CLERK_BRIDGE: ClerkBridgeState = {
	enabled: false,
	isBootstrapping: false,
	publishableKey: null,
	isLoaded: true,
	isSignedIn: false,
	userId: null,
	sessionId: null,
	user: null,
	signOut: async () => undefined,
	openSignIn: () => undefined,
	openSignUp: () => undefined,
};

const ClerkBridgeContext = createContext<ClerkBridgeState>(DISABLED_CLERK_BRIDGE);

export function useClerkBridge(): ClerkBridgeState {
	return useContext(ClerkBridgeContext);
}

function getBuildTimePublishableKey(): string | null {
	const raw = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;
	if (typeof raw !== 'string') {
		return null;
	}
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

async function fetchProvidersForClerkBootstrap(): Promise<AuthProvidersResponseData> {
	const response = await apiClient.getAuthProviders();
	if (!response.success || !response.data) {
		throw new Error(response.error?.message || 'Failed to load auth providers');
	}
	return response.data;
}

function ClerkStateSynchronizer({
	publishableKey,
	children,
}: {
	publishableKey: string;
	children: React.ReactNode;
}) {
	const clerkAuth = useClerkAuth();
	const clerkUserState = useClerkUser();
	const clerk = useClerk();

	const { getToken, isLoaded: authLoaded, isSignedIn: rawSignedIn, userId, sessionId } = clerkAuth;
	const { isLoaded: userLoaded, user: clerkUser } = clerkUserState;

	// Register the live token getter immediately so initial queries can attach Bearer tokens.
	const tokenGetter = useCallback(async (): Promise<string | null> => {
		if (!authLoaded || !rawSignedIn) {
			return null;
		}
		try {
			return await getToken();
		} catch {
			return null;
		}
	}, [authLoaded, rawSignedIn, getToken]);

	setClerkTokenGetter(tokenGetter);

	useEffect(() => {
		setClerkTokenGetter(tokenGetter);
		return () => {
			setClerkTokenGetter(null);
		};
	}, [tokenGetter]);

	const mappedUser = useMemo<AuthUser | null>(() => {
		if (!rawSignedIn || !clerkUser) {
			return null;
		}
		const primaryEmail =
			clerkUser.primaryEmailAddress?.emailAddress ??
			clerkUser.emailAddresses[0]?.emailAddress ??
			`${clerkUser.id}@clerk.users.local`;
		const displayName =
			clerkUser.fullName?.trim() ||
			[clerkUser.firstName, clerkUser.lastName].filter(Boolean).join(' ').trim() ||
			clerkUser.username ||
			primaryEmail.split('@')[0] ||
			'Clerk User';

		return {
			id: clerkUser.id,
			email: primaryEmail,
			displayName,
			username: clerkUser.username ?? undefined,
			avatarUrl: clerkUser.imageUrl || undefined,
			provider: 'clerk',
			emailVerified:
				clerkUser.primaryEmailAddress?.verification.status === 'verified',
			createdAt: clerkUser.createdAt ?? undefined,
			isAnonymous: false,
		};
	}, [rawSignedIn, clerkUser]);

	const signOut = useCallback(async () => {
		setClerkTokenGetter(null);
		await clerk.signOut();
	}, [clerk]);

	const openSignIn = useCallback(() => {
		clerk.openSignIn();
	}, [clerk]);

	const openSignUp = useCallback(() => {
		clerk.openSignUp();
	}, [clerk]);

	const isLoaded = Boolean(authLoaded && userLoaded);
	const isSignedIn = Boolean(authLoaded && rawSignedIn);

	const value = useMemo<ClerkBridgeState>(
		() => ({
			enabled: true,
			isBootstrapping: false,
			publishableKey,
			isLoaded,
			isSignedIn,
			userId: userId ?? null,
			sessionId: sessionId ?? null,
			user: mappedUser,
			signOut,
			openSignIn,
			openSignUp,
		}),
		[
			publishableKey,
			isLoaded,
			isSignedIn,
			userId,
			sessionId,
			mappedUser,
			signOut,
			openSignIn,
			openSignUp,
		],
	);

	return (
		<ClerkBridgeContext.Provider value={value}>
			{children}
		</ClerkBridgeContext.Provider>
	);
}

export function ClerkAuthBridge({ children }: { children: React.ReactNode }) {
	const navigate = useNavigate();
	const buildTimeKey = getBuildTimePublishableKey();

	// Share TanStack query cache with AuthProvider so `/api/auth/providers` is only fetched once.
	const providersQuery = useQuery({
		queryKey: queryKeys.auth.providers(),
		queryFn: fetchProvidersForClerkBootstrap,
		staleTime: 60 * 60_000,
		enabled: buildTimeKey === null,
		retry: 1,
	});

	const runtimeKey = providersQuery.data?.clerk?.enabled
		? providersQuery.data.clerk.publishableKey?.trim() || null
		: null;

	const publishableKey = buildTimeKey ?? runtimeKey;

	useEffect(() => {
		if (!publishableKey) {
			setClerkTokenGetter(null);
		}
	}, [publishableKey]);

	const routerPush = useCallback(
		(to: string) => {
			navigate(to);
		},
		[navigate],
	);

	const routerReplace = useCallback(
		(to: string) => {
			navigate(to, { replace: true });
		},
		[navigate],
	);

	const fallbackState = useMemo<ClerkBridgeState>(
		() => ({
			...DISABLED_CLERK_BRIDGE,
			isBootstrapping: buildTimeKey === null && providersQuery.isPending,
		}),
		[buildTimeKey, providersQuery.isPending],
	);

	if (!publishableKey) {
		return (
			<ClerkBridgeContext.Provider value={fallbackState}>
				{children}
			</ClerkBridgeContext.Provider>
		);
	}

	return (
		<ClerkProvider
			publishableKey={publishableKey}
			afterSignOutUrl="/"
			signInUrl="/sign-in"
			signUpUrl="/sign-up"
			routerPush={routerPush}
			routerReplace={routerReplace}
		>
			<ClerkStateSynchronizer publishableKey={publishableKey}>
				{children}
			</ClerkStateSynchronizer>
		</ClerkProvider>
	);
}

/**
 * Reusable Clerk SignIn / SignUp / UserButton controls.
 * Must only be rendered when `useClerkBridge().enabled` is true (or handles fallback cleanly).
 */
export function ClerkAuthControls({
	compact = false,
	className,
}: {
	compact?: boolean;
	className?: string;
}) {
	const clerk = useClerkBridge();

	if (!clerk.enabled) {
		return null;
	}

	if (!clerk.isLoaded) {
		return (
			<div
				className={cn(
					'h-7 w-20 animate-pulse rounded-lg bg-kumo-elevated',
					className,
				)}
				aria-label="Loading authentication"
			/>
		);
	}

	if (clerk.isSignedIn) {
		return (
			<div className={cn('inline-flex items-center gap-2', className)}>
				{!compact && clerk.user?.displayName ? (
					<span className="hidden max-w-[140px] truncate text-xs font-medium text-kumo-strong sm:inline">
						{clerk.user.displayName}
					</span>
				) : null}
				<UserButton />
			</div>
		);
	}

	return (
		<div className={cn('inline-flex items-center gap-1.5', className)}>
			<SignInButton mode="modal">
				<button
					type="button"
					className={cn(
						'inline-flex items-center gap-1.5 rounded-lg border border-kumo-line bg-kumo-canvas font-medium text-kumo-strong transition-colors hover:bg-kumo-elevated',
						compact ? 'h-7 px-2.5 text-[11px]' : 'h-8 px-3 text-xs',
					)}
				>
					<SignInIcon className="size-3.5" />
					<span>Sign In</span>
				</button>
			</SignInButton>
			<SignUpButton mode="modal">
				<button
					type="button"
					className={cn(
						'inline-flex items-center gap-1.5 rounded-lg bg-orange-500 font-semibold text-white shadow-xs transition-colors hover:bg-orange-600',
						compact ? 'h-7 px-2.5 text-[11px]' : 'h-8 px-3 text-xs',
					)}
				>
					<UserPlusIcon className="size-3.5" weight="bold" />
					<span>Sign Up</span>
				</button>
			</SignUpButton>
		</div>
	);
}
