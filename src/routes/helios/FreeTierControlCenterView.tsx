import { useState } from 'react';
import {
	ArrowSquareOutIcon,
	ClockIcon,
	PowerIcon,
	ShieldCheckIcon,
	WarningOctagonIcon,
} from '@phosphor-icons/react';
import type { UsageSnapshot } from 'shared/helios';
import { useFreeTierStatus, useToggleKillSwitch } from '@/hooks/use-helios';
import {
	ApiErrorBanner,
	EmptyState,
	HeliosButton,
	HeliosModal,
	PageHeader,
	SectionCard,
	StatTile,
	StatusBadge,
} from '@/components/helios/HeliosPrimitives';

function formatSnapshotMetric(snap: UsageSnapshot | undefined): string {
	if (!snap) return '—';
	if (snap.neuronsUsed !== undefined) {
		return `${snap.neuronsUsed.toLocaleString()}${snap.neuronsLimit ? ` / ${snap.neuronsLimit.toLocaleString()}` : ''} neurons`;
	}
	if (snap.computeCreditUsdUsed !== undefined) {
		return `$${snap.computeCreditUsdUsed.toFixed(2)}${snap.computeCreditUsdLimit ? ` / $${snap.computeCreditUsdLimit.toFixed(2)}` : ''} free credit`;
	}
	const reqPart = `${snap.requestsUsed.toLocaleString()}${snap.requestsLimit ? ` / ${snap.requestsLimit.toLocaleString()}` : ''} req`;
	const totalTok = snap.inputTokensUsed + snap.outputTokensUsed;
	if (totalTok > 0) {
		return `${reqPart} · ${totalTok.toLocaleString()} tok`;
	}
	return reqPart;
}

export function FreeTierControlCenterView() {
	const freeTierQuery = useFreeTierStatus();
	const toggleKillSwitch = useToggleKillSwitch();

	const [confirmGlobalOpen, setConfirmGlobalOpen] = useState(false);
	const [globalReason, setGlobalReason] = useState('');

	const data = freeTierQuery.data;
	const policy = data?.policy;
	const killSwitch = data?.killSwitch;
	const allowances = data?.allowances ?? [];
	const liveMap = new Map(
		(data?.liveProviderSnapshots ?? []).map((s) => [s.providerId, s]),
	);
	const estimateMap = new Map(
		(data?.localEstimateSnapshots ?? []).map((s) => [s.providerId, s]),
	);
	const globalHalted = killSwitch?.globalHalted ?? false;

	const handleConfirmGlobal = () => {
		toggleKillSwitch.mutate(
			{
				scope: 'global',
				active: !globalHalted,
				reason:
					globalReason.trim() ||
					(!globalHalted
						? 'Global emergency stop engaged from Free-Tier Control Center'
						: 'Global kill switch cleared by operator'),
			},
			{
				onSuccess: () => {
					setConfirmGlobalOpen(false);
					setGlobalReason('');
				},
			},
		);
	};

	return (
		<div className="mx-auto max-w-7xl space-y-5">
			<PageHeader
				title="Free-Tier Control Center"
				subtitle="Verified recurring free-tier allowances, explicitly separated Live Provider-Reported vs Local Estimate telemetry, reset windows, regional/terms restrictions, and emergency kill switches."
				badge={
					<StatusBadge
						tone={policy?.FREE_ONLY ?? true ? 'success' : 'warning'}
						icon={<ShieldCheckIcon className="size-3" weight="fill" />}
					>
						FREE_ONLY: {String(policy?.FREE_ONLY ?? true)}
					</StatusBadge>
				}
				actions={
					<HeliosButton
						variant={globalHalted ? 'primary' : 'danger'}
						onClick={() => setConfirmGlobalOpen(true)}
						icon={<PowerIcon className="size-4" weight="bold" />}
					>
						{globalHalted
							? 'Resume Factory (Clear Global Halt)'
							: 'Emergency Global Kill Switch'}
					</HeliosButton>
				}
			/>

			<ApiErrorBanner
				error={freeTierQuery.error}
				onRetry={() => void freeTierQuery.refetch()}
			/>

			{/* Budget Enforcement Summary */}
			<div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
				<StatTile
					label="Max Out-of-Pocket"
					value={`$${(policy?.MAX_OUT_OF_POCKET_SPEND_USD ?? 0).toFixed(2)}`}
					hint="Server-side hard cap"
					tone="success"
					icon={<ShieldCheckIcon className="size-4" />}
				/>
				<StatTile
					label="Paid Models / Fallback"
					value={
						policy?.ALLOW_PAID_MODELS || policy?.ALLOW_PAID_FALLBACK
							? 'ALLOWED'
							: 'BLOCKED'
					}
					hint="Zero paid fallback routes"
					tone={
						policy?.ALLOW_PAID_MODELS || policy?.ALLOW_PAID_FALLBACK
							? 'warning'
							: 'success'
					}
				/>
				<StatTile
					label="Global Kill Switch"
					value={globalHalted ? 'HALTED' : 'ARMED'}
					hint={
						globalHalted
							? killSwitch?.globalReason ?? 'All calls blocked'
							: 'Instant 1-click emergency stop'
					}
					tone={globalHalted ? 'danger' : 'neutral'}
					icon={<WarningOctagonIcon className="size-4" />}
				/>
				<StatTile
					label="Tracked Providers"
					value={allowances.length}
					hint={`${data?.liveProviderSnapshots.length ?? 0} live · ${data?.localEstimateSnapshots.length ?? 0} local est.`}
					tone="info"
				/>
			</div>

			{/* Allowances & Explicitly Separated Telemetry Columns */}
			<SectionCard
				title="Verified Free Allowances & Telemetry Separation"
				description="Live Provider-Reported headers/APIs are strictly separated from Local Estimate ledger counts — estimates are never disguised as provider billing."
			>
				{allowances.length === 0 ? (
					<EmptyState
						compact
						icon={<ShieldCheckIcon className="size-4" />}
						title="No allowance catalog loaded"
						description="Connect the Helios backend to load the verified provider allowance catalog, live telemetry snapshots, and per-provider kill switches."
					/>
				) : (
					<div className="overflow-x-auto">
						<table className="w-full text-left text-xs">
							<thead>
								<tr className="border-b border-kumo-line text-[10px] uppercase tracking-wider text-kumo-subtle">
									<th className="pb-2.5 pr-3 font-medium">Provider</th>
									<th className="pb-2.5 pr-3 font-medium">Classification</th>
									<th className="pb-2.5 pr-3 font-medium text-emerald-700 dark:text-emerald-300">
										Live Provider-Reported
									</th>
									<th className="pb-2.5 pr-3 font-medium text-sky-700 dark:text-sky-300">
										Local Estimate
									</th>
									<th className="pb-2.5 pr-3 font-medium">Reset Window</th>
									<th className="pb-2.5 pr-3 font-medium">Terms / Regional</th>
									<th className="pb-2.5 text-right font-medium">Provider Kill Switch</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-kumo-line/70">
								{allowances.map((spec) => {
									const liveSnap = liveMap.get(spec.providerId);
									const estSnap = estimateMap.get(spec.providerId);
									const providerSwitch = killSwitch?.providers[spec.providerId];
									const isDisabled = providerSwitch?.disabled ?? false;

									return (
										<tr key={spec.providerId} className="align-top">
											<td className="py-3 pr-3">
												<div className="flex items-center gap-1.5 font-semibold text-kumo-strong">
													<span>{spec.displayName}</span>
													<a
														href={spec.officialDocsUrl}
														target="_blank"
														rel="noreferrer"
														title="Official pricing & limits docs"
														className="text-kumo-subtle hover:text-orange-500"
													>
														<ArrowSquareOutIcon className="size-3.5" />
													</a>
												</div>
												<div className="mt-0.5 font-mono text-[10px] text-kumo-subtle">
													{spec.category} · overrun: {spec.overrunBehavior}
												</div>
											</td>
											<td className="py-3 pr-3">
												<StatusBadge
													tone={
														spec.eligibleForFreeOnly ? 'success' : 'danger'
													}
												>
													{spec.classification}
												</StatusBadge>
											</td>
											<td className="py-3 pr-3 font-mono text-[11px] tabular-nums">
												{liveSnap ? (
													<div className="space-y-0.5">
														<div className="font-medium text-emerald-700 dark:text-emerald-300">
															{formatSnapshotMetric(liveSnap)}
														</div>
														<div className="text-[10px] text-kumo-subtle">
															Source: live_provider_reported
														</div>
													</div>
												) : (
													<span className="text-kumo-subtle">
														No live header yet
													</span>
												)}
											</td>
											<td className="py-3 pr-3 font-mono text-[11px] tabular-nums">
												{estSnap ? (
													<div className="space-y-0.5">
														<div className="font-medium text-sky-700 dark:text-sky-300">
															{formatSnapshotMetric(estSnap)}
														</div>
														<div className="text-[10px] text-kumo-subtle">
															Source: local_estimate
														</div>
													</div>
												) : (
													<span className="text-kumo-subtle">0 local calls</span>
												)}
											</td>
											<td className="py-3 pr-3">
												<span className="inline-flex items-center gap-1 font-mono text-[11px] text-kumo-strong">
													<ClockIcon className="size-3.5 text-kumo-subtle" />
													{spec.resetWindow}
												</span>
											</td>
											<td className="py-3 pr-3 max-w-xs text-[11px] text-kumo-subtle">
												{[
													...spec.regionalRestrictions,
													...spec.termsRestrictions,
												].slice(0, 2).join(' · ') || 'No special restrictions'}
											</td>
											<td className="py-3 text-right">
												<HeliosButton
													size="xs"
													variant={isDisabled ? 'primary' : 'danger'}
													disabled={toggleKillSwitch.isPending}
													onClick={() =>
														toggleKillSwitch.mutate({
															scope: 'provider',
															providerId: spec.providerId,
															active: !isDisabled,
															reason: !isDisabled
																? `Operator disabled ${spec.displayName} via Free-Tier Control Center`
																: `Operator re-enabled ${spec.displayName}`,
														})
													}
												>
													{isDisabled ? 'Re-enable' : 'Halt Provider'}
												</HeliosButton>
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				)}
			</SectionCard>

			{/* Global Kill Switch Confirmation Modal */}
			<HeliosModal
				open={confirmGlobalOpen}
				onClose={() => setConfirmGlobalOpen(false)}
				title={
					globalHalted
						? 'Confirm Clearing Global Kill Switch'
						: 'Confirm Emergency Global Kill Switch'
				}
				description={
					globalHalted
						? 'Resumes strictly zero-cost operations under FREE_ONLY policy.'
						: 'Immediately halts ALL Helios inference, sandbox execution, and deployment actions.'
				}
				maxWidthClass="max-w-md"
			>
				<div className="space-y-4">
					<div className="space-y-1.5">
						<label className="text-xs font-medium text-kumo-strong">
							Operator Audit Note
						</label>
						<input
							type="text"
							value={globalReason}
							onChange={(e) => setGlobalReason(e.target.value)}
							placeholder="Document why the kill switch is being toggled"
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-2 text-xs text-kumo-strong"
						/>
					</div>
					<div className="flex justify-end gap-2">
						<HeliosButton
							variant="secondary"
							onClick={() => setConfirmGlobalOpen(false)}
						>
							Cancel
						</HeliosButton>
						<HeliosButton
							variant={globalHalted ? 'primary' : 'danger'}
							disabled={toggleKillSwitch.isPending}
							onClick={handleConfirmGlobal}
						>
							{globalHalted ? 'Clear Kill Switch' : 'Halt Everything Now'}
						</HeliosButton>
					</div>
				</div>
			</HeliosModal>
		</div>
	);
}
