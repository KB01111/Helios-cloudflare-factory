/**
 * Dedicated Clerk Sign-In & Sign-Up Routes (`/sign-in/*`, `/sign-up/*`)
 *
 * Uses Clerk's prebuilt `<SignIn />` and `<SignUp />` components when Clerk is
 * configured, and gracefully falls back to the built-in VibeSDK auth modal
 * when Clerk keys are not present.
 */

import { Link } from 'react-router';
import { SignIn, SignUp } from '@clerk/react';
import { ArrowLeftIcon, ShieldCheckIcon, SunHorizonIcon } from '@phosphor-icons/react';
import { useClerkBridge } from '@/components/auth/ClerkAuthBridge';
import { useAuthModal } from '@/components/auth/AuthModalProvider';
import { OrangeButton } from '@/components/shared/OrangeButton';

function ClerkAuthPageShell({
	title,
	subtitle,
	children,
}: {
	title: string;
	subtitle: string;
	children: React.ReactNode;
}) {
	return (
		<div className="flex min-h-screen w-full flex-col items-center justify-center bg-kumo-canvas px-4 py-10 text-kumo-default">
			<div className="mb-6 flex flex-col items-center gap-2 text-center">
				<Link
					to="/helios/mission-control"
					className="inline-flex items-center gap-2.5 text-kumo-strong"
				>
					<span className="flex size-9 items-center justify-center rounded-xl bg-gradient-to-br from-orange-500 to-amber-500 text-white shadow-sm">
						<SunHorizonIcon className="size-5" weight="fill" />
					</span>
					<span className="text-left">
						<span className="block text-sm font-bold tracking-wider uppercase font-funky-mono">
							Helios
						</span>
						<span className="block text-[11px] text-kumo-subtle">
							Zero-Cost Autonomous Software Factory
						</span>
					</span>
				</Link>
				<h1 className="mt-2 text-xl font-semibold text-kumo-strong">{title}</h1>
				<p className="max-w-md text-xs text-kumo-subtle">{subtitle}</p>
			</div>

			<div className="w-full flex justify-center">{children}</div>

			<div className="mt-6 flex items-center gap-4 text-xs text-kumo-subtle">
				<Link
					to="/"
					className="inline-flex items-center gap-1.5 hover:text-kumo-strong transition-colors"
				>
					<ArrowLeftIcon className="size-3.5" />
					<span>Back to App Builder</span>
				</Link>
				<span className="text-kumo-line">·</span>
				<Link
					to="/helios/mission-control"
					className="inline-flex items-center gap-1.5 hover:text-kumo-strong transition-colors"
				>
					<ShieldCheckIcon className="size-3.5" />
					<span>Helios Mission Control</span>
				</Link>
			</div>
		</div>
	);
}

function UnconfiguredClerkFallback({ mode }: { mode: 'sign-in' | 'sign-up' }) {
	const { showAuthModal } = useAuthModal();
	const { isBootstrapping } = useClerkBridge();

	if (isBootstrapping) {
		return (
			<div className="w-full max-w-md rounded-xl border border-kumo-line bg-kumo-base p-6 text-center text-xs text-kumo-subtle">
				Loading authentication configuration…
			</div>
		);
	}

	return (
		<div className="w-full max-w-md space-y-4 rounded-xl border border-kumo-line bg-kumo-base p-6 text-center shadow-xs">
			<p className="text-sm font-medium text-kumo-strong">
				Clerk Authentication is not configured on this environment.
			</p>
			<p className="text-xs text-kumo-subtle">
				Set <code className="font-mono">CLERK_PUBLISHABLE_KEY</code> and{' '}
				<code className="font-mono">CLERK_SECRET_KEY</code> to enable Clerk{' '}
				{mode === 'sign-in' ? 'sign-in' : 'sign-up'}, or continue with built-in VibeSDK authentication.
			</p>
			<div className="flex justify-center pt-1">
				<OrangeButton onClick={() => showAuthModal()}>
					Open Built-In Sign In
				</OrangeButton>
			</div>
		</div>
	);
}

export function ClerkSignInPage() {
	const clerk = useClerkBridge();

	return (
		<ClerkAuthPageShell
			title="Sign in to Helios"
			subtitle="Authenticate with Clerk to access your isolated Helios workspaces, agents, and deployments."
		>
			{clerk.enabled ? (
				<SignIn
					routing="path"
					path="/sign-in"
					signUpUrl="/sign-up"
					fallbackRedirectUrl="/helios/mission-control"
				/>
			) : (
				<UnconfiguredClerkFallback mode="sign-in" />
			)}
		</ClerkAuthPageShell>
	);
}

export function ClerkSignUpPage() {
	const clerk = useClerkBridge();

	return (
		<ClerkAuthPageShell
			title="Create your Helios account"
			subtitle="Start building autonomous zero-cost software with strict tenant isolation."
		>
			{clerk.enabled ? (
				<SignUp
					routing="path"
					path="/sign-up"
					signInUrl="/sign-in"
					fallbackRedirectUrl="/helios/mission-control"
				/>
			) : (
				<UnconfiguredClerkFallback mode="sign-up" />
			)}
		</ClerkAuthPageShell>
	);
}
