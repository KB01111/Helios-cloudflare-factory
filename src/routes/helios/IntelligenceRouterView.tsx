import { useState } from 'react';
import {
	ArrowDownIcon,
	ArrowUpIcon,
	BrainIcon,
	LightningIcon,
	ShieldCheckIcon,
	SwapIcon,
} from '@phosphor-icons/react';
import type { InferenceProviderId, RoutingStrategy } from 'shared/helios';
import {
	useIntelligenceStatus,
	useUpdateRoutingPolicy,
} from '@/hooks/use-helios';
import {
	ApiErrorBanner,
	EmptyState,
	HeliosButton,
	PageHeader,
	ProgressBar,
	SectionCard,
	StatusBadge,
} from '@/components/helios/HeliosPrimitives';

const STRATEGIES: Array<{ id: RoutingStrategy; label: string }> = [
	{ id: 'free_priority', label: 'Free Priority (Default)' },
	{ id: 'lowest_latency', label: 'Lowest Latency Free' },
	{ id: 'highest_quality_free', label: 'Highest Quality Free' },
	{ id: 'max_context', label: 'Max Context Window' },
	{ id: 'round_robin_free', label: 'Round Robin Free' },
];

export function IntelligenceRouterView() {
	const intelQuery = useIntelligenceStatus();
	const updatePolicy = useUpdateRoutingPolicy();

	const data = intelQuery.data;
	const providers = data?.providers ?? [];
	const models = data?.models ?? [];
	const fallbackHistory = data?.fallbackHistory ?? [];

	const [draftOrder, setDraftOrder] = useState<InferenceProviderId[] | null>(null);
	const [draftStrategy, setDraftStrategy] = useState<RoutingStrategy | null>(null);

	const effectiveOrder =
		draftOrder ??
		data?.routingPolicy.providerOrder ?? [
			'groq',
			'workers_ai',
			'openrouter',
			'gemini',
			'ollama',
		];
	const effectiveStrategy =
		draftStrategy ?? data?.routingPolicy.strategy ?? 'free_priority';

	const moveProvider = (index: number, delta: -1 | 1) => {
		const target = index + delta;
		if (target < 0 || target >= effectiveOrder.length) return;
		const next = [...effectiveOrder];
		const [item] = next.splice(index, 1);
		next.splice(target, 0, item);
		setDraftOrder(next);
	};

	const handleSavePolicy = () => {
		updatePolicy.mutate(
			{
				strategy: effectiveStrategy,
				providerOrder: effectiveOrder,
				enforceFreeOnly: true,
				blockReplayOnSideEffects: true,
				gatewayByokOnly: true,
			},
			{
				onSuccess: () => {
					setDraftOrder(null);
					setDraftStrategy(null);
				},
			},
		);
	};

	return (
		<div className="mx-auto max-w-7xl space-y-5">
			<PageHeader
				title="Intelligence Router"
				subtitle="Multi-provider zero-cost inference router with real-time circuit breakers, capability filtering, atomic quota reservations, and non-replayable side-effect protection."
				badge={
					<StatusBadge tone="success" icon={<ShieldCheckIcon className="size-3" weight="fill" />}>
						cf-aig-no-wholesale: true
					</StatusBadge>
				}
			/>

			<ApiErrorBanner
				error={intelQuery.error}
				onRetry={() => void intelQuery.refetch()}
			/>

			<div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
				{/* Provider Health, Quotas & Circuit Breakers */}
				<SectionCard
					title="Inference Providers & Circuit Breakers"
					description="Verified free-tier endpoints, rolling latency/success telemetry, and quota utilization."
					className="lg:col-span-8"
				>
					{providers.length === 0 ? (
						<EmptyState
							compact
							icon={<BrainIcon className="size-4" />}
							title="No provider telemetry returned"
							description="Configure server-side free-tier API keys (Groq, Workers AI, OpenRouter :free, Gemini) or enable Demo Preview to inspect router metrics."
						/>
					) : (
						<div className="space-y-3">
							{providers.map((provider) => {
								const circuitTone =
									provider.health.circuitState === 'closed'
										? 'success'
										: provider.health.circuitState === 'half_open'
											? 'warning'
											: 'danger';
								return (
									<div
										key={provider.providerId}
										className="rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3.5 space-y-2.5"
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="flex flex-wrap items-center gap-2">
												<span className="text-xs font-semibold text-kumo-strong">
													{provider.displayName}
												</span>
												<StatusBadge tone={circuitTone}>
													Circuit: {provider.health.circuitState}
												</StatusBadge>
												<StatusBadge
													tone={provider.eligibleForFreeOnly ? 'success' : 'danger'}
												>
													{provider.classification}
												</StatusBadge>
											</div>
											<div className="flex items-center gap-3 font-mono text-[11px] tabular-nums text-kumo-subtle">
												<span>
													Success:{' '}
													<strong className="text-kumo-strong">
														{provider.successRatePercent.toFixed(1)}%
													</strong>
												</span>
												<span>
													Avg:{' '}
													<strong className="text-kumo-strong">
														{Math.round(provider.avgLatencyMs)}ms
													</strong>
												</span>
												{provider.p95LatencyMs ? (
													<span>p95: {Math.round(provider.p95LatencyMs)}ms</span>
												) : null}
											</div>
										</div>
										<div className="space-y-1">
											<div className="flex items-center justify-between text-[11px] text-kumo-subtle tabular-nums">
												<span>
													Quota Utilization ({provider.activeModelCount} active
													models)
												</span>
												<span>{Math.round(provider.quotaUsagePercent)}%</span>
											</div>
											<ProgressBar
												percent={provider.quotaUsagePercent}
												tone={
													provider.quotaUsagePercent > 90
														? 'danger'
														: provider.quotaUsagePercent > 75
															? 'warning'
															: 'info'
												}
											/>
										</div>
									</div>
								);
							})}
						</div>
					)}
				</SectionCard>

				{/* Routing Policy Priority Controls */}
				<SectionCard
					title="Routing Policy Priority"
					description="Reorder preferred free-tier provider failover sequence."
					className="lg:col-span-4"
				>
					<div className="space-y-4">
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Selection Strategy
							</label>
							<select
								value={effectiveStrategy}
								onChange={(e) =>
									setDraftStrategy(e.target.value as RoutingStrategy)
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-2.5 py-1.5 text-xs text-kumo-strong"
							>
								{STRATEGIES.map((s) => (
									<option key={s.id} value={s.id}>
										{s.label}
									</option>
								))}
							</select>
						</div>

						<div className="space-y-1.5">
							<div className="text-xs font-medium text-kumo-strong">
								Failover Order (1 = Primary)
							</div>
							<div className="space-y-1.5">
								{effectiveOrder.map((providerId, index) => (
									<div
										key={providerId}
										className="flex items-center justify-between rounded-lg border border-kumo-line bg-kumo-canvas/60 px-3 py-1.5 text-xs"
									>
										<span className="flex items-center gap-2 font-mono text-kumo-strong">
											<span className="text-kumo-subtle">{index + 1}.</span>
											{providerId}
										</span>
										<div className="flex items-center gap-1">
											<button
												type="button"
												disabled={index === 0}
												onClick={() => moveProvider(index, -1)}
												aria-label={`Move ${providerId} up`}
												className="rounded p-1 text-kumo-subtle hover:bg-kumo-elevated disabled:opacity-30"
											>
												<ArrowUpIcon className="size-3.5" />
											</button>
											<button
												type="button"
												disabled={index === effectiveOrder.length - 1}
												onClick={() => moveProvider(index, 1)}
												aria-label={`Move ${providerId} down`}
												className="rounded p-1 text-kumo-subtle hover:bg-kumo-elevated disabled:opacity-30"
											>
												<ArrowDownIcon className="size-3.5" />
											</button>
										</div>
									</div>
								))}
							</div>
						</div>

						<div className="rounded-lg border border-emerald-500/30 bg-emerald-500/8 p-2.5 text-[11px] text-emerald-800 dark:text-emerald-200">
							Paid fallbacks and replay of side-effectful tool calls remain strictly
							disabled server-side.
						</div>

						<HeliosButton
							variant="primary"
							className="w-full"
							disabled={updatePolicy.isPending}
							onClick={handleSavePolicy}
						>
							{updatePolicy.isPending ? 'Saving Policy…' : 'Save Routing Policy'}
						</HeliosButton>
					</div>
				</SectionCard>
			</div>

			{/* Discovered Models & Capabilities */}
			<SectionCard
				title="Discovered Free-Tier Models"
				description="Only allowlisted zero-cost models pass registration guards; paid frontier models are hard-rejected."
			>
				{models.length === 0 ? (
					<EmptyState
						compact
						icon={<LightningIcon className="size-4" />}
						title="No models listed"
						description="Discovered free-tier models and their capability profiles (tool calls, structured output, context window) appear here."
					/>
				) : (
					<div className="overflow-x-auto">
						<table className="w-full text-left text-xs">
							<thead>
								<tr className="border-b border-kumo-line text-[10px] uppercase tracking-wider text-kumo-subtle">
									<th className="pb-2 pr-3 font-medium">Model</th>
									<th className="pb-2 pr-3 font-medium">Provider</th>
									<th className="pb-2 pr-3 font-medium">Context</th>
									<th className="pb-2 pr-3 font-medium">Capabilities</th>
									<th className="pb-2 font-medium">Retention Policy</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-kumo-line/70">
								{models.map((m) => (
									<tr key={m.id}>
										<td className="py-2.5 pr-3">
											<div className="font-medium text-kumo-strong">
												{m.displayName}
											</div>
											<div className="font-mono text-[10px] text-kumo-subtle">
												{m.modelId}
											</div>
										</td>
										<td className="py-2.5 pr-3 font-mono text-[11px]">
											{m.providerId}
										</td>
										<td className="py-2.5 pr-3 font-mono text-[11px] tabular-nums">
											{Math.round(m.contextWindow / 1024)}k ctx
											{m.maxRecommendedPromptTokens
												? ` (${Math.round(m.maxRecommendedPromptTokens / 1000)}k safe prompt)`
												: ''}
										</td>
										<td className="py-2.5 pr-3">
											<div className="flex flex-wrap gap-1">
												{m.supportsToolCalls ? (
													<StatusBadge tone="info">Tools</StatusBadge>
												) : null}
												{m.supportsStructuredOutput ? (
													<StatusBadge tone="success">JSON</StatusBadge>
												) : null}
												{m.supportsStreaming ? (
													<StatusBadge tone="neutral">Stream</StatusBadge>
												) : null}
												{m.supportsReasoning ? (
													<StatusBadge tone="brand">Reasoning</StatusBadge>
												) : null}
											</div>
										</td>
										<td className="py-2.5 font-mono text-[11px] text-kumo-subtle">
											{m.dataRetentionPolicy}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</SectionCard>

			{/* Fallback History Table */}
			<SectionCard
				title="Fallback & Failover History"
				description="Audit log of rate-limit (429), timeout, and circuit-breaker failovers across free providers."
			>
				{fallbackHistory.length === 0 ? (
					<EmptyState
						compact
						icon={<SwapIcon className="size-4" />}
						title="No fallback events recorded"
						description="Whenever the router fails over from an exhausted provider to an eligible free backup, the transition is audited here."
					/>
				) : (
					<div className="overflow-x-auto">
						<table className="w-full text-left text-xs">
							<thead>
								<tr className="border-b border-kumo-line text-[10px] uppercase tracking-wider text-kumo-subtle">
									<th className="pb-2 pr-3 font-medium">Transition</th>
									<th className="pb-2 pr-3 font-medium">Reason</th>
									<th className="pb-2 pr-3 font-medium">Details</th>
									<th className="pb-2 text-right font-medium">Latency</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-kumo-line/70">
								{fallbackHistory.map((ev) => (
									<tr key={ev.id}>
										<td className="py-2.5 pr-3 font-mono text-[11px] text-kumo-strong">
											{ev.fromProvider} → {ev.toProvider ?? 'WAITING_FOR_QUOTA'}
										</td>
										<td className="py-2.5 pr-3">
											<StatusBadge tone="warning">
												{ev.reason}
												{ev.httpStatus ? ` (${ev.httpStatus})` : ''}
											</StatusBadge>
										</td>
										<td className="py-2.5 pr-3 text-kumo-subtle">
											{ev.errorMessage}
										</td>
										<td className="py-2.5 text-right font-mono text-[11px] tabular-nums">
											{Math.round(ev.latencyMs)}ms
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
