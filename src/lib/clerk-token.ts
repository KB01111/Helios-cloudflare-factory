/**
 * Shared Clerk Bearer Token Getter
 *
 * Bridges Clerk's React `useAuth().getToken()` into both `src/lib/api-client.ts`
 * and `src/lib/helios-api.ts` without creating circular imports or bundling
 * Clerk hooks into non-React API modules.
 */

export type ClerkTokenGetter = () => Promise<string | null>;

let activeClerkTokenGetter: ClerkTokenGetter | null = null;

/**
 * Register (or clear) the active Clerk session token getter.
 */
export function setClerkTokenGetter(getter: ClerkTokenGetter | null): void {
	activeClerkTokenGetter = getter;
}

/**
 * Retrieve the current Clerk session JWT if Clerk is active and signed in.
 * Returns `null` cleanly when Clerk is unconfigured or the user is signed out.
 */
export async function getClerkBearerToken(): Promise<string | null> {
	if (!activeClerkTokenGetter) {
		return null;
	}
	try {
		const token = await activeClerkTokenGetter();
		if (typeof token !== 'string') {
			return null;
		}
		const trimmed = token.trim();
		return trimmed.length > 0 ? trimmed : null;
	} catch {
		return null;
	}
}
