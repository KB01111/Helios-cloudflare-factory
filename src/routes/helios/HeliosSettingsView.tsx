import React, { useState } from 'react';
import {
	CheckCircleIcon,
	ClockCounterClockwiseIcon,
	KeyIcon,
	LockKeyIcon,
	ShieldCheckIcon,
	UserCircleIcon,
	XCircleIcon,
} from '@phosphor-icons/react';
import {
	useHeliosAudit,
	useHeliosSettings,
	useUpdateHeliosSettings,
} from '@/hooks/use-helios';
import {
	ApiErrorBanner,
	EmptyState,
	HeliosButton,
	PageHeader,
	SectionCard,
	StatusBadge,
} from '@/components/helios/HeliosPrimitives';

export function HeliosSettingsView() {
	const settingsQuery = useHeliosSettings();
	const auditQuery = useHeliosAudit(50);
	const updateSettings = useUpdateHeliosSettings();

	const data = settingsQuery.data;
	const auditRecords = auditQuery.data?.records ?? [];

	const [allowEeaGemini, setAllowEeaGemini] = useState<boolean | null>(null);
	const [confidentialRepo, setConfidentialRepo] = useState<boolean | null>(null);
	const [blockTrainingProviders, setBlockTrainingProviders] = useState<
		boolean | null
	>(null);
	const [redactSecrets, setRedactSecrets] = useState<boolean | null>(null);
	const [maxConcurrentTasks, setMaxConcurrentTasks] = useState<number | null>(
		null,
	);
	const [maxConcurrentSandboxes, setMaxConcurrentSandboxes] = useState<
		number | null
	>(null);

	const effectiveEea =
		allowEeaGemini ?? data?.dataGovernance.allowEeaGemini ?? false;
	const effectiveConfidential =
		confidentialRepo ?? data?.dataGovernance.confidentialRepo ?? false;
	const effectiveBlockTraining =
		blockTrainingProviders ??
		data?.dataGovernance.blockTrainingProvidersForPrivateRepos ??
		true;
	const effectiveRedact =
		redactSecrets ?? data?.dataGovernance.redactSecretsBeforeInference ?? true;
	const effectiveMaxTasks =
		maxConcurrentTasks ?? data?.resourceLimits.maxConcurrentTasks ?? 4;
	const effectiveMaxSandboxes =
		maxConcurrentSandboxes ?? data?.resourceLimits.maxConcurrentSandboxes ?? 2;

	const handleSave = (e: React.FormEvent) => {
		e.preventDefault();
		updateSettings.mutate(
			{
				allowEeaGeminiFree: effectiveEea,
				dataGovernance: {
					allowEeaGemini: effectiveEea,
					confidentialRepo: effectiveConfidential,
					blockTrainingProvidersForPrivateRepos: effectiveBlockTraining,
					redactSecretsBeforeInference: effectiveRedact,
				},
				resourceLimits: {
					maxConcurrentTasks: effectiveMaxTasks,
					maxConcurrentSandboxes: effectiveMaxSandboxes,
				},
			},
			{
				onSuccess: () => {
					setAllowEeaGemini(null);
					setConfidentialRepo(null);
					setBlockTrainingProviders(null);
					setRedactSecrets(null);
					setMaxConcurrentTasks(null);
					setMaxConcurrentSandboxes(null);
				},
			},
		);
	};

	return (
		<div className="mx-auto max-w-7xl space-y-5">
			<PageHeader
				title="Settings, Governance & Audit"
				subtitle="Inspect authentication status, server-side provider credential presence (never plaintext secrets), regional EEA Gemini & confidential repo policies, immutable FREE_ONLY enforcement, and security audit trail."
				badge={
					<StatusBadge tone="success" icon={<LockKeyIcon className="size-3" weight="fill" />}>
						Secrets Never Exposed to Client
					</StatusBadge>
				}
			/>

			<ApiErrorBanner
				error={settingsQuery.error ?? auditQuery.error}
				onRetry={() => {
					void settingsQuery.refetch();
					void auditQuery.refetch();
				}}
			/>

			<div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
				{/* Auth Status & Immutable FREE_ONLY Enforcement */}
				<div className="space-y-5 lg:col-span-5">
					<SectionCard
						title="Authentication & Tenant Scope"
						description="Owner-only session enforcement across all /api/helios/* endpoints."
					>
						<div className="flex items-center justify-between gap-3 text-xs">
							<div className="flex items-center gap-2.5">
								<UserCircleIcon className="size-8 text-kumo-subtle" weight="duotone" />
								<div>
									<div className="font-semibold text-kumo-strong">
										{data?.authenticated
											? data.userEmail ?? data.userId ?? 'Authenticated Owner'
											: 'Not Signed In'}
									</div>
									<div className="font-mono text-[11px] text-kumo-subtle">
										{data?.userId
											? `Tenant ID: ${data.userId}`
											: 'Sign in via VibeSDK auth to persist projects & secrets'}
									</div>
								</div>
							</div>
							<StatusBadge tone={data?.authenticated ? 'success' : 'warning'}>
								{data?.authenticated ? 'Verified' : 'Guest'}
							</StatusBadge>
						</div>
					</SectionCard>

					<SectionCard
						title="FREE_ONLY Immutable Enforcement Panel"
						description="Server-side cost policy invariants locked in wrangler.free.jsonc."
					>
						<dl className="space-y-2 text-xs">
							{(
								[
									['FREE_ONLY', String(data?.costPolicy.FREE_ONLY ?? true)],
									[
										'ALLOW_PAID_MODELS',
										String(data?.costPolicy.ALLOW_PAID_MODELS ?? false),
									],
									[
										'ALLOW_PAID_FALLBACK',
										String(data?.costPolicy.ALLOW_PAID_FALLBACK ?? false),
									],
									[
										'ALLOW_AUTOMATIC_UPGRADES',
										String(data?.costPolicy.ALLOW_AUTOMATIC_UPGRADES ?? false),
									],
									[
										'MAX_OUT_OF_POCKET_SPEND_USD',
										`$${(data?.costPolicy.MAX_OUT_OF_POCKET_SPEND_USD ?? 0).toFixed(2)}`,
									],
									[
										'Modal Workspace Spend Limit',
										`$${(data?.costPolicy.modalWorkspaceSpendLimitUsd ?? 0).toFixed(2)}`,
									],
								] as const
							).map(([key, val]) => (
								<div
									key={key}
									className="flex items-center justify-between rounded-md border border-kumo-line bg-kumo-canvas/50 px-3 py-1.5 font-mono text-[11px]"
								>
									<dt className="text-kumo-subtle">{key}</dt>
									<dd className="font-semibold text-emerald-600 dark:text-emerald-400">
										{val}
									</dd>
								</div>
							))}
						</dl>
						<div className="mt-3 flex items-center gap-1.5 text-[11px] text-kumo-subtle">
							<ShieldCheckIcon className="size-4 text-emerald-500" weight="fill" />
							<span>
								Client requests cannot override FREE_ONLY or unlock paid models.
							</span>
						</div>
					</SectionCard>
				</div>

				{/* Data Governance & Resource Limits Form */}
				<SectionCard
					title="Data Governance & Resource Limits"
					description="Regional EEA/UK/CH Gemini consent, confidential repository safeguards, and concurrency caps."
					className="lg:col-span-7"
				>
					<form onSubmit={handleSave} className="space-y-4">
						<div className="space-y-2.5 text-xs">
							<label className="flex items-start gap-2.5 rounded-lg border border-kumo-line bg-kumo-canvas/40 p-3">
								<input
									type="checkbox"
									className="mt-0.5"
									checked={effectiveEea}
									onChange={(e) => setAllowEeaGemini(e.target.checked)}
								/>
								<div>
									<div className="font-semibold text-kumo-strong">
										Regional EEA / UK / Switzerland Gemini Free Policy Opt-In
									</div>
									<p className="mt-0.5 text-[11px] text-kumo-subtle">
										Disabled by default because Google Gemini free tier carries
										regional restrictions in EEA/UK/CH and prompt logging terms.
									</p>
								</div>
							</label>

							<label className="flex items-start gap-2.5 rounded-lg border border-kumo-line bg-kumo-canvas/40 p-3">
								<input
									type="checkbox"
									className="mt-0.5"
									checked={effectiveConfidential}
									onChange={(e) => setConfidentialRepo(e.target.checked)}
								/>
								<div>
									<div className="font-semibold text-kumo-strong">
										Confidential Repository Mode
									</div>
									<p className="mt-0.5 text-[11px] text-kumo-subtle">
										Restricts inference strictly to zero-retention or local
										providers (Workers AI / local Ollama) and blocks providers
										that train on free-tier prompts.
									</p>
								</div>
							</label>

							<label className="flex items-start gap-2.5 rounded-lg border border-kumo-line bg-kumo-canvas/40 p-3">
								<input
									type="checkbox"
									className="mt-0.5"
									checked={effectiveBlockTraining}
									onChange={(e) => setBlockTrainingProviders(e.target.checked)}
								/>
								<div>
									<div className="font-semibold text-kumo-strong">
										Block Training-Eligible Free Providers on Private Repos
									</div>
									<p className="mt-0.5 text-[11px] text-kumo-subtle">
										Automatically excludes providers marked{' '}
										<code className="font-mono">trains_on_free_inputs</code>.
									</p>
								</div>
							</label>

							<label className="flex items-start gap-2.5 rounded-lg border border-kumo-line bg-kumo-canvas/40 p-3">
								<input
									type="checkbox"
									className="mt-0.5"
									checked={effectiveRedact}
									onChange={(e) => setRedactSecrets(e.target.checked)}
								/>
								<div>
									<div className="font-semibold text-kumo-strong">
										Redact Secrets Before Inference & Logging
									</div>
									<p className="mt-0.5 text-[11px] text-kumo-subtle">
										Runs SecretRedactor over prompts, tool outputs, and audit
										logs to strip bearer tokens, API keys, and private keys.
									</p>
								</div>
							</label>
						</div>

						<div className="grid grid-cols-2 gap-3 pt-1">
							<div className="space-y-1">
								<label className="text-xs font-medium text-kumo-strong">
									Max Concurrent Tasks
								</label>
								<input
									type="number"
									min={1}
									max={12}
									value={effectiveMaxTasks}
									onChange={(e) =>
										setMaxConcurrentTasks(Number(e.target.value))
									}
									className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
								/>
							</div>
							<div className="space-y-1">
								<label className="text-xs font-medium text-kumo-strong">
									Max Concurrent Sandboxes
								</label>
								<input
									type="number"
									min={1}
									max={6}
									value={effectiveMaxSandboxes}
									onChange={(e) =>
										setMaxConcurrentSandboxes(Number(e.target.value))
									}
									className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
								/>
							</div>
						</div>

						<div className="flex justify-end">
							<HeliosButton
								type="submit"
								variant="primary"
								disabled={updateSettings.isPending}
							>
								{updateSettings.isPending ? 'Saving…' : 'Save Governance Policy'}
							</HeliosButton>
						</div>
					</form>
				</SectionCard>
			</div>

			{/* Server-Side Credential Presence Matrix (Booleans Only) */}
			<SectionCard
				title="Server-Side Provider Credential Presence"
				description="Displays boolean configuration presence from Cloudflare Worker secrets only — raw secret values are never sent to the browser."
			>
				{(data?.credentials ?? []).length === 0 ? (
					<EmptyState
						compact
						icon={<KeyIcon className="size-4" />}
						title="No credential telemetry loaded"
						description="Set provider secrets with `wrangler secret put` or local `.dev.vars` (never commit secrets to git)."
					/>
				) : (
					<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
						{(data?.credentials ?? []).map((cred) => (
							<div
								key={cred.key}
								className="flex items-center justify-between gap-2 rounded-lg border border-kumo-line bg-kumo-canvas/50 px-3 py-2.5 text-xs"
							>
								<div className="min-w-0">
									<div className="truncate font-semibold text-kumo-strong">
										{cred.label}
									</div>
									<div className="font-mono text-[10px] text-kumo-subtle">
										{cred.key} · {cred.scope}
									</div>
								</div>
								{cred.configured ? (
									<StatusBadge
										tone="success"
										icon={<CheckCircleIcon className="size-3" weight="fill" />}
									>
										Present
									</StatusBadge>
								) : (
									<StatusBadge
										tone="neutral"
										icon={<XCircleIcon className="size-3" />}
									>
										Unset
									</StatusBadge>
								)}
							</div>
						))}
					</div>
				)}
			</SectionCard>

			{/* Recent Security & Cost Audit Log */}
			<SectionCard
				title="Recent Security & Policy Audit Log"
				description="Immutable trail of cost-policy decisions, kill-switch toggles, secret redactions, and approval gates."
			>
				{auditRecords.length === 0 ? (
					<EmptyState
						compact
						icon={<ClockCounterClockwiseIcon className="size-4" />}
						title="No audit entries recorded yet"
						description="Policy evaluations, approvals, redactions, and kill-switch events will appear here."
					/>
				) : (
					<div className="overflow-x-auto">
						<table className="w-full text-left text-xs">
							<thead>
								<tr className="border-b border-kumo-line text-[10px] uppercase tracking-wider text-kumo-subtle">
									<th className="pb-2 pr-3 font-medium">Category</th>
									<th className="pb-2 pr-3 font-medium">Action</th>
									<th className="pb-2 pr-3 font-medium">Outcome</th>
									<th className="pb-2 pr-3 font-medium">Summary</th>
									<th className="pb-2 text-right font-medium">Timestamp</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-kumo-line/70">
								{auditRecords.map((rec) => (
									<tr key={rec.id} className="align-top">
										<td className="py-2 pr-3 font-mono text-[11px] text-kumo-strong">
											{rec.category}
										</td>
										<td className="py-2 pr-3 font-mono text-[11px] text-kumo-subtle">
											{rec.action}
										</td>
										<td className="py-2 pr-3">
											<StatusBadge
												tone={
													rec.outcome === 'blocked' ||
													rec.outcome === 'failed'
														? 'danger'
														: rec.outcome === 'redacted'
															? 'warning'
															: 'success'
												}
											>
												{rec.outcome}
											</StatusBadge>
										</td>
										<td className="py-2 pr-3 text-kumo-default">
											{rec.summary}
										</td>
										<td className="py-2 text-right font-mono text-[10px] text-kumo-subtle whitespace-nowrap">
											{rec.createdAt}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</SectionCard>
		</div>
	);
}
