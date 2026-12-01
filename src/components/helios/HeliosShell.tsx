import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import {
	ArrowLeftIcon,
	BrainIcon,
	CheckSquareOffsetIcon,
	CodeBlockIcon,
	CpuIcon,
	FlaskIcon,
	GaugeIcon,
	GearSixIcon,
	GitBranchIcon,
	GraphIcon,
	PlugsConnectedIcon,
	PowerIcon,
	RobotIcon,
	RocketLaunchIcon,
	ShieldCheckIcon,
	SidebarSimpleIcon,
	SignInIcon,
	SunHorizonIcon,
	UsersThreeIcon,
	WarningOctagonIcon,
} from '@phosphor-icons/react';
import { cn } from '@cloudflare/kumo';
import { ThemeToggle } from '@/components/theme-toggle';
import { useAuth } from '@/contexts/auth-context';
import { useAuthModal } from '@/components/auth/AuthModalProvider';
import { AuthButton } from '@/components/auth/auth-button';
import {
	ClerkAuthControls,
	useClerkBridge,
} from '@/components/auth/ClerkAuthBridge';
import {
	useFreeTierStatus,
	useHeliosDemoMode,
	useToggleKillSwitch,
} from '@/hooks/use-helios';
import {
	HeliosButton,
	HeliosModal,
	StatusBadge,
} from './HeliosPrimitives';

export type HeliosSectionId =
	| 'mission-control'
	| 'workspace'
	| 'agents'
	| 'teams'
	| 'task-graph'
	| 'intelligence'
	| 'compute'
	| 'free-tier'
	| 'quality'
	| 'github'
	| 'deployments'
	| 'integrations'
	| 'settings';

interface HeliosNavItem {
	id: HeliosSectionId;
	label: string;
	group: 'Factory' | 'Engineering' | 'Infrastructure' | 'Governance';
	icon: React.ComponentType<{ className?: string; weight?: 'regular' | 'duotone' | 'fill' }>;
}

const HELIOS_NAV_ITEMS: HeliosNavItem[] = [
	{ id: 'mission-control', label: 'Mission Control', group: 'Factory', icon: GaugeIcon },
	{ id: 'workspace', label: 'IDE Workspace', group: 'Factory', icon: CodeBlockIcon },
	{ id: 'task-graph', label: 'Task Graph', group: 'Factory', icon: GraphIcon },
	{ id: 'agents', label: 'Agent Factory', group: 'Engineering', icon: RobotIcon },
	{ id: 'teams', label: 'Teams', group: 'Engineering', icon: UsersThreeIcon },
	{ id: 'quality', label: 'Quality Center', group: 'Engineering', icon: CheckSquareOffsetIcon },
	{ id: 'github', label: 'GitHub', group: 'Engineering', icon: GitBranchIcon },
	{ id: 'intelligence', label: 'Intelligence Router', group: 'Infrastructure', icon: BrainIcon },
	{ id: 'compute', label: 'Compute Manager', group: 'Infrastructure', icon: CpuIcon },
	{ id: 'deployments', label: 'Deployments', group: 'Infrastructure', icon: RocketLaunchIcon },
	{ id: 'free-tier', label: 'Free-Tier Control', group: 'Governance', icon: ShieldCheckIcon },
	{ id: 'integrations', label: 'MCP Integrations', group: 'Governance', icon: PlugsConnectedIcon },
	{ id: 'settings', label: 'Settings & Audit', group: 'Governance', icon: GearSixIcon },
];

const NAV_GROUPS: HeliosNavItem['group'][] = [
	'Factory',
	'Engineering',
	'Infrastructure',
	'Governance',
];

export function HeliosShell({
	activeSection,
	children,
}: {
	activeSection: HeliosSectionId;
	children: React.ReactNode;
}) {
	const navigate = useNavigate();
	const [collapsed, setCollapsed] = useState(false);
	const [killModalOpen, setKillModalOpen] = useState(false);
	const [killReason, setKillReason] = useState('');
	const { isAuthenticated, isLoading: authLoading } = useAuth();
	const clerkBridge = useClerkBridge();
	const { showAuthModal } = useAuthModal();
	const { demoMode, toggleDemoMode } = useHeliosDemoMode();
	const freeTierQuery = useFreeTierStatus();
	const toggleKillSwitch = useToggleKillSwitch();

	const globalHalted = freeTierQuery.data?.killSwitch.globalHalted ?? false;
	const freeOnlyActive = freeTierQuery.data?.policy.FREE_ONLY ?? true;
	const activeItem =
		HELIOS_NAV_ITEMS.find((item) => item.id === activeSection) ??
		HELIOS_NAV_ITEMS[0];

	const handleConfirmGlobalKillSwitch = () => {
		toggleKillSwitch.mutate(
			{
				scope: 'global',
				active: !globalHalted,
				reason:
					killReason.trim() ||
					(!globalHalted
						? 'Operator engaged emergency global kill switch from Helios top bar'
						: 'Operator cleared global kill switch'),
			},
			{
				onSuccess: () => {
					setKillModalOpen(false);
					setKillReason('');
				},
			},
		);
	};

	return (
		<div className="flex h-screen w-full overflow-hidden bg-kumo-canvas text-kumo-default">
			{/* Collapsible Left Navigation Rail */}
			<aside
				className={cn(
					'flex shrink-0 flex-col border-r border-kumo-line bg-kumo-base transition-[width] duration-150',
					collapsed ? 'w-14' : 'w-56',
				)}
			>
				{/* Brand Header */}
				<div
					className={cn(
						'flex h-12 shrink-0 items-center border-b border-kumo-line',
						collapsed ? 'justify-center px-1' : 'justify-between px-3',
					)}
				>
					{!collapsed ? (
						<Link
							to="/helios/mission-control"
							className="flex min-w-0 items-center gap-2 text-kumo-strong"
						>
							<span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-orange-500 to-amber-500 text-white shadow-xs">
								<SunHorizonIcon className="size-4" weight="fill" />
							</span>
							<span className="min-w-0 truncate">
								<span className="block truncate text-xs font-bold tracking-wider uppercase font-funky-mono">
									Helios
								</span>
								<span className="block truncate text-[10px] leading-3 text-kumo-subtle">
									Zero-Cost Factory
								</span>
							</span>
						</Link>
					) : null}
					<button
						type="button"
						onClick={() => setCollapsed((prev) => !prev)}
						aria-label={collapsed ? 'Expand Helios rail' : 'Collapse Helios rail'}
						title={collapsed ? 'Expand navigation' : 'Collapse navigation'}
						className="flex size-8 items-center justify-center rounded-md text-kumo-subtle hover:bg-kumo-elevated hover:text-kumo-strong"
					>
						<SidebarSimpleIcon className="size-4" />
					</button>
				</div>

				{/* 13 Views Navigation */}
				<nav
					aria-label="Helios Software Factory navigation"
					className="flex-1 overflow-y-auto px-2 py-2.5 space-y-3"
				>
					{NAV_GROUPS.map((group) => {
						const items = HELIOS_NAV_ITEMS.filter((i) => i.group === group);
						return (
							<div key={group} className="space-y-0.5">
								{!collapsed ? (
									<div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-kumo-subtle">
										{group}
									</div>
								) : null}
								{items.map((item) => {
									const Icon = item.icon;
									const isActive = item.id === activeSection;
									return (
										<button
											key={item.id}
											type="button"
											title={item.label}
											onClick={() => navigate(`/helios/${item.id}`)}
											className={cn(
												'flex w-full items-center gap-2.5 rounded-lg text-xs font-medium transition-colors',
												collapsed
													? 'justify-center px-0 py-2'
													: 'px-2.5 py-1.5',
												isActive
													? 'bg-orange-500/12 text-orange-600 dark:text-orange-300'
													: 'text-kumo-subtle hover:bg-kumo-elevated hover:text-kumo-strong',
											)}
										>
											<Icon
												className="size-4 shrink-0"
												weight={isActive ? 'fill' : 'duotone'}
											/>
											{!collapsed ? (
												<span className="truncate">{item.label}</span>
											) : null}
										</button>
									);
								})}
							</div>
						);
					})}
				</nav>

				{/* Footer Link back to VibeSDK App Builder */}
				<div className="shrink-0 border-t border-kumo-line p-2">
					<Link
						to="/"
						title="Return to VibeSDK App Builder"
						className={cn(
							'flex items-center gap-2 rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 text-xs font-medium text-kumo-subtle hover:bg-kumo-elevated hover:text-kumo-strong',
							collapsed && 'justify-center px-0',
						)}
					>
						<ArrowLeftIcon className="size-3.5 shrink-0" />
						{!collapsed ? <span className="truncate">VibeSDK Builder</span> : null}
					</Link>
				</div>
			</aside>

			{/* Main Column */}
			<div className="flex min-w-0 flex-1 flex-col overflow-hidden">
				{/* Top Factory Bar */}
				<header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-kumo-line bg-kumo-base px-4">
					<div className="flex min-w-0 items-center gap-2.5">
						<span className="truncate text-xs font-semibold text-kumo-strong">
							{activeItem.label}
						</span>
						<span className="text-kumo-line">/</span>
						<StatusBadge
							tone={freeOnlyActive ? 'success' : 'warning'}
							icon={<ShieldCheckIcon className="size-3.5" weight="fill" />}
						>
							{freeOnlyActive ? 'FREE_ONLY ($0)' : 'CUSTOM BUDGET'}
						</StatusBadge>
					</div>

					<div className="flex items-center gap-2 shrink-0">
						{/* Explicit Dev / Demo Preview Mode Toggle */}
						<button
							type="button"
							onClick={toggleDemoMode}
							title="Toggle simulated Demo Preview Mode (strictly off in production)"
							className={cn(
								'inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-medium transition-colors',
								demoMode
									? 'border-amber-500/60 bg-amber-500/15 text-amber-800 dark:text-amber-200'
									: 'border-kumo-line bg-kumo-canvas text-kumo-subtle hover:bg-kumo-elevated hover:text-kumo-strong',
							)}
						>
							<FlaskIcon className="size-3.5" weight={demoMode ? 'fill' : 'regular'} />
							<span className="hidden sm:inline">
								{demoMode ? 'Demo Preview: ON' : 'Demo Preview'}
							</span>
						</button>

						{/* Quick Global Kill Switch Indicator */}
						<button
							type="button"
							onClick={() => setKillModalOpen(true)}
							className={cn(
								'inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-semibold transition-colors',
								globalHalted
									? 'border-red-600 bg-red-600 text-white hover:bg-red-700'
									: 'border-red-500/35 bg-red-500/10 text-red-700 hover:bg-red-500/20 dark:text-red-300',
							)}
						>
							<PowerIcon className="size-3.5" weight="bold" />
							<span>{globalHalted ? 'HALTED (KILL SWITCH)' : 'Kill Switch'}</span>
						</button>

						<ThemeToggle align="end" className="size-7 rounded-lg" />

						{/* Auth Controls (Clerk UserButton / SignIn / SignUp or VibeSDK fallback) */}
						{clerkBridge.enabled ? (
							<ClerkAuthControls compact />
						) : isAuthenticated ? (
							<AuthButton />
						) : !authLoading ? (
							<button
								type="button"
								onClick={() => showAuthModal('to access Helios Control Plane')}
								className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-orange-500 px-2.5 text-[11px] font-semibold text-white shadow-xs transition-colors hover:bg-orange-600"
							>
								<SignInIcon className="size-3.5" />
								<span>Sign In</span>
							</button>
						) : null}
					</div>
				</header>

				{/* Unauthenticated Sign-In CTA Gate (non-blocking when Demo Preview is active) */}
				{!authLoading && !isAuthenticated && !demoMode ? (
					<div className="flex flex-wrap items-center justify-between gap-2 border-b border-orange-500/35 bg-orange-500/10 px-4 py-2 text-xs text-kumo-strong">
						<div className="flex items-center gap-2 font-medium">
							<ShieldCheckIcon className="size-4 shrink-0 text-orange-500" weight="fill" />
							<span>
								Sign in to unlock your tenant-isolated Helios Control Plane (<code className="font-mono text-[11px]">/api/helios/*</code>) — or explore with Demo Preview.
							</span>
						</div>
						<div className="flex items-center gap-2">
							{clerkBridge.enabled ? (
								<>
									<ClerkAuthControls compact />
									<Link
										to="/sign-in"
										className="rounded-lg border border-kumo-line bg-kumo-base px-2.5 py-1 text-[11px] font-medium text-kumo-subtle hover:bg-kumo-elevated hover:text-kumo-strong"
									>
										Full Sign-In Page
									</Link>
								</>
							) : (
								<HeliosButton
									size="xs"
									variant="primary"
									onClick={() => showAuthModal('to unlock Helios Control Plane')}
									icon={<SignInIcon className="size-3.5" />}
								>
									Sign In
								</HeliosButton>
							)}
							<HeliosButton
								size="xs"
								variant="secondary"
								onClick={toggleDemoMode}
								icon={<FlaskIcon className="size-3.5" />}
							>
								Demo Preview
							</HeliosButton>
						</div>
					</div>
				) : null}

				{/* Explicit Demo Mode Warning Banner */}
				{demoMode ? (
					<div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/15 px-4 py-1.5 text-xs text-amber-900 dark:text-amber-100">
						<div className="flex items-center gap-2 font-medium">
							<FlaskIcon className="size-4 shrink-0" weight="fill" />
							<span>
								DEMO PREVIEW MODE ACTIVE — Displaying simulated fixture data for visual preview. Production views show live <code className="font-mono text-[11px]">/api/helios/*</code> telemetry.
							</span>
						</div>
						<button
							type="button"
							onClick={toggleDemoMode}
							className="rounded border border-amber-600/40 bg-kumo-base px-2 py-0.5 text-[11px] font-semibold text-kumo-strong hover:bg-kumo-elevated"
						>
							Switch to Live Data
						</button>
					</div>
				) : null}

				{/* Global Kill Switch Active Banner */}
				{globalHalted ? (
					<div className="flex flex-wrap items-center justify-between gap-2 border-b border-red-600/50 bg-red-600/15 px-4 py-1.5 text-xs text-red-800 dark:text-red-200">
						<div className="flex items-center gap-2 font-medium">
							<WarningOctagonIcon className="size-4 shrink-0" weight="fill" />
							<span>
								GLOBAL KILL SWITCH ENGAGED — All autonomous inference, sandboxes, and deployments are hard-blocked.
								{freeTierQuery.data?.killSwitch.globalReason
									? ` Reason: ${freeTierQuery.data.killSwitch.globalReason}`
									: ''}
							</span>
						</div>
						<HeliosButton
							size="xs"
							variant="secondary"
							onClick={() => setKillModalOpen(true)}
						>
							Manage Kill Switch
						</HeliosButton>
					</div>
				) : null}

				{/* View Content */}
				<div
					className={cn(
						'flex-1 min-h-0 overflow-y-auto',
						activeSection === 'workspace' || activeSection === 'task-graph'
							? 'flex flex-col overflow-hidden'
							: 'p-5 lg:p-6',
					)}
				>
					{children}
				</div>
			</div>

			{/* Global Kill Switch Confirmation Modal */}
			<HeliosModal
				open={killModalOpen}
				onClose={() => setKillModalOpen(false)}
				title={
					globalHalted
						? 'Resume Helios Operations?'
						: 'Engage Emergency Global Kill Switch?'
				}
				description={
					globalHalted
						? 'Clearing the global kill switch re-enables strictly FREE_ONLY ($0) inference and compute execution.'
						: 'Immediately blocks ALL provider inference calls, sandbox launches, and deployments server-side.'
				}
				maxWidthClass="max-w-md"
			>
				<div className="space-y-4">
					<div className="space-y-1.5">
						<label className="block text-xs font-medium text-kumo-strong">
							Audit Reason
						</label>
						<input
							type="text"
							value={killReason}
							onChange={(e) => setKillReason(e.target.value)}
							placeholder={
								globalHalted
									? 'Verified quotas & policy; resuming factory'
									: 'Emergency stop: investigating provider traffic'
							}
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 text-xs text-kumo-strong focus:outline-none focus:ring-2 focus:ring-orange-500/40"
						/>
					</div>
					<div className="flex items-center justify-end gap-2">
						<HeliosButton
							variant="secondary"
							onClick={() => setKillModalOpen(false)}
						>
							Cancel
						</HeliosButton>
						<HeliosButton
							variant={globalHalted ? 'primary' : 'danger'}
							disabled={toggleKillSwitch.isPending}
							onClick={handleConfirmGlobalKillSwitch}
							icon={<PowerIcon className="size-3.5" weight="bold" />}
						>
							{toggleKillSwitch.isPending
								? 'Applying…'
								: globalHalted
									? 'Clear Kill Switch'
									: 'Engage Global Halt'}
						</HeliosButton>
					</div>
				</div>
			</HeliosModal>
		</div>
	);
}
