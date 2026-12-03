/**
 * Prompt recipes — one-click starting points for the most common agent
 * coding workflows, so a session begins with a well-shaped request.
 */

import { cn } from '@cloudflare/kumo';
import {
	CheckSquareOffsetIcon,
	CodeBlockIcon,
	FlaskIcon,
	GitBranchIcon,
	LockIcon,
	ShieldCheckIcon,
	SparkleIcon,
} from '@phosphor-icons/react';

export interface PromptRecipe {
	label: string;
	prompt: string;
	icon: React.ReactNode;
}

export const PROMPT_RECIPES: PromptRecipe[] = [
	{
		label: 'App scaffold',
		icon: <CodeBlockIcon className="size-3.5" weight="duotone" />,
		prompt:
			'Build a polished SaaS dashboard: a collapsible sidebar, KPI cards, a sortable and filterable data table, a details drawer, and a settings page. Include light and dark mode, loading and empty states, and realistic seeded data.',
	},
	{
		label: 'Auth + roles',
		icon: <LockIcon className="size-3.5" weight="duotone" />,
		prompt:
			'Add email and password authentication: sign up, sign in, sign out, a session-aware layout, protected routes, and an admin-only area. Hash passwords, validate input on the server, and show clear error states.',
	},
	{
		label: 'Data layer',
		icon: <FlaskIcon className="size-3.5" weight="duotone" />,
		prompt:
			'Add a REST API for the main resource with list, get, create, update, and delete endpoints, server-side validation, optimistic updates in the UI, and a loading/error state for each mutation.',
	},
	{
		label: 'Refactor',
		icon: <GitBranchIcon className="size-3.5" weight="duotone" />,
		prompt:
			'Refactor this app into small components and hooks, remove duplicated logic, and keep behavior identical. Then list every change you made and why it is safer or simpler than before.',
	},
	{
		label: 'Add tests',
		icon: <CheckSquareOffsetIcon className="size-3.5" weight="duotone" />,
		prompt:
			'Add tests for the core user flows, fix anything they surface, and report what is covered and what is still untested. Keep the tests fast and deterministic.',
	},
	{
		label: 'Accessibility audit',
		icon: <ShieldCheckIcon className="size-3.5" weight="duotone" />,
		prompt:
			'Audit this app for accessibility: semantic landmarks, labels, focus order and visible focus rings, keyboard navigation, color contrast, and reduced motion. Fix every issue you find and summarize the changes.',
	},
	{
		label: 'Polish the UI',
		icon: <SparkleIcon className="size-3.5" weight="duotone" />,
		prompt:
			'Improve the visual design without changing features: spacing rhythm, type scale, color contrast, hover and focus states, empty and error states, and one or two subtle transitions.',
	},
];

export function PromptRecipes({
	onPick,
	className,
}: {
	onPick: (prompt: string) => void;
	className?: string;
}) {
	return (
		<div className={cn('flex flex-col items-center gap-2', className)}>
			<p className="text-[10px] font-medium uppercase tracking-[0.18em] text-kumo-subtle">
				Start from a recipe
			</p>
			<div className="flex flex-wrap items-center justify-center gap-1.5">
				{PROMPT_RECIPES.map((recipe) => (
					<button
						key={recipe.label}
						type="button"
						title={recipe.prompt}
						onClick={() => onPick(recipe.prompt)}
						className="inline-flex items-center gap-1.5 rounded-full border border-kumo-line bg-kumo-base/70 px-3 py-1.5 text-xs text-kumo-default transition-colors hover:border-brand/40 hover:bg-brand/5 hover:text-kumo-strong"
					>
						<span className="text-brand">{recipe.icon}</span>
						{recipe.label}
					</button>
				))}
			</div>
		</div>
	);
}
