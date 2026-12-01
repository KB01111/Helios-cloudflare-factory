import {
	CheckCircleIcon,
	CheckSquareOffsetIcon,
	FlaskIcon,
	HammerIcon,
	ShieldWarningIcon,
	UserCheckIcon,
	XCircleIcon,
} from '@phosphor-icons/react';
import { useQualitySummary } from '@/hooks/use-helios';
import {
	ApiErrorBanner,
	EmptyState,
	PageHeader,
	SectionCard,
	StatTile,
	StatusBadge,
} from '@/components/helios/HeliosPrimitives';

export function QualityCenterView() {
	const qualityQuery = useQualitySummary();
	const data = qualityQuery.data;

	const builds = data?.builds ?? [];
	const tests = data?.tests ?? [];
	const findings = data?.securityFindings ?? [];
	const reviews = data?.codeReviews ?? [];
	const criteria = data?.acceptanceCriteria ?? [];

	const openHighCritical = findings.filter(
		(f) =>
			f.status === 'open' && (f.severity === 'critical' || f.severity === 'high'),
	).length;

	return (
		<div className="mx-auto max-w-7xl space-y-5">
			<PageHeader
				title="Quality & Verification Center"
				subtitle="Mandatory real verification evidence (build, typecheck, lint, automated tests, independent code review, and security findings) required before any task can transition to COMPLETED."
				badge={
					<StatusBadge tone="success">
						Zero-Evidence Completion Blocked
					</StatusBadge>
				}
			/>

			<ApiErrorBanner
				error={qualityQuery.error}
				onRetry={() => void qualityQuery.refetch()}
			/>

			<div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
				<StatTile
					label="Build Runs"
					value={builds.length}
					hint={`${builds.filter((b) => b.status === 'passed').length} passed`}
					icon={<HammerIcon className="size-4" />}
				/>
				<StatTile
					label="Test Suites"
					value={tests.length}
					hint={
						data?.passRatePercent != null
							? `${data.passRatePercent.toFixed(0)}% pass rate`
							: 'No suites executed'
					}
					tone={data?.passRatePercent === 100 ? 'success' : 'neutral'}
					icon={<FlaskIcon className="size-4" />}
				/>
				<StatTile
					label="Open High/Crit"
					value={openHighCritical}
					hint={`${findings.length} total findings`}
					tone={openHighCritical > 0 ? 'danger' : 'success'}
					icon={<ShieldWarningIcon className="size-4" />}
				/>
				<StatTile
					label="Independent Reviews"
					value={reviews.length}
					hint={`${reviews.filter((r) => r.independentReviewerVerified).length} verified distinct`}
					tone="info"
					icon={<UserCheckIcon className="size-4" />}
				/>
				<StatTile
					label="Criteria Checks"
					value={criteria.length}
					hint={`${criteria.filter((c) => c.status === 'passed').length} verified`}
					icon={<CheckSquareOffsetIcon className="size-4" />}
				/>
			</div>

			{/* Acceptance Criteria Checklist */}
			<SectionCard
				title="Acceptance-Criteria Verification Checklist"
				description="Each criterion is backed by deterministic VerificationEvidence artifacts rather than LLM self-attestation."
			>
				{criteria.length === 0 ? (
					<EmptyState
						compact
						icon={<CheckSquareOffsetIcon className="size-4" />}
						title="No verification checklists recorded yet"
						description="Run a Helios project task through the build, test, review, and security stages to populate acceptance-criteria evidence."
					/>
				) : (
					<div className="divide-y divide-kumo-line">
						{criteria.map((item) => (
							<div
								key={item.id}
								className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0 text-xs"
							>
								<div className="flex items-center gap-2.5">
									{item.status === 'passed' ? (
										<CheckCircleIcon
											className="size-4 shrink-0 text-emerald-500"
											weight="fill"
										/>
									) : item.status === 'failed' ? (
										<XCircleIcon
											className="size-4 shrink-0 text-red-500"
											weight="fill"
										/>
									) : (
										<CheckSquareOffsetIcon className="size-4 shrink-0 text-kumo-subtle" />
									)}
									<div>
										<div className="font-medium text-kumo-strong">
											{item.label}
										</div>
										<div className="text-[11px] text-kumo-subtle">
											{item.evidenceSummary}
										</div>
									</div>
								</div>
								<div className="flex items-center gap-2">
									<StatusBadge tone="neutral">
										{item.evidenceCheckType}
									</StatusBadge>
									<StatusBadge
										tone={
											item.status === 'passed'
												? 'success'
												: item.status === 'failed'
													? 'danger'
													: 'warning'
										}
									>
										{item.status}
									</StatusBadge>
								</div>
							</div>
						))}
					</div>
				)}
			</SectionCard>

			<div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
				{/* Build Results & Automated Tests */}
				<SectionCard
					title="Build & Automated Test Runs"
					description="Commands executed inside isolated sandboxes or GitHub Actions CI."
				>
					{builds.length === 0 && tests.length === 0 ? (
						<EmptyState
							compact
							icon={<HammerIcon className="size-4" />}
							title="No build or test runs recorded"
							description="Build outputs and Vitest/pytest/cargo test reports will appear here automatically."
						/>
					) : (
						<div className="space-y-3">
							{builds.map((b) => (
								<div
									key={b.id}
									className="rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 text-xs space-y-1"
								>
									<div className="flex items-center justify-between gap-2">
										<code className="font-mono font-semibold text-kumo-strong">
											{b.command}
										</code>
										<StatusBadge
											tone={b.status === 'passed' ? 'success' : 'danger'}
										>
											{b.status}
											{b.exitCode !== undefined ? ` (exit ${b.exitCode})` : ''}
										</StatusBadge>
									</div>
									<p className="text-[11px] text-kumo-subtle">{b.summary}</p>
								</div>
							))}
							{tests.map((t) => (
								<div
									key={t.id}
									className="rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 text-xs space-y-1"
								>
									<div className="flex items-center justify-between gap-2">
										<span className="font-semibold text-kumo-strong">
											{t.suiteName}
										</span>
										<StatusBadge
											tone={t.status === 'passed' ? 'success' : 'danger'}
										>
											{t.passedCount}/{t.totalCount} passed
										</StatusBadge>
									</div>
									<div className="font-mono text-[11px] text-kumo-subtle">
										Failed: {t.failedCount}
										{t.durationMs ? ` · ${(t.durationMs / 1000).toFixed(2)}s` : ''}
									</div>
								</div>
							))}
						</div>
					)}
				</SectionCard>

				{/* Independent Code Reviews & Security Findings */}
				<SectionCard
					title="Independent Code Reviews & Security Findings"
					description="Strictly enforces distinct reviewer identity from authoring engineer."
				>
					{reviews.length === 0 && findings.length === 0 ? (
						<EmptyState
							compact
							icon={<UserCheckIcon className="size-4" />}
							title="No reviews or security findings yet"
							description="Independent review verdicts and secret/SSRF/tenant security findings appear here once tasks enter verification."
						/>
					) : (
						<div className="space-y-3">
							{reviews.map((rev) => (
								<div
									key={rev.id}
									className="rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 text-xs space-y-1.5"
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<span className="font-mono text-[11px] text-kumo-strong">
											Author: {rev.authorRoleId} → Reviewer: {rev.reviewerRoleId}
										</span>
										<StatusBadge
											tone={
												rev.verdict === 'approved'
													? 'success'
													: rev.verdict === 'blocked'
														? 'danger'
														: 'warning'
											}
										>
											{rev.verdict}
										</StatusBadge>
									</div>
									<p className="text-[11px] text-kumo-subtle">{rev.summary}</p>
									{rev.independentReviewerVerified ? (
										<span className="inline-block text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
											✓ Independent reviewer verified (author ≠ reviewer)
										</span>
									) : null}
								</div>
							))}
							{findings.map((f) => (
								<div
									key={f.id}
									className="rounded-lg border border-kumo-line bg-kumo-canvas/50 p-3 text-xs space-y-1"
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<span className="font-semibold text-kumo-strong">
											{f.title}
										</span>
										<StatusBadge
											tone={
												f.severity === 'critical' || f.severity === 'high'
													? 'danger'
													: f.severity === 'medium'
														? 'warning'
														: 'neutral'
											}
										>
											{f.severity.toUpperCase()} · {f.status}
										</StatusBadge>
									</div>
									<p className="text-[11px] text-kumo-subtle">{f.summary}</p>
									{f.filePath ? (
										<div className="font-mono text-[10px] text-kumo-subtle">
											{f.filePath}
										</div>
									) : null}
								</div>
							))}
						</div>
					)}
				</SectionCard>
			</div>
		</div>
	);
}
