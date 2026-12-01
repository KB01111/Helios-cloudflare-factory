import React, { useState } from 'react';
import {
	ArrowSquareOutIcon,
	GitBranchIcon,
	GitCommitIcon,
	GitPullRequestIcon,
	PlayCircleIcon,
	PlusIcon,
	ShieldCheckIcon,
	WarningCircleIcon,
} from '@phosphor-icons/react';
import { useCreateGitHubPr, useGitHubStatus } from '@/hooks/use-helios';
import {
	ApiErrorBanner,
	EmptyState,
	HeliosButton,
	HeliosModal,
	PageHeader,
	SectionCard,
	StatusBadge,
} from '@/components/helios/HeliosPrimitives';

export function GitHubView() {
	const githubQuery = useGitHubStatus();
	const createPr = useCreateGitHubPr();

	const data = githubQuery.data;
	const repos = data?.repositories ?? [];
	const branches = data?.branches ?? [];
	const commits = data?.commits ?? [];
	const pullRequests = data?.pullRequests ?? [];
	const issues = data?.issues ?? [];
	const workflowRuns = data?.workflowRuns ?? [];

	const [prModalOpen, setPrModalOpen] = useState(false);
	const [repoFullName, setRepoFullName] = useState('');
	const [prTitle, setPrTitle] = useState('');
	const [prHead, setPrHead] = useState('helios/task-branch');
	const [prBase, setPrBase] = useState('main');
	const [prBody, setPrBody] = useState('');

	const handleCreatePr = (e: React.FormEvent) => {
		e.preventDefault();
		const targetRepo = repoFullName || repos[0]?.fullName;
		if (!targetRepo || !prTitle.trim() || !prHead.trim()) return;
		createPr.mutate(
			{
				repoFullName: targetRepo,
				title: prTitle.trim(),
				headBranch: prHead.trim(),
				baseBranch: prBase.trim() || 'main',
				body: prBody.trim(),
			},
			{
				onSuccess: () => {
					setPrTitle('');
					setPrBody('');
					setPrModalOpen(false);
				},
			},
		);
	};

	return (
		<div className="mx-auto max-w-7xl space-y-5">
			<PageHeader
				title="GitHub Engineering Operations"
				subtitle="Manage connected repositories, isolated helios/* task branches, commits, issues, pull requests, and zero-cost Ubuntu GitHub Actions CI runs."
				badge={
					<StatusBadge
						tone={
							data?.protectedBranchGuardEnabled ?? true ? 'success' : 'danger'
						}
						icon={<ShieldCheckIcon className="size-3" weight="fill" />}
					>
						Protected-Branch Guard:{' '}
						{data?.protectedBranchGuardEnabled ?? true ? 'ENFORCED' : 'OFF'}
					</StatusBadge>
				}
				actions={
					<HeliosButton
						variant="primary"
						onClick={() => setPrModalOpen(true)}
						icon={<PlusIcon className="size-3.5" weight="bold" />}
					>
						Open Pull Request
					</HeliosButton>
				}
			/>

			<ApiErrorBanner
				error={githubQuery.error}
				onRetry={() => void githubQuery.refetch()}
			/>

			{/* Connection Status Banner */}
			<div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-kumo-line bg-kumo-base px-4 py-3 text-xs">
				<div className="flex flex-wrap items-center gap-2.5">
					<StatusBadge tone={data?.connected ? 'success' : 'neutral'}>
						{data?.connected
							? `Connected (${data.authMode})`
							: 'GitHub Not Configured'}
					</StatusBadge>
					<span className="text-kumo-subtle">
						Direct pushes to <code className="font-mono">main</code>/
						<code className="font-mono">master</code> and force-pushes are blocked.
						Agents operate exclusively on{' '}
						<code className="font-mono">{data?.taskBranchPrefix ?? 'helios/'}*</code>{' '}
						branches.
					</span>
				</div>
			</div>

			<div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
				{/* Repositories & Branches */}
				<SectionCard
					title="Repositories & Isolated Task Branches"
					className="lg:col-span-5"
				>
					{repos.length === 0 && branches.length === 0 ? (
						<EmptyState
							compact
							icon={<GitBranchIcon className="size-4" />}
							title="No GitHub repositories connected"
							description="Configure GITHUB_APP_PRIVATE_KEY or a fine-grained PAT on the server to link repositories and inspect isolated helios/* branches."
						/>
					) : (
						<div className="space-y-4">
							<div className="space-y-2">
								{repos.map((repo) => (
									<div
										key={repo.fullName}
										className="flex items-center justify-between gap-2 rounded-lg border border-kumo-line bg-kumo-canvas/50 p-2.5 text-xs"
									>
										<div className="min-w-0">
											<a
												href={repo.htmlUrl}
												target="_blank"
												rel="noreferrer"
												className="inline-flex items-center gap-1 font-mono font-semibold text-kumo-strong hover:text-orange-500"
											>
												{repo.fullName}
												<ArrowSquareOutIcon className="size-3" />
											</a>
											<div className="text-[11px] text-kumo-subtle">
												Default: {repo.defaultBranch} · {repo.visibility}
											</div>
										</div>
										<StatusBadge tone="neutral">{repo.visibility}</StatusBadge>
									</div>
								))}
							</div>

							{branches.length > 0 ? (
								<div className="space-y-1.5">
									<div className="text-[10px] font-semibold uppercase tracking-wider text-kumo-subtle">
										Branches
									</div>
									{branches.map((b) => (
										<div
											key={b.name}
											className="flex items-center justify-between rounded-md border border-kumo-line px-2.5 py-1.5 font-mono text-[11px]"
										>
											<span className="truncate text-kumo-strong">{b.name}</span>
											<div className="flex items-center gap-1.5">
												<span className="text-kumo-subtle">
													{b.sha.slice(0, 7)}
												</span>
												{b.protected ? (
													<StatusBadge tone="success">Protected</StatusBadge>
												) : (
													<StatusBadge tone="info">Task Branch</StatusBadge>
												)}
											</div>
										</div>
									))}
								</div>
							) : null}
						</div>
					)}
				</SectionCard>

				{/* Pull Requests & CI Workflow Runs */}
				<div className="space-y-5 lg:col-span-7">
					<SectionCard title="Pull Requests">
						{pullRequests.length === 0 ? (
							<EmptyState
								compact
								icon={<GitPullRequestIcon className="size-4" />}
								title="No pull requests"
								description="Pull requests opened from isolated task branches with verification evidence will appear here."
							/>
						) : (
							<div className="space-y-2.5">
								{pullRequests.map((pr) => (
									<div
										key={pr.number}
										className="rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 text-xs space-y-1"
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<a
												href={pr.htmlUrl}
												target="_blank"
												rel="noreferrer"
												className="inline-flex items-center gap-1 font-semibold text-kumo-strong hover:text-orange-500"
											>
												#{pr.number} {pr.title}
												<ArrowSquareOutIcon className="size-3" />
											</a>
											<StatusBadge
												tone={
													pr.state === 'merged'
														? 'success'
														: pr.state === 'open'
															? 'info'
															: 'neutral'
												}
											>
												{pr.state}
											</StatusBadge>
										</div>
										<div className="font-mono text-[11px] text-kumo-subtle">
											{pr.headBranch} → {pr.baseBranch} · by {pr.authorLogin}
										</div>
									</div>
								))}
							</div>
						)}
					</SectionCard>

					<SectionCard title="GitHub Actions CI Workflow Runs">
						{workflowRuns.length === 0 ? (
							<EmptyState
								compact
								icon={<PlayCircleIcon className="size-4" />}
								title="No CI workflow runs"
								description="Ubuntu 1x zero-cost CI runs triggered by Helios task branches appear here."
							/>
						) : (
							<div className="space-y-2">
								{workflowRuns.map((run) => (
									<div
										key={run.id}
										className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-kumo-line bg-kumo-canvas/50 px-3 py-2 text-xs"
									>
										<div>
											<a
												href={run.htmlUrl}
												target="_blank"
												rel="noreferrer"
												className="font-medium text-kumo-strong hover:text-orange-500"
											>
												{run.name}
											</a>
											<div className="font-mono text-[10px] text-kumo-subtle">
												{run.headBranch} · {run.runnerOs ?? 'ubuntu'} (
												{run.billedMinutesMultiplier ?? 1}x)
											</div>
										</div>
										<StatusBadge
											tone={
												run.conclusion === 'success'
													? 'success'
													: run.conclusion === 'failure'
														? 'danger'
														: 'info'
											}
										>
											{run.conclusion ?? run.status}
										</StatusBadge>
									</div>
								))}
							</div>
						)}
					</SectionCard>
				</div>
			</div>

			{/* Commits & Issues */}
			<div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
				<SectionCard title="Recent Commits">
					{commits.length === 0 ? (
						<EmptyState
							compact
							icon={<GitCommitIcon className="size-4" />}
							title="No recent commits"
							description="Verified commits authored by Helios agents on task branches are tracked here."
						/>
					) : (
						<div className="space-y-2">
							{commits.map((c) => (
								<div
									key={c.sha}
									className="rounded-lg border border-kumo-line px-3 py-2 text-xs"
								>
									<div className="flex items-center justify-between gap-2">
										<span className="font-medium text-kumo-strong">
											{c.message}
										</span>
										<span className="font-mono text-[10px] text-kumo-subtle">
											{c.sha.slice(0, 7)}
										</span>
									</div>
									<div className="mt-0.5 text-[11px] text-kumo-subtle">
										{c.authorName} · +{c.addedFiles.length} / ~
										{c.modifiedFiles.length} files
									</div>
								</div>
							))}
						</div>
					)}
				</SectionCard>

				<SectionCard title="Tracked Issues">
					{issues.length === 0 ? (
						<EmptyState
							compact
							icon={<WarningCircleIcon className="size-4" />}
							title="No tracked issues"
							description="Repository issues synced via HMAC-verified GitHub webhooks appear here."
						/>
					) : (
						<div className="space-y-2">
							{issues.map((issue) => (
								<div
									key={issue.number}
									className="flex items-start justify-between gap-2 rounded-lg border border-kumo-line px-3 py-2 text-xs"
								>
									<div>
										<a
											href={issue.htmlUrl}
											target="_blank"
											rel="noreferrer"
											className="font-medium text-kumo-strong hover:text-orange-500"
										>
											#{issue.number} {issue.title}
										</a>
										<div className="mt-0.5 text-[11px] text-kumo-subtle">
											by {issue.authorLogin}
										</div>
									</div>
									<StatusBadge tone={issue.state === 'open' ? 'info' : 'neutral'}>
										{issue.state}
									</StatusBadge>
								</div>
							))}
						</div>
					)}
				</SectionCard>
			</div>

			{/* Open PR Modal */}
			<HeliosModal
				open={prModalOpen}
				onClose={() => setPrModalOpen(false)}
				title="Open Pull Request from Isolated Task Branch"
				description="Never targets protected branches directly for force-pushes; creates a reviewable PR."
			>
				<form onSubmit={handleCreatePr} className="space-y-4">
					<div className="space-y-1">
						<label className="text-xs font-medium text-kumo-strong">
							Repository (owner/repo)
						</label>
						<input
							type="text"
							required
							value={repoFullName || repos[0]?.fullName || ''}
							onChange={(e) => setRepoFullName(e.target.value)}
							placeholder="owner/repository"
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 font-mono text-xs text-kumo-strong"
						/>
					</div>
					<div className="space-y-1">
						<label className="text-xs font-medium text-kumo-strong">
							Pull Request Title
						</label>
						<input
							type="text"
							required
							value={prTitle}
							onChange={(e) => setPrTitle(e.target.value)}
							placeholder="[Helios] Implement verified feature"
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
						/>
					</div>
					<div className="grid grid-cols-2 gap-3">
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Head Task Branch
							</label>
							<input
								type="text"
								required
								value={prHead}
								onChange={(e) => setPrHead(e.target.value)}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 font-mono text-xs text-kumo-strong"
							/>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Base Branch
							</label>
							<input
								type="text"
								required
								value={prBase}
								onChange={(e) => setPrBase(e.target.value)}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 font-mono text-xs text-kumo-strong"
							/>
						</div>
					</div>
					<div className="space-y-1">
						<label className="text-xs font-medium text-kumo-strong">
							Description & Verification Summary
						</label>
						<textarea
							rows={3}
							value={prBody}
							onChange={(e) => setPrBody(e.target.value)}
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 text-xs text-kumo-strong"
						/>
					</div>
					<div className="flex justify-end gap-2 pt-2">
						<HeliosButton
							variant="secondary"
							onClick={() => setPrModalOpen(false)}
						>
							Cancel
						</HeliosButton>
						<HeliosButton
							type="submit"
							variant="primary"
							disabled={createPr.isPending}
						>
							{createPr.isPending ? 'Creating PR…' : 'Create Pull Request'}
						</HeliosButton>
					</div>
				</form>
			</HeliosModal>
		</div>
	);
}
