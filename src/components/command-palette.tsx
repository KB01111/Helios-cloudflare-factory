/**
 * Helios command palette (⌘K / Ctrl+K).
 *
 * Developers working with an agent move between builds, previews, and factory
 * views constantly. This gives one keyboard-first surface to jump to any of
 * them without reaching for the mouse.
 */

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from 'react';
import { useNavigate } from 'react-router';
import { Moon, Sun } from 'lucide-react';
import { cn } from '@cloudflare/kumo';
import * as Dialog from '@radix-ui/react-dialog';
import {
	ArrowRightIcon,
	BrainIcon,
	CheckSquareOffsetIcon,
	CodeBlockIcon,
	CompassIcon,
	CpuIcon,
	GaugeIcon,
	GearSixIcon,
	GitBranchIcon,
	GraphIcon,
	MagnifyingGlassIcon,
	PlugsConnectedIcon,
	PlusIcon,
	RocketLaunchIcon,
	RobotIcon,
	ShieldCheckIcon,
	UsersThreeIcon,
	UserIcon,
} from '@phosphor-icons/react';
import { HeliosMark } from '@/components/shared/HeliosLogo';
import { PROMPT_RECIPES } from '@/components/shared/PromptRecipes';
import { useAuth } from '@/contexts/auth-context';
import { useTheme } from '@/contexts/theme-context';
import { useRecentApps } from '@/hooks/use-apps';

type PaletteGroup =
	| 'Actions'
	| 'Go to'
	| 'Recipes'
	| 'Helios Factory'
	| 'Your builds';

interface PaletteCommand {
	id: string;
	label: string;
	group: PaletteGroup;
	icon: ReactNode;
	hint?: string;
	keywords?: string;
	run: () => void;
}

const GROUP_ORDER: PaletteGroup[] = [
	'Actions',
	'Go to',
	'Recipes',
	'Helios Factory',
	'Your builds',
];

const HELIOS_VIEWS: {
	path: string;
	label: string;
	keywords: string;
	icon: ReactNode;
}[] = [
	{
		path: '/helios/mission-control',
		label: 'Mission Control',
		keywords: 'overview dashboard status factory',
		icon: <GaugeIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/workspace',
		label: 'IDE Workspace',
		keywords: 'editor files code',
		icon: <CodeBlockIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/task-graph',
		label: 'Task Graph',
		keywords: 'dag tasks pipeline',
		icon: <GraphIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/agents',
		label: 'Agent Factory',
		keywords: 'agents harness runtime',
		icon: <RobotIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/teams',
		label: 'Teams',
		keywords: 'org roles people',
		icon: <UsersThreeIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/quality',
		label: 'Quality Center',
		keywords: 'review tests checks verification',
		icon: <CheckSquareOffsetIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/github',
		label: 'GitHub',
		keywords: 'git repos pull requests',
		icon: <GitBranchIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/intelligence',
		label: 'Intelligence Router',
		keywords: 'models providers routing llm',
		icon: <BrainIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/compute',
		label: 'Compute Manager',
		keywords: 'sandbox workers compute',
		icon: <CpuIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/deployments',
		label: 'Deployments',
		keywords: 'deploy release preview ship',
		icon: <RocketLaunchIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/free-tier',
		label: 'Free-Tier Control',
		keywords: 'quota budget cost policy kill switch',
		icon: <ShieldCheckIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/integrations',
		label: 'MCP Integrations',
		keywords: 'mcp tools servers plugins',
		icon: <PlugsConnectedIcon className="size-4" weight="duotone" />,
	},
	{
		path: '/helios/settings',
		label: 'Factory Settings & Audit',
		keywords: 'config secrets audit log',
		icon: <GearSixIcon className="size-4" weight="duotone" />,
	},
];

interface CommandPaletteContextValue {
	open: (initialQuery?: string, invoker?: HTMLElement) => void;
	close: () => void;
	toggle: () => void;
}

const CommandPaletteContext = createContext<CommandPaletteContextValue>({
	open: () => {},
	close: () => {},
	toggle: () => {},
});

/** Open or close the command palette from anywhere inside the app shell. */
export function useCommandPalette() {
	return useContext(CommandPaletteContext);
}

function matchesQuery(command: PaletteCommand, query: string) {
	const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return true;
	const haystack =
		`${command.label} ${command.keywords ?? ''} ${command.group}`.toLowerCase();
	return tokens.every((token) => haystack.includes(token));
}

export function CommandPaletteProvider({ children }: { children?: ReactNode }) {
	const navigate = useNavigate();
	const { user } = useAuth();
	const { resolvedTheme, setTheme } = useTheme();
	const { apps } = useRecentApps();

	const [isOpen, setIsOpen] = useState(false);
	const [query, setQuery] = useState('');
	const [activeIndex, setActiveIndex] = useState(0);
	const listId = useId();
	const listRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const invokerRef = useRef<HTMLElement | null>(null);

	const open = useCallback((initialQuery = '', invoker?: HTMLElement) => {
		if (!isOpen) {
			const focused = document.activeElement;
			invokerRef.current = invoker ?? (focused instanceof HTMLElement ? focused : null);
		}
		setQuery(initialQuery);
		setActiveIndex(0);
		setIsOpen(true);
	}, [isOpen]);

	const close = useCallback(() => setIsOpen(false), []);

	const toggle = useCallback(() => {
		if (isOpen) close();
		else open();
	}, [close, isOpen, open]);

	const go = useCallback(
		(path: string) => {
			close();
			navigate(path);
		},
		[close, navigate],
	);

	const commands = useMemo<PaletteCommand[]>(() => {
		const items: PaletteCommand[] = [
			{
				id: 'action-new-build',
				label: 'Start a new build',
				group: 'Actions',
				hint: 'Home',
				keywords: 'create prompt new app generate',
				icon: <PlusIcon className="size-4" weight="bold" />,
				run: () => go('/'),
			},
			{
				id: 'action-theme',
				label:
					resolvedTheme === 'dark'
						? 'Switch to light mode'
						: 'Switch to dark mode',
				group: 'Actions',
				keywords: 'theme appearance mode contrast',
				icon:
					resolvedTheme === 'dark' ? (
						<Sun className="size-4" />
					) : (
						<Moon className="size-4" />
					),
				run: () => {
					setTheme(resolvedTheme === 'dark' ? 'light' : 'dark');
					close();
				},
			},
			{
				id: 'nav-discover',
				label: 'Discover community builds',
				group: 'Go to',
				keywords: 'explore gallery public',
				icon: <CompassIcon className="size-4" weight="duotone" />,
				run: () => go('/discover'),
			},
			{
				id: 'nav-builds',
				label: 'My builds',
				group: 'Go to',
				keywords: 'apps library all projects',
				icon: <CodeBlockIcon className="size-4" weight="duotone" />,
				run: () => go('/apps'),
			},
			{
				id: 'nav-settings',
				label: 'Settings',
				group: 'Go to',
				keywords: 'configuration providers keys gateway',
				icon: <GearSixIcon className="size-4" weight="duotone" />,
				run: () => go('/settings'),
			},
		];

		if (user) {
			items.push({
				id: 'nav-profile',
				label: 'Profile',
				group: 'Go to',
				keywords: 'account me usage',
				icon: <UserIcon className="size-4" weight="duotone" />,
				run: () => go('/profile'),
			});
		}

		for (const recipe of PROMPT_RECIPES) {
			items.push({
				id: `recipe-${recipe.label}`,
				label: recipe.label,
				group: 'Recipes',
				hint: 'Prompt',
				keywords: 'recipe template starter prompt workflow',
				icon: recipe.icon,
				run: () =>
					go(`/?prompt=${encodeURIComponent(recipe.prompt)}`),
			});
		}

		for (const view of HELIOS_VIEWS) {
			items.push({
				id: `helios-${view.path}`,
				label: view.label,
				group: 'Helios Factory',
				keywords: view.keywords,
				icon: view.icon,
				run: () => go(view.path),
			});
		}

		for (const app of apps) {
			items.push({
				id: `app-${app.id}`,
				label: app.title,
				group: 'Your builds',
				hint: 'Chat',
				keywords: 'build app project',
				icon: <CodeBlockIcon className="size-4" weight="duotone" />,
				run: () => go(`/chat/${app.id}`),
			});
		}

		return items;
	}, [apps, close, go, resolvedTheme, setTheme, user]);

	const grouped = useMemo(() => {
		const results = commands.filter((command) => matchesQuery(command, query));
		return GROUP_ORDER.map((group) => ({
			group,
			items: results.filter((command) => command.group === group),
		})).filter((entry) => entry.items.length > 0);
	}, [commands, query]);

	const flat = useMemo(
		() => grouped.flatMap((entry) => entry.items),
		[grouped],
	);

	const selectedIndex = activeIndex < flat.length ? activeIndex : 0;
	const activeCommand = flat[selectedIndex];
	const optionId = (command: PaletteCommand) => `${listId}-${encodeURIComponent(command.id)}`;

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (
				(event.metaKey || event.ctrlKey) &&
				event.key.toLowerCase() === 'k'
			) {
				event.preventDefault();
				toggle();
			}
		};

		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [toggle]);

	useEffect(() => {
		if (!isOpen) return;
		const node = listRef.current?.querySelector<HTMLElement>(
			`[data-index="${selectedIndex}"]`,
		);
		node?.scrollIntoView({ block: 'nearest' });
	}, [activeCommand, isOpen, selectedIndex]);

	const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
		if (flat.length === 0) return;
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			setActiveIndex((selectedIndex + 1) % flat.length);
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			setActiveIndex((selectedIndex - 1 + flat.length) % flat.length);
		} else if (event.key === 'Enter') {
			event.preventDefault();
			activeCommand?.run();
		}
	};

	return (
		<CommandPaletteContext.Provider value={{ open, close, toggle }}>
			{children}
			<Dialog.Root open={isOpen} onOpenChange={setIsOpen}>
				<Dialog.Portal>
					<Dialog.Overlay className="fixed inset-0 z-[80] bg-black/45 backdrop-blur-[2px]" />
					<Dialog.Content
						aria-describedby={undefined}
						onOpenAutoFocus={(event) => {
							event.preventDefault();
							inputRef.current?.focus();
						}}
						onCloseAutoFocus={(event) => {
							event.preventDefault();
							invokerRef.current?.focus({ preventScroll: true });
						}}
						className="fixed left-1/2 top-[10vh] z-[80] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 overflow-hidden rounded-2xl border border-kumo-line bg-kumo-base shadow-2xl"
					>
						<Dialog.Title className="sr-only">Command palette</Dialog.Title>
						<div className="flex items-center gap-2.5 border-b border-kumo-line px-3.5 py-3">
							<MagnifyingGlassIcon className="size-4 shrink-0 text-kumo-subtle" />
							<input
								ref={inputRef}
								value={query}
								onChange={(event) => {
									setQuery(event.target.value);
									setActiveIndex(0);
								}}
								onKeyDown={handleInputKeyDown}
								placeholder="Jump to a build, a factory view, or an action…"
								role="combobox"
								aria-label="Search commands"
								aria-autocomplete="list"
								aria-expanded={flat.length > 0}
								aria-controls={listId}
								aria-activedescendant={activeCommand ? optionId(activeCommand) : undefined}
								className="min-w-0 flex-1 bg-transparent text-sm text-kumo-default outline-none placeholder:text-kumo-subtle"
							/>
							<Dialog.Close
								className="helios-kbd transition-colors hover:text-kumo-strong"
								aria-label="Close command palette"
							>
								esc
							</Dialog.Close>
						</div>

						{grouped.length === 0 && (
							<p role="status" className="px-3 py-6 text-center text-xs text-kumo-subtle">
								No commands match “{query}”.
							</p>
						)}
						<div
							ref={listRef}
							id={listId}
							role="listbox"
							aria-label="Commands"
							tabIndex={-1}
							hidden={grouped.length === 0}
							className="max-h-[52vh] overflow-y-auto px-1.5 py-2"
						>
							{grouped.map(({ group, items }) => {
								const labelId = `${listId}-group-${GROUP_ORDER.indexOf(group)}`;
								return (
									<div key={group} role="group" aria-labelledby={labelId} className="mb-1.5 last:mb-0">
										<p id={labelId} className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-kumo-subtle">
											{group}
										</p>
										{items.map((item) => {
											const index = flat.indexOf(item);
											const isActive = index === selectedIndex;
											return (
												<div
													key={item.id}
													id={optionId(item)}
													role="option"
													aria-selected={isActive}
													data-index={index}
													onMouseEnter={() =>
														setActiveIndex(index)
													}
													onClick={item.run}
													className={cn(
														'flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors',
														isActive
															? 'bg-brand/10 text-kumo-strong'
															: 'text-kumo-default hover:bg-kumo-elevated',
													)}
												>
													<span
														className={cn(
															'flex size-6 shrink-0 items-center justify-center rounded-md',
															isActive
																? 'bg-brand/15 text-brand'
																: 'bg-kumo-elevated text-kumo-subtle',
														)}
													>
														{item.icon}
													</span>
													<span className="min-w-0 flex-1 truncate">
														{item.label}
													</span>
													{item.hint ? (
														<span className="shrink-0 text-[10px] uppercase tracking-wide text-kumo-subtle">
															{item.hint}
														</span>
													) : null}
													{isActive ? (
														<ArrowRightIcon className="size-3.5 shrink-0 text-brand" />
													) : null}
												</div>
											);
										})}
									</div>
								);
							})}
						</div>

						<div className="flex items-center justify-between gap-3 border-t border-kumo-line bg-kumo-elevated/50 px-3.5 py-2">
							<span className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.14em] text-kumo-subtle">
								<HeliosMark
									rays={false}
									className="size-3.5 text-brand"
								/>
								Helios command palette
							</span>
							<span className="hidden items-center gap-1.5 text-[10px] text-kumo-subtle sm:flex">
								<span className="helios-kbd">↑</span>
								<span className="helios-kbd">↓</span>
								<span>navigate</span>
								<span className="helios-kbd">↵</span>
								<span>open</span>
							</span>
						</div>
					</Dialog.Content>
				</Dialog.Portal>
			</Dialog.Root>
		</CommandPaletteContext.Provider>
	);
}

/** Header affordance so the palette is discoverable without knowing the shortcut. */
export function CommandTrigger({ className }: { className?: string }) {
	const { open } = useCommandPalette();

	return (
		<button
			type="button"
			onClick={(event) => open(undefined, event.currentTarget)}
			title="Command palette (⌘K)"
			aria-label="Open command palette"
			aria-haspopup="dialog"
			className={cn(
				'inline-flex size-11 shrink-0 items-center justify-center gap-2 rounded-lg border border-kumo-line bg-kumo-base text-xs text-kumo-subtle transition-colors hover:border-brand/40 hover:text-kumo-default sm:h-8 sm:w-auto sm:px-2.5',
				className,
			)}
		>
			<MagnifyingGlassIcon className="size-3.5" />
			<span className="hidden md:inline">Jump to…</span>
			<span className="hidden sm:inline-flex"><span className="helios-kbd">⌘K</span></span>
		</button>
	);
}
