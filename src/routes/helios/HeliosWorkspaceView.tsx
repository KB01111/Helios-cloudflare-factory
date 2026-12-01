import React, { useMemo, useState } from 'react';
import { Link } from 'react-router';
import {
	ArrowSquareOutIcon,
	BrowserIcon,
	ChatCenteredTextIcon,
	CodeIcon,
	FileCodeIcon,
	FolderSimpleIcon,
	GitBranchIcon,
	GitDiffIcon,
	PaperPlaneTiltIcon,
	PlayIcon,
	ShieldCheckIcon,
	TerminalWindowIcon,
} from '@phosphor-icons/react';
import { cn } from '@cloudflare/kumo';
import type { PreviewTier } from 'shared/helios';
import {
	MonacoDiffEditor,
	MonacoEditor,
} from '@/components/monaco-editor/lazy-monaco-editor';
import {
	useCreateHeliosTask,
	useCreatePreview,
	useGitHubStatus,
	useHeliosProjects,
	useHeliosTasks,
	usePreviews,
} from '@/hooks/use-helios';
import {
	EmptyState,
	HeliosButton,
	StatusBadge,
} from '@/components/helios/HeliosPrimitives';

interface WorkspaceFileNode {
	path: string;
	language: string;
	content: string;
	originalContent: string;
}

const PREVIEW_TIERS: Array<{
	id: PreviewTier;
	label: string;
	isolation: string;
	cost: string;
}> = [
	{
		id: 'tier1_browser',
		label: 'Tier 1: Browser Sandbox',
		isolation: 'iframe sandbox="allow-scripts" (no same-origin access)',
		cost: '$0 client-side',
	},
	{
		id: 'tier2_modal_dev',
		label: 'Tier 2: Modal Dev Server',
		isolation: 'Ephemeral Linux container ($0 spend cap)',
		cost: '$0 ($30/mo credit)',
	},
	{
		id: 'tier3_ci_static',
		label: 'Tier 3: CI Static Bundle',
		isolation: 'GitHub Actions build artifact preview',
		cost: '$0 free CI',
	},
	{
		id: 'tier4_free_worker',
		label: 'Tier 4: Free Workers Preview',
		isolation: 'Cloudflare Workers Free workers.dev',
		cost: '$0 free tier',
	},
];

const WORKSPACE_STARTER_FILES: WorkspaceFileNode[] = [
	{
		path: 'src/index.ts',
		language: 'typescript',
		originalContent:
			'// Workspace template — select a Helios project or connect a GitHub branch.\nexport function healthCheck() {\n  return { ok: true, mode: "FREE_ONLY" };\n}\n',
		content:
			'// Workspace template — select a Helios project or connect a GitHub branch.\nexport function healthCheck() {\n  return {\n    ok: true,\n    mode: "FREE_ONLY",\n    maxOutOfPocketUsd: 0,\n  };\n}\n',
	},
	{
		path: 'wrangler.free.jsonc',
		language: 'json',
		originalContent:
			'{\n  "name": "helios-app-free",\n  "compatibility_date": "2026-12-01",\n  "vars": {\n    "FREE_ONLY": "true"\n  }\n}\n',
		content:
			'{\n  "name": "helios-app-free",\n  "compatibility_date": "2026-12-01",\n  "vars": {\n    "FREE_ONLY": "true",\n    "ALLOW_PAID_MODELS": "false",\n    "MAX_OUT_OF_POCKET_SPEND_USD": "0"\n  }\n}\n',
	},
	{
		path: 'README.md',
		language: 'markdown',
		originalContent: '# Helios Workspace\n\nZero-cost autonomous software factory workspace.\n',
		content:
			'# Helios Workspace\n\nZero-cost autonomous software factory workspace.\n\n- Sandboxed preview isolation: `sandbox="allow-scripts"`\n- Paid infrastructure bindings: hard-blocked by preflight\n',
	},
];

export function HeliosWorkspaceView() {
	const projectsQuery = useHeliosProjects();
	const previewsQuery = usePreviews();
	const githubQuery = useGitHubStatus();
	const createTask = useCreateHeliosTask();
	const createPreview = useCreatePreview();

	const projects = projectsQuery.data?.projects ?? [];
	const [selectedProjectId, setSelectedProjectId] = useState<string>('');
	const activeProject =
		projects.find((p) => p.id === selectedProjectId) ?? projects[0];

	const tasksQuery = useHeliosTasks(activeProject?.id);
	const tasks = tasksQuery.data?.tasks ?? [];

	const [selectedFilePath, setSelectedFilePath] = useState<string>(
		WORKSPACE_STARTER_FILES[0].path,
	);
	const [centerMode, setCenterMode] = useState<'editor' | 'diff'>('editor');
	const [rightTab, setRightTab] = useState<'preview' | 'chat'>('preview');
	const [bottomTab, setBottomTab] = useState<'terminal' | 'logs' | 'git'>('terminal');
	const [selectedTier, setSelectedTier] = useState<PreviewTier>('tier1_browser');
	const [promptText, setPromptText] = useState('');

	const activeFile = useMemo(
		() =>
			WORKSPACE_STARTER_FILES.find((f) => f.path === selectedFilePath) ??
			WORKSPACE_STARTER_FILES[0],
		[selectedFilePath],
	);

	const activeTierMeta =
		PREVIEW_TIERS.find((t) => t.id === selectedTier) ?? PREVIEW_TIERS[0];

	const matchingPreview = (previewsQuery.data?.previews ?? []).find(
		(p) =>
			(!activeProject || p.projectId === activeProject.id) &&
			p.tier === selectedTier &&
			p.status === 'live',
	);

	const sandboxSrcDoc = useMemo(() => {
		const title = activeProject?.name ?? 'Helios Sandboxed Preview';
		return `<!doctype html><html><head><meta charset="utf-8" /><style>body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#0f172a;color:#e2e8f0}code{background:#1e293b;padding:2px 6px;border-radius:4px;font-size:12px}.card{border:1px solid #334155;border-radius:10px;padding:16px;background:#111827}</style></head><body><div class="card"><h3 style="margin:0 0 8px 0;font-size:15px;">${title.replace(/[<>&"]/g, '')}</h3><p style="margin:0;font-size:12px;color:#94a3b8;">Tier 1 Browser Preview running inside strict <code>sandbox="allow-scripts"</code> isolation. Start a project build or Tier 2–4 preview to load live output.</p></div></body></html>`;
	}, [activeProject?.name]);

	const handleSendPrompt = (e: React.FormEvent) => {
		e.preventDefault();
		if (!activeProject || !promptText.trim()) return;
		createTask.mutate(
			{
				projectId: activeProject.id,
				input: {
					title: promptText.trim().slice(0, 120),
					description: promptText.trim(),
					sdlcStage: 'implementation',
					priority: 80,
				},
			},
			{
				onSuccess: () => setPromptText(''),
			},
		);
	};

	const handleLaunchPreview = () => {
		if (!activeProject) return;
		createPreview.mutate({
			projectId: activeProject.id,
			tier: selectedTier,
		});
	};

	return (
		<div className="flex h-full min-h-0 flex-col bg-kumo-canvas">
			{/* Compact IDE Toolbar */}
			<div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-line bg-kumo-base px-3 py-2">
				<div className="flex flex-wrap items-center gap-2">
					<select
						aria-label="Select Helios workspace project"
						value={activeProject?.id ?? ''}
						onChange={(e) => setSelectedProjectId(e.target.value)}
						className="h-7 rounded-md border border-kumo-line bg-kumo-canvas px-2 text-xs font-medium text-kumo-strong"
					>
						{projects.length === 0 ? (
							<option value="">No project selected</option>
						) : (
							projects.map((p) => (
								<option key={p.id} value={p.id}>
									{p.name} ({p.projectType})
								</option>
							))
						)}
					</select>
					<StatusBadge tone="neutral" icon={<GitBranchIcon className="size-3" />}>
						{activeProject?.defaultBranch ?? 'main'}
					</StatusBadge>
					<div className="inline-flex rounded-md border border-kumo-line bg-kumo-canvas p-0.5">
						<button
							type="button"
							onClick={() => setCenterMode('editor')}
							className={cn(
								'inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium',
								centerMode === 'editor'
									? 'bg-kumo-base text-kumo-strong shadow-2xs'
									: 'text-kumo-subtle hover:text-kumo-strong',
							)}
						>
							<CodeIcon className="size-3" />
							Editor
						</button>
						<button
							type="button"
							onClick={() => setCenterMode('diff')}
							className={cn(
								'inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium',
								centerMode === 'diff'
									? 'bg-kumo-base text-kumo-strong shadow-2xs'
									: 'text-kumo-subtle hover:text-kumo-strong',
							)}
						>
							<GitDiffIcon className="size-3" />
							Diff
						</button>
					</div>
				</div>

				<div className="flex items-center gap-2">
					<Link
						to={
							activeProject?.vibeAppId
								? `/chat/${activeProject.vibeAppId}`
								: '/'
						}
						className="inline-flex h-7 items-center gap-1.5 rounded-md border border-kumo-line bg-kumo-canvas px-2.5 text-[11px] font-medium text-kumo-strong hover:bg-kumo-elevated"
					>
						<ArrowSquareOutIcon className="size-3.5" />
						{activeProject?.vibeAppId
							? 'Open in VibeSDK Chat'
							: 'Open VibeSDK Builder'}
					</Link>
				</div>
			</div>

			{/* Main 3-Column IDE Workspace */}
			<div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-12">
				{/* Left File Explorer */}
				<aside className="flex min-h-0 flex-col border-b border-kumo-line bg-kumo-base lg:col-span-2 lg:border-r lg:border-b-0">
					<div className="flex items-center justify-between border-b border-kumo-line px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-kumo-subtle">
						<span className="flex items-center gap-1.5">
							<FolderSimpleIcon className="size-3.5" />
							Explorer
						</span>
						<span className="font-mono">{WORKSPACE_STARTER_FILES.length}</span>
					</div>
					<div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
						{WORKSPACE_STARTER_FILES.map((file) => (
							<button
								key={file.path}
								type="button"
								onClick={() => setSelectedFilePath(file.path)}
								className={cn(
									'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-[11px] transition-colors',
									file.path === activeFile.path
										? 'bg-orange-500/12 text-orange-600 dark:text-orange-300'
										: 'text-kumo-subtle hover:bg-kumo-elevated hover:text-kumo-strong',
								)}
							>
								<FileCodeIcon className="size-3.5 shrink-0" />
								<span className="truncate">{file.path}</span>
							</button>
						))}
					</div>
					<div className="border-t border-kumo-line p-2.5 text-[10px] text-kumo-subtle">
						{activeProject
							? `Project: ${activeProject.name}`
							: 'Select or create a project in Mission Control to sync live repository files.'}
					</div>
				</aside>

				{/* Center Editor + Bottom Terminal/Logs/Git */}
				<div className="flex min-h-0 flex-col border-b border-kumo-line lg:col-span-6 lg:border-r lg:border-b-0">
					{/* Editor File Tab */}
					<div className="flex h-8 shrink-0 items-center justify-between border-b border-kumo-line bg-kumo-base px-3 text-[11px]">
						<span className="font-mono font-medium text-kumo-strong">
							{activeFile.path}
						</span>
						<span className="font-mono text-[10px] text-kumo-subtle">
							Monaco · {activeFile.language}
						</span>
					</div>

					{/* Monaco Code or Diff Editor */}
					<div className="relative min-h-[280px] flex-1 overflow-hidden bg-kumo-base">
						{centerMode === 'editor' ? (
							<MonacoEditor
								className="h-full w-full"
								path={activeFile.path}
								enableTypeScriptFeatures={false}
								createOptions={{
									value: activeFile.content,
									language: activeFile.language,
									readOnly: false,
									minimap: { enabled: false },
									fontSize: 12,
								}}
							/>
						) : (
							<MonacoDiffEditor
								className="h-full w-full"
								path={activeFile.path}
								originalValue={activeFile.originalContent}
								modifiedValue={activeFile.content}
								language={activeFile.language}
								renderSideBySide
							/>
						)}
					</div>

					{/* Bottom Panel: Terminal / Logs / Git Controls */}
					<div className="flex h-44 shrink-0 flex-col border-t border-kumo-line bg-kumo-base">
						<div className="flex items-center justify-between border-b border-kumo-line px-2 py-1">
							<div className="flex items-center gap-1">
								{(
									[
										{ id: 'terminal', label: 'Terminal', icon: TerminalWindowIcon },
										{ id: 'logs', label: 'Agent Logs', icon: CodeIcon },
										{ id: 'git', label: 'Git Controls', icon: GitBranchIcon },
									] as const
								).map((tab) => {
									const Icon = tab.icon;
									return (
										<button
											key={tab.id}
											type="button"
											onClick={() => setBottomTab(tab.id)}
											className={cn(
												'inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium',
												bottomTab === tab.id
													? 'bg-kumo-elevated text-kumo-strong'
													: 'text-kumo-subtle hover:text-kumo-strong',
											)}
										>
											<Icon className="size-3" />
											{tab.label}
										</button>
									);
								})}
							</div>
							<span className="font-mono text-[10px] text-kumo-subtle">
								Sandboxed Execution · FREE_ONLY
							</span>
						</div>

						<div className="flex-1 overflow-y-auto p-3 font-mono text-[11px] text-kumo-subtle">
							{bottomTab === 'terminal' ? (
								<div className="space-y-1">
									<div className="text-emerald-600 dark:text-emerald-400">
										$ helios workspace status
									</div>
									<div>
										{activeProject
											? `Active workspace: ${activeProject.name} (${activeProject.projectType}) — stage: ${activeProject.currentStage}`
											: 'No active sandbox session attached. Provision a Modal Starter or WSL2 workspace in Compute Manager.'}
									</div>
									<div>
										Policy: FREE_ONLY=true | MAX_OUT_OF_POCKET_SPEND_USD=$0.00
									</div>
								</div>
							) : bottomTab === 'logs' ? (
								tasks.length === 0 ? (
									<div>No task execution logs yet for this workspace.</div>
								) : (
									<div className="space-y-1.5">
										{tasks.map((t) => (
											<div key={t.id} className="flex items-center justify-between gap-2">
												<span className="truncate text-kumo-strong">
													[{t.state}] {t.title}
												</span>
												<span>{t.sdlcStage}</span>
											</div>
										))}
									</div>
								)
							) : (
								<div className="space-y-2 font-sans">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<span className="text-xs text-kumo-strong">
											Protected Branch Guard:{' '}
											<strong>
												{githubQuery.data?.protectedBranchGuardEnabled ?? true
													? 'ENABLED (isolated task branches only)'
													: 'DISABLED'}
											</strong>
										</span>
										<Link
											to="/helios/github"
											className="text-xs text-orange-600 hover:underline dark:text-orange-400"
										>
											Manage PRs & Branches →
										</Link>
									</div>
									<p className="text-[11px] text-kumo-subtle">
										Helios agents commit exclusively to isolated{' '}
										<code className="font-mono">
											{githubQuery.data?.taskBranchPrefix ?? 'helios/'}*
										</code>{' '}
										branches and never force-push protected branches.
									</p>
								</div>
							)}
						</div>
					</div>
				</div>

				{/* Right Pane: Tiered Preview & AI Prompt Pane */}
				<div className="flex min-h-0 flex-col bg-kumo-base lg:col-span-4">
					<div className="flex items-center justify-between border-b border-kumo-line px-2 py-1.5">
						<div className="flex items-center gap-1">
							<button
								type="button"
								onClick={() => setRightTab('preview')}
								className={cn(
									'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium',
									rightTab === 'preview'
										? 'bg-kumo-elevated text-kumo-strong'
										: 'text-kumo-subtle hover:text-kumo-strong',
								)}
							>
								<BrowserIcon className="size-3.5" />
								Tiered Preview
							</button>
							<button
								type="button"
								onClick={() => setRightTab('chat')}
								className={cn(
									'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium',
									rightTab === 'chat'
										? 'bg-kumo-elevated text-kumo-strong'
										: 'text-kumo-subtle hover:text-kumo-strong',
								)}
							>
								<ChatCenteredTextIcon className="size-3.5" />
								AI Prompt
							</button>
						</div>
						<StatusBadge
							tone="success"
							icon={<ShieldCheckIcon className="size-3" weight="fill" />}
						>
							sandbox=&quot;allow-scripts&quot;
						</StatusBadge>
					</div>

					{rightTab === 'preview' ? (
						<div className="flex min-h-0 flex-1 flex-col">
							{/* Tier 1–4 Selector */}
							<div className="space-y-2 border-b border-kumo-line bg-kumo-canvas/60 p-2.5">
								<div className="flex items-center gap-2">
									<select
										aria-label="Preview tier selector"
										value={selectedTier}
										onChange={(e) =>
											setSelectedTier(e.target.value as PreviewTier)
										}
										className="h-7 flex-1 rounded-md border border-kumo-line bg-kumo-base px-2 text-xs text-kumo-strong"
									>
										{PREVIEW_TIERS.map((tier) => (
											<option key={tier.id} value={tier.id}>
												{tier.label} ({tier.cost})
											</option>
										))}
									</select>
									<HeliosButton
										size="xs"
										variant="primary"
										disabled={!activeProject || createPreview.isPending}
										onClick={handleLaunchPreview}
										icon={<PlayIcon className="size-3" weight="fill" />}
									>
										Start
									</HeliosButton>
								</div>
								<div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-kumo-subtle">
									<span>Isolation: {activeTierMeta.isolation}</span>
									<span className="font-mono text-emerald-600 dark:text-emerald-400">
										{activeTierMeta.cost}
									</span>
								</div>
							</div>

							{/* Sandboxed Preview Iframe */}
							<div className="relative min-h-[260px] flex-1 bg-slate-950">
								{matchingPreview?.url ? (
									<iframe
										title="Helios Sandboxed Preview"
										src={matchingPreview.url}
										sandbox="allow-scripts"
										className="h-full w-full border-0 bg-white"
									/>
								) : selectedTier === 'tier1_browser' ? (
									<iframe
										title="Helios Tier 1 Browser Preview"
										srcDoc={sandboxSrcDoc}
										sandbox="allow-scripts"
										className="h-full w-full border-0"
									/>
								) : (
									<div className="flex h-full items-center justify-center p-4 bg-kumo-canvas">
										<EmptyState
											compact
											icon={<BrowserIcon className="size-4" />}
											title={`No active ${activeTierMeta.label}`}
											description="Select a project and click Start to launch an isolated zero-cost preview session."
										/>
									</div>
								)}
							</div>
						</div>
					) : (
						<div className="flex min-h-0 flex-1 flex-col">
							<div className="flex-1 overflow-y-auto p-3 space-y-2.5">
								{tasks.length === 0 ? (
									<EmptyState
										compact
										icon={<ChatCenteredTextIcon className="size-4" />}
										title="Direct AI Engineering Prompt"
										description="Submit instructions to spin up Helios agents (Think / Pi Durable / OpenCode) using verified free-tier providers."
									/>
								) : (
									tasks.map((t) => (
										<div
											key={t.id}
											className="rounded-lg border border-kumo-line bg-kumo-canvas/60 p-2.5 text-xs space-y-1"
										>
											<div className="flex items-center justify-between gap-2">
												<span className="font-semibold text-kumo-strong">
													{t.title}
												</span>
												<span className="font-mono text-[10px] text-kumo-subtle">
													{t.state}
												</span>
											</div>
											{t.description ? (
												<p className="text-[11px] text-kumo-subtle">
													{t.description}
												</p>
											) : null}
										</div>
									))
								)}
							</div>
							<form
								onSubmit={handleSendPrompt}
								className="border-t border-kumo-line p-2.5 space-y-2"
							>
								<textarea
									rows={3}
									value={promptText}
									onChange={(e) => setPromptText(e.target.value)}
									placeholder={
										activeProject
											? `Instruct Helios engineers on ${activeProject.name}...`
											: 'Create a project in Mission Control to submit workspace tasks...'
									}
									className="w-full resize-none rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-2 text-xs text-kumo-strong focus:outline-none focus:ring-2 focus:ring-orange-500/40"
								/>
								<div className="flex items-center justify-between">
									<span className="text-[10px] text-kumo-subtle">
										Routed via Free Intelligence Router
									</span>
									<HeliosButton
										type="submit"
										size="xs"
										variant="primary"
										disabled={
											!activeProject ||
											!promptText.trim() ||
											createTask.isPending
										}
										icon={<PaperPlaneTiltIcon className="size-3" />}
									>
										Queue Task
									</HeliosButton>
								</div>
							</form>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
