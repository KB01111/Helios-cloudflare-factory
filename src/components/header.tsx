import React from 'react';
import { cn } from '@cloudflare/kumo';
import { Link } from 'react-router';
import { HeliosWordmark } from './shared/HeliosLogo';

export function Header({
	className,
	children,
}: React.ComponentProps<'header'>) {
	return (
		<header
			className={cn(
				'h-13 shrink-0 w-full px-4 border-b flex items-center',
				className,
			)}
		>
			<h1 className="flex items-center gap-2 mx-4">
				<Link to="/" aria-label="Helios Software Factory home">
					<HeliosWordmark compact />
				</Link>
			</h1>
			<div className="flex-1"></div>
			<div className="flex items-center gap-4">
				{children}
			</div>
		</header>
	);
}
