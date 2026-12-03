/**
 * Helios brand marks.
 *
 * The whole product identity lives here: a solar glyph (the "helios" mark), a
 * gradient tile version for headers, and a wordmark for page chrome.
 */

import { useId } from 'react';
import { cn } from '@cloudflare/kumo';

export interface HeliosMarkProps extends React.SVGProps<SVGSVGElement> {
	/** Draw the eight solar rays. Disable for very small sizes. */
	rays?: boolean;
}

const RAYS = [
	'M16 2.4V5.8',
	'M16 26.2v3.4',
	'M2.4 16h3.4',
	'M26.2 16h3.4',
	'M6.4 6.4l2.4 2.4',
	'M23.2 23.2l2.4 2.4',
	'M25.6 6.4l-2.4 2.4',
	'M8.8 23.2l-2.4 2.4',
];

export function HeliosMark({ className, rays = true, ...props }: HeliosMarkProps) {
	// useId() emits colons, which are not safe inside url(#...) references.
	const gradientId = `helios-core-${useId().replace(/[:]/g, '')}`;

	return (
		<svg
			viewBox="0 0 32 32"
			fill="none"
			aria-hidden="true"
			className={cn('shrink-0', className)}
			{...props}
		>
			<defs>
				<linearGradient
					id={gradientId}
					x1="9.5"
					y1="8"
					x2="23.5"
					y2="25"
					gradientUnits="userSpaceOnUse"
				>
					<stop stopColor="var(--helios-brand-light, #f59e2b)" />
					<stop offset="1" stopColor="var(--helios-brand, #d1450f)" />
				</linearGradient>
			</defs>
			{rays ? (
				<g
					stroke="currentColor"
					strokeWidth="2.1"
					strokeLinecap="round"
					opacity="0.9"
				>
					{RAYS.map((d) => (
						<path key={d} d={d} />
					))}
				</g>
			) : null}
			<circle
				cx="16"
				cy="16"
				r="9.6"
				stroke="currentColor"
				strokeOpacity="0.24"
				strokeWidth="1.1"
			/>
			<circle cx="16" cy="16" r="6.2" fill={`url(#${gradientId})`} />
		</svg>
	);
}

/** Gradient tile holding the solar core — used for app chrome and auth pages. */
export function HeliosMarkTile({
	className,
	markClassName,
	...props
}: React.ComponentProps<'span'> & { markClassName?: string }) {
	return (
		<span
			className={cn(
				'flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-[0.6rem] text-white',
				className,
			)}
			style={{
				backgroundImage:
					'linear-gradient(145deg, var(--helios-brand-light, #f59e2b) 0%, var(--helios-brand, #d1450f) 62%, var(--helios-brand-deep, #9f330a) 100%)',
				boxShadow:
					'0 1px 2px rgba(38, 16, 4, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.28)',
			}}
			{...props}
		>
			<HeliosMark
				rays={false}
				className={cn('size-[58%] text-white', markClassName)}
			/>
		</span>
	);
}

export function HeliosWordmark({
	className,
	subtitle = 'Software Factory',
	markClassName,
	compact = false,
}: {
	className?: string;
	subtitle?: string | null;
	markClassName?: string;
	compact?: boolean;
}) {
	return (
		<span className={cn('flex min-w-0 items-center gap-2.5', className)}>
			<HeliosMarkTile className={cn('size-7', markClassName)} />
			<span className="flex min-w-0 flex-col leading-none">
				<span
					className={cn(
						'truncate font-funky-mono font-bold uppercase tracking-[0.16em] text-kumo-strong',
						compact ? 'text-[11px]' : 'text-[13px]',
					)}
				>
					Helios
				</span>
				{subtitle ? (
					<span className="mt-1 truncate text-[9px] font-medium uppercase tracking-[0.18em] text-kumo-subtle">
						{subtitle}
					</span>
				) : null}
			</span>
		</span>
	);
}
