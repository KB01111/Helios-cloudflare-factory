import React from 'react';
import {
	CheckCircleIcon,
	ClockIcon,
	PauseCircleIcon,
	ProhibitIcon,
	ShieldCheckIcon,
	SpinnerGapIcon,
	WarningCircleIcon,
	XCircleIcon,
	XIcon,
} from '@phosphor-icons/react';
import { cn } from '@cloudflare/kumo';
import type { TaskState } from 'shared/helios';

export type BadgeTone =
	| 'neutral'
	| 'brand'
	| 'success'
	| 'warning'
	| 'danger'
	| 'info';

const TONE_CLASSES: Record<BadgeTone, string> = {
	neutral:
		'border-kumo-line bg-kumo-elevated/70 text-kumo-default',
	brand:
		'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300',
	success:
		'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
	warning:
		'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-200',
	danger:
		'border-red-500/40 bg-red-500/12 text-red-700 dark:text-red-300',
	info:
		'border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300',
};

export function StatusBadge({
	children,
	tone = 'neutral',
	className,
	icon,
}: {
	children: React.ReactNode;
	tone?: BadgeTone;
	className?: string;
	icon?: React.ReactNode;
}) {
	return (
		<span
			className={cn(
				'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium leading-4 tracking-tight whitespace-nowrap',
				TONE_CLASSES[tone],
				className,
			)}
		>
			{icon}
			{children}
		</span>
	);
}

export function TaskStateBadge({ state }: { state: TaskState }) {
	switch (state) {
		case 'RUNNING':
			return (
				<StatusBadge
					tone="info"
					icon={<SpinnerGapIcon className="size-3 animate-spin" />}
				>
					RUNNING
				</StatusBadge>
			);
		case 'COMPLETED':
			return (
				<StatusBadge
					tone="success"
					icon={<CheckCircleIcon className="size-3" weight="fill" />}
				>
					COMPLETED
				</StatusBadge>
			);
		case 'VERIFYING':
			return (
				<StatusBadge
					tone="brand"
					icon={<ShieldCheckIcon className="size-3" weight="duotone" />}
				>
					VERIFYING
				</StatusBadge>
			);
		case 'WAITING_FOR_APPROVAL':
			return (
				<StatusBadge
					tone="warning"
					icon={<PauseCircleIcon className="size-3" weight="fill" />}
				>
					WAITING APPROVAL
				</StatusBadge>
			);
		case 'WAITING_FOR_QUOTA':
			return (
				<StatusBadge
					tone="warning"
					icon={<ClockIcon className="size-3" weight="duotone" />}
				>
					WAITING QUOTA
				</StatusBadge>
			);
		case 'WAITING_FOR_COMPUTE':
			return (
				<StatusBadge
					tone="warning"
					icon={<ClockIcon className="size-3" weight="duotone" />}
				>
					WAITING COMPUTE
				</StatusBadge>
			);
		case 'FAILED':
			return (
				<StatusBadge
					tone="danger"
					icon={<XCircleIcon className="size-3" weight="fill" />}
				>
					FAILED
				</StatusBadge>
			);
		case 'CANCELLED':
			return (
				<StatusBadge
					tone="neutral"
					icon={<ProhibitIcon className="size-3" />}
				>
					CANCELLED
				</StatusBadge>
			);
		case 'QUEUED':
		case 'READY':
			return <StatusBadge tone="info">{state}</StatusBadge>;
		case 'DRAFT':
		default:
			return <StatusBadge tone="neutral">{state}</StatusBadge>;
	}
}

export function PageHeader({
	title,
	subtitle,
	actions,
	badge,
}: {
	title: string;
	subtitle?: string;
	actions?: React.ReactNode;
	badge?: React.ReactNode;
}) {
	return (
		<div className="flex flex-wrap items-start justify-between gap-4 border-b border-kumo-line pb-4">
			<div className="min-w-0 space-y-1">
				<div className="flex flex-wrap items-center gap-2.5">
					<h1 className="text-lg font-semibold tracking-tight text-kumo-strong">
						{title}
					</h1>
					{badge}
				</div>
				{subtitle ? (
					<p className="max-w-3xl text-xs leading-5 text-kumo-subtle">
						{subtitle}
					</p>
				) : null}
			</div>
			{actions ? (
				<div className="flex flex-wrap items-center gap-2 shrink-0">
					{actions}
				</div>
			) : null}
		</div>
	);
}

export function SectionCard({
	title,
	description,
	action,
	children,
	className,
	contentClassName,
}: {
	title?: string;
	description?: string;
	action?: React.ReactNode;
	children: React.ReactNode;
	className?: string;
	contentClassName?: string;
}) {
	return (
		<section
			className={cn(
				'rounded-xl border border-kumo-line bg-kumo-base shadow-[0_1px_2px_rgba(0,0,0,0.03)]',
				className,
			)}
		>
			{title || action ? (
				<div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-line px-4 py-3">
					<div className="min-w-0">
						{title ? (
							<h2 className="text-xs font-semibold uppercase tracking-wider text-kumo-strong">
								{title}
							</h2>
						) : null}
						{description ? (
							<p className="mt-0.5 text-xs text-kumo-subtle">
								{description}
							</p>
						) : null}
					</div>
					{action ? <div className="shrink-0">{action}</div> : null}
				</div>
			) : null}
			<div className={cn('p-4', contentClassName)}>{children}</div>
		</section>
	);
}

export function StatTile({
	label,
	value,
	hint,
	tone = 'neutral',
	icon,
}: {
	label: string;
	value: string | number;
	hint?: string;
	tone?: BadgeTone;
	icon?: React.ReactNode;
}) {
	return (
		<div className="rounded-xl border border-kumo-line bg-kumo-base p-3.5">
			<div className="flex items-center justify-between gap-2">
				<span className="text-[11px] font-medium uppercase tracking-wider text-kumo-subtle">
					{label}
				</span>
				{icon ? <span className="text-kumo-subtle">{icon}</span> : null}
			</div>
			<div className="mt-1.5 flex items-baseline gap-2">
				<span
					className={cn(
						'text-2xl font-semibold tabular-nums tracking-tight',
						tone === 'danger'
							? 'text-red-600 dark:text-red-400'
							: tone === 'success'
								? 'text-emerald-600 dark:text-emerald-400'
								: tone === 'warning'
									? 'text-amber-600 dark:text-amber-400'
									: 'text-kumo-strong',
					)}
				>
					{value}
				</span>
			</div>
			{hint ? (
				<p className="mt-1 truncate text-[11px] text-kumo-subtle">{hint}</p>
			) : null}
		</div>
	);
}

export function EmptyState({
	icon,
	title,
	description,
	action,
	compact = false,
}: {
	icon?: React.ReactNode;
	title: string;
	description: string;
	action?: React.ReactNode;
	compact?: boolean;
}) {
	return (
		<div
			className={cn(
				'flex flex-col items-center justify-center rounded-lg border border-dashed border-kumo-line bg-kumo-canvas/50 text-center',
				compact ? 'px-4 py-6' : 'px-6 py-10',
			)}
		>
			{icon ? (
				<div className="mb-2.5 flex size-9 items-center justify-center rounded-lg border border-kumo-line bg-kumo-base text-kumo-subtle">
					{icon}
				</div>
			) : null}
			<p className="text-sm font-medium text-kumo-strong">{title}</p>
			<p className="mt-1 max-w-md text-xs leading-5 text-kumo-subtle">
				{description}
			</p>
			{action ? <div className="mt-4">{action}</div> : null}
		</div>
	);
}

export function ApiErrorBanner({
	error,
	onRetry,
}: {
	error: unknown;
	onRetry?: () => void;
}) {
	if (!error) return null;
	const message =
		error instanceof Error ? error.message : 'Unable to reach Helios backend API.';
	return (
		<div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
			<div className="flex items-center gap-2">
				<WarningCircleIcon className="size-4 shrink-0" weight="fill" />
				<span>
					<strong>Live API Notice:</strong> {message}
				</span>
			</div>
			{onRetry ? (
				<button
					type="button"
					onClick={onRetry}
					className="rounded-md border border-amber-500/40 bg-kumo-base px-2.5 py-1 text-[11px] font-medium text-kumo-strong hover:bg-kumo-elevated"
				>
					Retry
				</button>
			) : null}
		</div>
	);
}

export function ProgressBar({
	percent,
	tone = 'info',
}: {
	percent: number;
	tone?: BadgeTone;
}) {
	const clamped = Math.max(0, Math.min(100, percent));
	const fillClass =
		tone === 'danger'
			? 'bg-red-500'
			: tone === 'warning'
				? 'bg-amber-500'
				: tone === 'success'
					? 'bg-emerald-500'
					: tone === 'brand'
						? 'bg-orange-500'
						: 'bg-sky-500';
	return (
		<div className="h-1.5 w-full overflow-hidden rounded-full bg-kumo-elevated">
			<div
				className={cn('h-full rounded-full transition-all', fillClass)}
				style={{ width: `${clamped}%` }}
			/>
		</div>
	);
}

export function HeliosButton({
	children,
	variant = 'secondary',
	size = 'sm',
	className,
	icon,
	...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
	variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
	size?: 'xs' | 'sm';
	icon?: React.ReactNode;
}) {
	const variantClasses = {
		primary:
			'border-orange-500/80 bg-orange-500 text-white hover:bg-orange-600 disabled:opacity-50',
		secondary:
			'border-kumo-line bg-kumo-base text-kumo-strong hover:bg-kumo-elevated disabled:opacity-50',
		danger:
			'border-red-600/80 bg-red-600 text-white hover:bg-red-700 disabled:opacity-50',
		ghost:
			'border-transparent bg-transparent text-kumo-subtle hover:bg-kumo-elevated hover:text-kumo-strong disabled:opacity-50',
	}[variant];

	const sizeClasses =
		size === 'xs' ? 'h-7 px-2.5 text-[11px]' : 'h-8 px-3 text-xs';

	return (
		<button
			type="button"
			className={cn(
				'inline-flex items-center justify-center gap-1.5 rounded-lg border font-medium transition-colors whitespace-nowrap',
				variantClasses,
				sizeClasses,
				className,
			)}
			{...props}
		>
			{icon}
			{children}
		</button>
	);
}

export function HeliosModal({
	open,
	onClose,
	title,
	description,
	children,
	maxWidthClass = 'max-w-xl',
}: {
	open: boolean;
	onClose: () => void;
	title: string;
	description?: string;
	children: React.ReactNode;
	maxWidthClass?: string;
}) {
	if (!open) return null;

	return (
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
			role="dialog"
			aria-modal="true"
			aria-label={title}
		>
			<div
				className={cn(
					'flex max-h-[88vh] w-full flex-col overflow-hidden rounded-xl border border-kumo-line bg-kumo-base shadow-2xl',
					maxWidthClass,
				)}
			>
				<div className="flex items-start justify-between gap-3 border-b border-kumo-line px-5 py-3.5">
					<div className="min-w-0">
						<h3 className="text-sm font-semibold text-kumo-strong">
							{title}
						</h3>
						{description ? (
							<p className="mt-0.5 text-xs text-kumo-subtle">
								{description}
							</p>
						) : null}
					</div>
					<button
						type="button"
						onClick={onClose}
						aria-label="Close modal"
						className="rounded-md p-1 text-kumo-subtle hover:bg-kumo-elevated hover:text-kumo-strong"
					>
						<XIcon className="size-4" />
					</button>
				</div>
				<div className="overflow-y-auto p-5">{children}</div>
			</div>
		</div>
	);
}
