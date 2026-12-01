/**
 * Helios Atomic Quota Coordinator (Pure `QuotaLedger` + SQLite-Backed `HeliosQuotaCoordinatorDO`)
 *
 * Coordinates atomic quota reservations across RPM, RPD, TPM, TPD, and
 * Workers AI neurons/day so concurrent agents cannot oversubscribe shared
 * free-tier allowances.
 *
 * - Exports pure, deterministic `QuotaLedger` (usable both inside the DO and in unit tests).
 * - Exports SQLite-backed `HeliosQuotaCoordinatorDO` (`DurableObject` using `ctx.storage.sql`
 *   and `ctx.storage.transactionSync` for atomic multi-agent reservation safety on Workers Free).
 * - Supports provider-specific reset windows (`per_minute`, `daily_utc`, `daily_pacific`
 *   at midnight Pacific Time for Google Gemini, `rolling_24h`, `monthly`, `none`).
 * - Conservatively reconciles ambiguous or missing provider usage reports so quotas
 *   are never silently undercounted.
 */

import { DurableObject } from 'cloudflare:workers';
import {
	KillSwitchStateSchema,
	type KillSwitchState,
	type ProviderKillSwitch,
	type UsageSource,
} from '../../../shared/helios/cost-policy';
import {
	ProviderQuotaPolicySchema,
	type InferenceProviderId,
	type ProviderQuotaPolicy,
	type QuotaReservation,
	type QuotaReservationStatus,
	type QuotaResetWindow,
} from '../../../shared/helios/intelligence';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

export const DEFAULT_PROVIDER_QUOTA_POLICIES: Readonly<
	Record<InferenceProviderId, ProviderQuotaPolicy>
> = {
	groq: ProviderQuotaPolicySchema.parse({
		providerId: 'groq',
		rpm: 30,
		rpd: 1_000,
		tpm: 8_000,
		tpd: 200_000,
		maxSinglePromptTokens: 6_000,
		softThresholdRatio: 0.85,
		hardThresholdRatio: 0.98,
		resetWindow: 'rolling_24h',
		cooldownSecondsOn429: 60,
		cooldownSecondsOn5xx: 30,
		maxRetries: 2,
	}),
	openrouter: ProviderQuotaPolicySchema.parse({
		providerId: 'openrouter',
		rpm: 20,
		rpd: 50,
		softThresholdRatio: 0.85,
		hardThresholdRatio: 0.98,
		resetWindow: 'daily_utc',
		cooldownSecondsOn429: 60,
		cooldownSecondsOn5xx: 30,
		maxRetries: 2,
	}),
	workers_ai: ProviderQuotaPolicySchema.parse({
		providerId: 'workers_ai',
		rpm: 300,
		neuronsPerDay: 10_000,
		softThresholdRatio: 0.85,
		hardThresholdRatio: 0.98,
		resetWindow: 'daily_utc',
		cooldownSecondsOn429: 60,
		cooldownSecondsOn5xx: 30,
		maxRetries: 2,
	}),
	gemini: ProviderQuotaPolicySchema.parse({
		providerId: 'gemini',
		rpm: 15,
		rpd: 1_500,
		tpm: 250_000,
		softThresholdRatio: 0.85,
		hardThresholdRatio: 0.98,
		resetWindow: 'daily_pacific',
		cooldownSecondsOn429: 60,
		cooldownSecondsOn5xx: 30,
		maxRetries: 2,
	}),
	nvidia_nim: ProviderQuotaPolicySchema.parse({
		providerId: 'nvidia_nim',
		rpm: 40,
		softThresholdRatio: 0.85,
		hardThresholdRatio: 0.98,
		resetWindow: 'per_minute',
		cooldownSecondsOn429: 60,
		cooldownSecondsOn5xx: 30,
		maxRetries: 1,
	}),
	ollama: ProviderQuotaPolicySchema.parse({
		providerId: 'ollama',
		softThresholdRatio: 0.9,
		hardThresholdRatio: 1.0,
		resetWindow: 'none',
		cooldownSecondsOn429: 5,
		cooldownSecondsOn5xx: 10,
		maxRetries: 1,
	}),
	openai_compatible: ProviderQuotaPolicySchema.parse({
		providerId: 'openai_compatible',
		rpm: 60,
		rpd: 1_000,
		softThresholdRatio: 0.85,
		hardThresholdRatio: 0.98,
		resetWindow: 'daily_utc',
		cooldownSecondsOn429: 60,
		cooldownSecondsOn5xx: 30,
		maxRetries: 1,
	}),
};

export interface QuotaWindowBounds {
	resetWindow: QuotaResetWindow;
	windowStartMs: number;
	windowEndMs: number;
	windowStartIso: string;
	windowEndIso: string;
}

/**
 * Computes the UTC epoch millisecond offset of `America/Los_Angeles` relative to UTC
 * at a given UTC timestamp, accounting for PST (UTC-8) and PDT (UTC-7).
 */
function getPacificOffsetMs(utcMs: number): number {
	const dtf = new Intl.DateTimeFormat('en-US', {
		timeZone: 'America/Los_Angeles',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hourCycle: 'h23',
	});
	const parts = dtf.formatToParts(new Date(utcMs));
	const getPart = (type: Intl.DateTimeFormatPartTypes): number => {
		const raw = parts.find((p) => p.type === type)?.value ?? '0';
		return Number(raw);
	};
	const asUtc = Date.UTC(
		getPart('year'),
		getPart('month') - 1,
		getPart('day'),
		getPart('hour'),
		getPart('minute'),
		getPart('second'),
	);
	const truncatedUtcMs = Math.floor(utcMs / 1_000) * 1_000;
	return asUtc - truncatedUtcMs;
}

/**
 * Computes provider-specific quota reset window bounds for a given timestamp.
 */
export function computeWindowBounds(
	resetWindow: QuotaResetWindow,
	nowMs: number,
): QuotaWindowBounds {
	let windowStartMs: number;
	let windowEndMs: number;

	switch (resetWindow) {
		case 'per_minute': {
			windowStartMs = nowMs - MINUTE_MS;
			windowEndMs = nowMs + MINUTE_MS;
			break;
		}
		case 'daily_utc': {
			windowStartMs = Math.floor(nowMs / DAY_MS) * DAY_MS;
			windowEndMs = windowStartMs + DAY_MS;
			break;
		}
		case 'daily_pacific': {
			const offsetMs = getPacificOffsetMs(nowMs);
			const pacificLocalMs = nowMs + offsetMs;
			const startLocalDayMs = Math.floor(pacificLocalMs / DAY_MS) * DAY_MS;
			const approxStartUtc = startLocalDayMs - offsetMs;
			const refinedStartOffset = getPacificOffsetMs(approxStartUtc);
			windowStartMs = startLocalDayMs - refinedStartOffset;

			const nextLocalDayMs = startLocalDayMs + DAY_MS;
			const approxEndUtc = nextLocalDayMs - refinedStartOffset;
			const refinedEndOffset = getPacificOffsetMs(approxEndUtc);
			windowEndMs = nextLocalDayMs - refinedEndOffset;
			break;
		}
		case 'rolling_24h': {
			windowStartMs = nowMs - DAY_MS;
			windowEndMs = nowMs + DAY_MS;
			break;
		}
		case 'monthly': {
			const d = new Date(nowMs);
			windowStartMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0);
			windowEndMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
			break;
		}
		case 'none':
		default: {
			windowStartMs = 0;
			windowEndMs = nowMs + DAY_MS;
			break;
		}
	}

	return {
		resetWindow,
		windowStartMs,
		windowEndMs,
		windowStartIso: new Date(windowStartMs).toISOString(),
		windowEndIso: new Date(windowEndMs).toISOString(),
	};
}

export interface ReserveQuotaInput {
	reservationId?: string;
	userId: string;
	projectId?: string;
	taskId?: string;
	providerId: InferenceProviderId;
	modelId: string;
	estimatedInputTokens: number;
	estimatedOutputTokens: number;
	estimatedNeurons?: number;
	ttlMs?: number;
	nowMs?: number;
}

export type QuotaDenialDimension =
	| 'kill_switch'
	| 'cooldown'
	| 'prompt_too_large'
	| 'rpm'
	| 'rpd'
	| 'tpm'
	| 'tpd'
	| 'neurons_per_day';

export interface QuotaRemainingSnapshot {
	rpmRemaining?: number;
	rpdRemaining?: number;
	tpmRemaining?: number;
	tpdRemaining?: number;
	neuronsRemaining?: number;
}

export interface ReserveQuotaResult {
	granted: boolean;
	reservation?: QuotaReservation;
	deniedDimension?: QuotaDenialDimension;
	reason?: string;
	retryAfterMs?: number;
	resetAt?: string;
	remaining: QuotaRemainingSnapshot;
}

export interface ReconcileUsageInput {
	reservationId: string;
	actualInputTokens?: number;
	actualOutputTokens?: number;
	actualNeurons?: number;
	source?: UsageSource;
	/** Set true if provider omitted usage telemetry or response was truncated/ambiguous. */
	usageMissing?: boolean;
	/** Set true when provider report is ambiguous (e.g. partial stream disconnect). */
	ambiguous?: boolean;
	/** Explicit opt-in that 0 tokens is expected (e.g. empty probe); otherwise 0 triggers conservative retention. */
	zeroTokensExpected?: boolean;
	/** Optional live provider cooldown / exhaustion hint from response headers. */
	providerCooldownUntilMs?: number;
	nowMs?: number;
}

export interface ReconcileUsageResult {
	reconciled: boolean;
	reservation?: QuotaReservation;
	chargedInputTokens: number;
	chargedOutputTokens: number;
	chargedNeurons: number;
	usageSource: UsageSource;
	conservativeFallbackApplied: boolean;
}

export interface ProviderQuotaStatus {
	providerId: InferenceProviderId;
	policy: ProviderQuotaPolicy;
	killSwitchDisabled: boolean;
	cooldownUntil?: string;
	activeReservations: number;
	minuteWindow: {
		requestsUsed: number;
		tokensUsed: number;
		rpmLimit?: number;
		tpmLimit?: number;
	};
	dailyWindow: {
		resetWindow: QuotaResetWindow;
		windowStart: string;
		windowEnd: string;
		requestsUsed: number;
		tokensUsed: number;
		neuronsUsed: number;
		rpdLimit?: number;
		tpdLimit?: number;
		neuronsLimit?: number;
	};
	remaining: QuotaRemainingSnapshot;
	softThresholdReached: boolean;
	exhausted: boolean;
	nextResetAt: string;
}

export interface KillSwitchUpdate {
	globalHalted?: boolean;
	globalReason?: string;
	providerId?: InferenceProviderId;
	providerDisabled?: boolean;
	providerReason?: string;
	autoResumeAt?: string;
	triggeredBy?: string;
	nowMs?: number;
}

// ========================================
// STORAGE BACKEND ABSTRACTION (IN-MEMORY + DO SQLITE)
// ========================================

interface StoredReservationRow {
	id: string;
	userId: string;
	projectId?: string;
	taskId?: string;
	providerId: InferenceProviderId;
	modelId: string;
	estimatedInputTokens: number;
	estimatedOutputTokens: number;
	estimatedNeurons: number;
	actualInputTokens?: number;
	actualOutputTokens?: number;
	actualNeurons?: number;
	status: QuotaReservationStatus;
	reservedAtMs: number;
	expiresAtMs: number;
	settledAtMs?: number;
}

interface StoredUsageEntry {
	id: string;
	providerId: InferenceProviderId;
	modelId: string;
	requests: number;
	tokens: number;
	neurons: number;
	source: UsageSource;
	recordedAtMs: number;
}

interface WindowTotals {
	requests: number;
	tokens: number;
	neurons: number;
	activeReservations: number;
	oldestTimestampMs?: number;
}

export interface QuotaStoreBackend {
	runTransaction<T>(fn: () => T): T;
	getPolicy(providerId: InferenceProviderId): ProviderQuotaPolicy | undefined;
	setPolicy(policy: ProviderQuotaPolicy): void;
	getKillSwitchState(): KillSwitchState | undefined;
	setKillSwitchState(state: KillSwitchState): void;
	getProviderCooldownUntil(providerId: InferenceProviderId): number | undefined;
	setProviderCooldownUntil(providerId: InferenceProviderId, untilMs: number | undefined): void;
	insertReservation(row: StoredReservationRow): void;
	getReservation(id: string): StoredReservationRow | undefined;
	updateReservation(row: StoredReservationRow): void;
	expireStaleReservations(nowMs: number): number;
	insertUsageEntry(entry: StoredUsageEntry): void;
	aggregateWindowUsage(providerId: InferenceProviderId, sinceMs: number, nowMs: number): WindowTotals;
	pruneOldData(beforeMs: number): void;
}

export class InMemoryQuotaStore implements QuotaStoreBackend {
	private readonly policies = new Map<InferenceProviderId, ProviderQuotaPolicy>();
	private readonly reservations = new Map<string, StoredReservationRow>();
	private readonly usageEntries: StoredUsageEntry[] = [];
	private readonly cooldowns = new Map<InferenceProviderId, number>();
	private killSwitchState?: KillSwitchState;

	runTransaction<T>(fn: () => T): T {
		return fn();
	}

	getPolicy(providerId: InferenceProviderId): ProviderQuotaPolicy | undefined {
		return this.policies.get(providerId);
	}

	setPolicy(policy: ProviderQuotaPolicy): void {
		this.policies.set(policy.providerId, policy);
	}

	getKillSwitchState(): KillSwitchState | undefined {
		return this.killSwitchState;
	}

	setKillSwitchState(state: KillSwitchState): void {
		this.killSwitchState = state;
	}

	getProviderCooldownUntil(providerId: InferenceProviderId): number | undefined {
		return this.cooldowns.get(providerId);
	}

	setProviderCooldownUntil(providerId: InferenceProviderId, untilMs: number | undefined): void {
		if (untilMs === undefined) {
			this.cooldowns.delete(providerId);
		} else {
			this.cooldowns.set(providerId, untilMs);
		}
	}

	insertReservation(row: StoredReservationRow): void {
		this.reservations.set(row.id, { ...row });
	}

	getReservation(id: string): StoredReservationRow | undefined {
		const found = this.reservations.get(id);
		return found ? { ...found } : undefined;
	}

	updateReservation(row: StoredReservationRow): void {
		this.reservations.set(row.id, { ...row });
	}

	expireStaleReservations(nowMs: number): number {
		let expired = 0;
		for (const row of this.reservations.values()) {
			if (row.status === 'reserved' && row.expiresAtMs <= nowMs) {
				row.status = 'expired';
				row.settledAtMs = nowMs;
				expired += 1;
			}
		}
		return expired;
	}

	insertUsageEntry(entry: StoredUsageEntry): void {
		this.usageEntries.push({ ...entry });
	}

	aggregateWindowUsage(
		providerId: InferenceProviderId,
		sinceMs: number,
		nowMs: number,
	): WindowTotals {
		let requests = 0;
		let tokens = 0;
		let neurons = 0;
		let activeReservations = 0;
		let oldestTimestampMs: number | undefined;

		for (const entry of this.usageEntries) {
			if (entry.providerId !== providerId) continue;
			if (entry.recordedAtMs < sinceMs || entry.recordedAtMs > nowMs) continue;
			requests += entry.requests;
			tokens += entry.tokens;
			neurons += entry.neurons;
			if (oldestTimestampMs === undefined || entry.recordedAtMs < oldestTimestampMs) {
				oldestTimestampMs = entry.recordedAtMs;
			}
		}

		for (const res of this.reservations.values()) {
			if (res.providerId !== providerId) continue;
			if (res.status !== 'reserved') continue;
			if (res.expiresAtMs <= nowMs) continue;
			if (res.reservedAtMs < sinceMs) continue;
			activeReservations += 1;
			requests += 1;
			tokens += res.estimatedInputTokens + res.estimatedOutputTokens;
			neurons += res.estimatedNeurons;
			if (oldestTimestampMs === undefined || res.reservedAtMs < oldestTimestampMs) {
				oldestTimestampMs = res.reservedAtMs;
			}
		}

		return { requests, tokens, neurons, activeReservations, oldestTimestampMs };
	}

	pruneOldData(beforeMs: number): void {
		for (let i = this.usageEntries.length - 1; i >= 0; i -= 1) {
			if (this.usageEntries[i].recordedAtMs < beforeMs) {
				this.usageEntries.splice(i, 1);
			}
		}
		for (const [id, res] of this.reservations.entries()) {
			if (res.status !== 'reserved' && (res.settledAtMs ?? res.reservedAtMs) < beforeMs) {
				this.reservations.delete(id);
			}
		}
	}
}

/**
 * Minimal typed surface matching Cloudflare Durable Object `ctx.storage.sql`
 * and `ctx.storage.transactionSync`.
 */
export interface DurableObjectSqlLike {
	exec<T extends Record<string, SqlStorageValue>>(
		query: string,
		...bindings: unknown[]
	): { toArray(): T[]; one(): T };
}

export interface DurableObjectStorageLike {
	sql: DurableObjectSqlLike;
	transactionSync<T>(closure: () => T): T;
}

export class DurableObjectSqlQuotaStore implements QuotaStoreBackend {
	private initialized = false;

	constructor(private readonly storage: DurableObjectStorageLike) {}

	ensureSchema(): void {
		if (this.initialized) return;
		this.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS helios_quota_policies (
				provider_id TEXT PRIMARY KEY,
				policy_json TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS helios_quota_meta (
				key TEXT PRIMARY KEY,
				value_json TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS helios_quota_cooldowns (
				provider_id TEXT PRIMARY KEY,
				until_ms INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS helios_quota_reservations (
				id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				project_id TEXT,
				task_id TEXT,
				provider_id TEXT NOT NULL,
				model_id TEXT NOT NULL,
				estimated_input_tokens INTEGER NOT NULL,
				estimated_output_tokens INTEGER NOT NULL,
				estimated_neurons REAL NOT NULL,
				actual_input_tokens INTEGER,
				actual_output_tokens INTEGER,
				actual_neurons REAL,
				status TEXT NOT NULL,
				reserved_at_ms INTEGER NOT NULL,
				expires_at_ms INTEGER NOT NULL,
				settled_at_ms INTEGER
			);
			CREATE INDEX IF NOT EXISTS idx_helios_qr_provider_status
				ON helios_quota_reservations (provider_id, status, reserved_at_ms);
			CREATE TABLE IF NOT EXISTS helios_quota_usage (
				id TEXT PRIMARY KEY,
				provider_id TEXT NOT NULL,
				model_id TEXT NOT NULL,
				requests INTEGER NOT NULL,
				tokens INTEGER NOT NULL,
				neurons REAL NOT NULL,
				source TEXT NOT NULL,
				recorded_at_ms INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_helios_qu_provider_time
				ON helios_quota_usage (provider_id, recorded_at_ms);
		`);
		this.initialized = true;
	}

	runTransaction<T>(fn: () => T): T {
		this.ensureSchema();
		return this.storage.transactionSync(fn);
	}

	getPolicy(providerId: InferenceProviderId): ProviderQuotaPolicy | undefined {
		this.ensureSchema();
		const rows = this.storage.sql
			.exec<{ policy_json: string }>(
				'SELECT policy_json FROM helios_quota_policies WHERE provider_id = ? LIMIT 1',
				providerId,
			)
			.toArray();
		if (rows.length === 0) return undefined;
		return ProviderQuotaPolicySchema.parse(JSON.parse(rows[0].policy_json));
	}

	setPolicy(policy: ProviderQuotaPolicy): void {
		this.ensureSchema();
		this.storage.sql.exec(
			`INSERT INTO helios_quota_policies (provider_id, policy_json)
			 VALUES (?, ?)
			 ON CONFLICT(provider_id) DO UPDATE SET policy_json = excluded.policy_json`,
			policy.providerId,
			JSON.stringify(policy),
		);
	}

	getKillSwitchState(): KillSwitchState | undefined {
		this.ensureSchema();
		const rows = this.storage.sql
			.exec<{ value_json: string }>(
				"SELECT value_json FROM helios_quota_meta WHERE key = 'kill_switch' LIMIT 1",
			)
			.toArray();
		if (rows.length === 0) return undefined;
		return KillSwitchStateSchema.parse(JSON.parse(rows[0].value_json));
	}

	setKillSwitchState(state: KillSwitchState): void {
		this.ensureSchema();
		this.storage.sql.exec(
			`INSERT INTO helios_quota_meta (key, value_json)
			 VALUES ('kill_switch', ?)
			 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
			JSON.stringify(state),
		);
	}

	getProviderCooldownUntil(providerId: InferenceProviderId): number | undefined {
		this.ensureSchema();
		const rows = this.storage.sql
			.exec<{ until_ms: number }>(
				'SELECT until_ms FROM helios_quota_cooldowns WHERE provider_id = ? LIMIT 1',
				providerId,
			)
			.toArray();
		return rows[0]?.until_ms;
	}

	setProviderCooldownUntil(providerId: InferenceProviderId, untilMs: number | undefined): void {
		this.ensureSchema();
		if (untilMs === undefined) {
			this.storage.sql.exec(
				'DELETE FROM helios_quota_cooldowns WHERE provider_id = ?',
				providerId,
			);
			return;
		}
		this.storage.sql.exec(
			`INSERT INTO helios_quota_cooldowns (provider_id, until_ms)
			 VALUES (?, ?)
			 ON CONFLICT(provider_id) DO UPDATE SET until_ms = excluded.until_ms`,
			providerId,
			untilMs,
		);
	}

	insertReservation(row: StoredReservationRow): void {
		this.ensureSchema();
		this.storage.sql.exec(
			`INSERT INTO helios_quota_reservations (
				id, user_id, project_id, task_id, provider_id, model_id,
				estimated_input_tokens, estimated_output_tokens, estimated_neurons,
				actual_input_tokens, actual_output_tokens, actual_neurons,
				status, reserved_at_ms, expires_at_ms, settled_at_ms
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			row.id,
			row.userId,
			row.projectId ?? null,
			row.taskId ?? null,
			row.providerId,
			row.modelId,
			row.estimatedInputTokens,
			row.estimatedOutputTokens,
			row.estimatedNeurons,
			row.actualInputTokens ?? null,
			row.actualOutputTokens ?? null,
			row.actualNeurons ?? null,
			row.status,
			row.reservedAtMs,
			row.expiresAtMs,
			row.settledAtMs ?? null,
		);
	}

	getReservation(id: string): StoredReservationRow | undefined {
		this.ensureSchema();
		const rows = this.storage.sql
			.exec<{
				id: string;
				user_id: string;
				project_id: string | null;
				task_id: string | null;
				provider_id: string;
				model_id: string;
				estimated_input_tokens: number;
				estimated_output_tokens: number;
				estimated_neurons: number;
				actual_input_tokens: number | null;
				actual_output_tokens: number | null;
				actual_neurons: number | null;
				status: string;
				reserved_at_ms: number;
				expires_at_ms: number;
				settled_at_ms: number | null;
			}>('SELECT * FROM helios_quota_reservations WHERE id = ? LIMIT 1', id)
			.toArray();
		const r = rows[0];
		if (!r) return undefined;
		return {
			id: r.id,
			userId: r.user_id,
			projectId: r.project_id ?? undefined,
			taskId: r.task_id ?? undefined,
			providerId: r.provider_id as InferenceProviderId,
			modelId: r.model_id,
			estimatedInputTokens: r.estimated_input_tokens,
			estimatedOutputTokens: r.estimated_output_tokens,
			estimatedNeurons: r.estimated_neurons,
			actualInputTokens: r.actual_input_tokens ?? undefined,
			actualOutputTokens: r.actual_output_tokens ?? undefined,
			actualNeurons: r.actual_neurons ?? undefined,
			status: r.status as QuotaReservationStatus,
			reservedAtMs: r.reserved_at_ms,
			expiresAtMs: r.expires_at_ms,
			settledAtMs: r.settled_at_ms ?? undefined,
		};
	}

	updateReservation(row: StoredReservationRow): void {
		this.ensureSchema();
		this.storage.sql.exec(
			`UPDATE helios_quota_reservations
			 SET actual_input_tokens = ?, actual_output_tokens = ?, actual_neurons = ?,
			     status = ?, settled_at_ms = ?
			 WHERE id = ?`,
			row.actualInputTokens ?? null,
			row.actualOutputTokens ?? null,
			row.actualNeurons ?? null,
			row.status,
			row.settledAtMs ?? null,
			row.id,
		);
	}

	expireStaleReservations(nowMs: number): number {
		this.ensureSchema();
		const stale = this.storage.sql
			.exec<{ count: number }>(
				`SELECT COUNT(*) AS count FROM helios_quota_reservations
				 WHERE status = 'reserved' AND expires_at_ms <= ?`,
				nowMs,
			)
			.toArray();
		const count = stale[0]?.count ?? 0;
		if (count > 0) {
			this.storage.sql.exec(
				`UPDATE helios_quota_reservations
				 SET status = 'expired', settled_at_ms = ?
				 WHERE status = 'reserved' AND expires_at_ms <= ?`,
				nowMs,
				nowMs,
			);
		}
		return count;
	}

	insertUsageEntry(entry: StoredUsageEntry): void {
		this.ensureSchema();
		this.storage.sql.exec(
			`INSERT INTO helios_quota_usage (
				id, provider_id, model_id, requests, tokens, neurons, source, recorded_at_ms
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			entry.id,
			entry.providerId,
			entry.modelId,
			entry.requests,
			entry.tokens,
			entry.neurons,
			entry.source,
			entry.recordedAtMs,
		);
	}

	aggregateWindowUsage(
		providerId: InferenceProviderId,
		sinceMs: number,
		nowMs: number,
	): WindowTotals {
		this.ensureSchema();
		const usageRow = this.storage.sql
			.exec<{
				req_sum: number | null;
				tok_sum: number | null;
				neu_sum: number | null;
				min_ts: number | null;
			}>(
				`SELECT SUM(requests) AS req_sum, SUM(tokens) AS tok_sum,
				        SUM(neurons) AS neu_sum, MIN(recorded_at_ms) AS min_ts
				 FROM helios_quota_usage
				 WHERE provider_id = ? AND recorded_at_ms >= ? AND recorded_at_ms <= ?`,
				providerId,
				sinceMs,
				nowMs,
			)
			.toArray()[0];

		const resRow = this.storage.sql
			.exec<{
				cnt: number | null;
				tok_sum: number | null;
				neu_sum: number | null;
				min_ts: number | null;
			}>(
				`SELECT COUNT(*) AS cnt,
				        SUM(estimated_input_tokens + estimated_output_tokens) AS tok_sum,
				        SUM(estimated_neurons) AS neu_sum,
				        MIN(reserved_at_ms) AS min_ts
				 FROM helios_quota_reservations
				 WHERE provider_id = ? AND status = 'reserved'
				   AND expires_at_ms > ? AND reserved_at_ms >= ?`,
				providerId,
				nowMs,
				sinceMs,
			)
			.toArray()[0];

		const activeReservations = resRow?.cnt ?? 0;
		const requests = (usageRow?.req_sum ?? 0) + activeReservations;
		const tokens = (usageRow?.tok_sum ?? 0) + (resRow?.tok_sum ?? 0);
		const neurons = (usageRow?.neu_sum ?? 0) + (resRow?.neu_sum ?? 0);

		let oldestTimestampMs: number | undefined;
		if (usageRow?.min_ts != null) oldestTimestampMs = usageRow.min_ts;
		if (resRow?.min_ts != null) {
			oldestTimestampMs =
				oldestTimestampMs === undefined
					? resRow.min_ts
					: Math.min(oldestTimestampMs, resRow.min_ts);
		}

		return { requests, tokens, neurons, activeReservations, oldestTimestampMs };
	}

	pruneOldData(beforeMs: number): void {
		this.ensureSchema();
		this.storage.sql.exec('DELETE FROM helios_quota_usage WHERE recorded_at_ms < ?', beforeMs);
		this.storage.sql.exec(
			`DELETE FROM helios_quota_reservations
			 WHERE status != 'reserved' AND COALESCE(settled_at_ms, reserved_at_ms) < ?`,
			beforeMs,
		);
	}
}

// ========================================
// PURE TESTABLE QUOTA LEDGER
// ========================================

export interface QuotaLedgerOptions {
	store?: QuotaStoreBackend;
	policies?: Partial<Record<InferenceProviderId, Partial<ProviderQuotaPolicy>>>;
	now?: () => number;
	defaultReservationTtlMs?: number;
}

function computeEffectiveHardCap(limit: number, ratio: number): number {
	if (limit <= 0) return 0;
	if (ratio >= 1) return limit;
	return Math.max(1, Math.min(limit, Math.round(limit * ratio)));
}

function toPublicReservation(row: StoredReservationRow): QuotaReservation {
	return {
		id: row.id,
		userId: row.userId,
		projectId: row.projectId,
		taskId: row.taskId,
		providerId: row.providerId,
		modelId: row.modelId,
		estimatedInputTokens: row.estimatedInputTokens,
		estimatedOutputTokens: row.estimatedOutputTokens,
		estimatedNeurons: row.estimatedNeurons,
		actualInputTokens: row.actualInputTokens,
		actualOutputTokens: row.actualOutputTokens,
		actualNeurons: row.actualNeurons,
		status: row.status,
		reservedAt: new Date(row.reservedAtMs).toISOString(),
		expiresAt: new Date(row.expiresAtMs).toISOString(),
		settledAt: row.settledAtMs !== undefined ? new Date(row.settledAtMs).toISOString() : undefined,
	};
}

export class QuotaLedger {
	private readonly store: QuotaStoreBackend;
	private readonly now: () => number;
	private readonly defaultReservationTtlMs: number;

	constructor(options: QuotaLedgerOptions = {}) {
		this.store = options.store ?? new InMemoryQuotaStore();
		this.now = options.now ?? (() => Date.now());
		this.defaultReservationTtlMs = options.defaultReservationTtlMs ?? 120_000;

		if (options.policies) {
			for (const [providerId, partial] of Object.entries(options.policies)) {
				if (!partial) continue;
				const pid = providerId as InferenceProviderId;
				const base = DEFAULT_PROVIDER_QUOTA_POLICIES[pid];
				if (base) {
					this.setPolicy({ ...base, ...partial, providerId: pid });
				}
			}
		}
	}

	setPolicy(policy: ProviderQuotaPolicy): ProviderQuotaPolicy {
		const parsed = ProviderQuotaPolicySchema.parse(policy);
		this.store.runTransaction(() => {
			this.store.setPolicy(parsed);
		});
		return parsed;
	}

	getPolicy(providerId: InferenceProviderId): ProviderQuotaPolicy {
		return this.store.getPolicy(providerId) ?? DEFAULT_PROVIDER_QUOTA_POLICIES[providerId];
	}

	getKillSwitchState(): KillSwitchState {
		const stored = this.store.getKillSwitchState();
		if (stored) {
			return { ...stored, providers: { ...stored.providers } };
		}
		return {
			globalHalted: false,
			providers: {},
			updatedAt: new Date(this.now()).toISOString(),
		};
	}

	setKillSwitch(update: KillSwitchUpdate): KillSwitchState {
		const nowMs = update.nowMs ?? this.now();
		const iso = new Date(nowMs).toISOString();

		return this.store.runTransaction(() => {
			const current = this.getKillSwitchState();
			const nextProviders: Record<string, ProviderKillSwitch> = { ...current.providers };

			if (update.providerId !== undefined && update.providerDisabled !== undefined) {
				nextProviders[update.providerId] = {
					providerId: update.providerId,
					disabled: update.providerDisabled,
					reason: update.providerDisabled
						? (update.providerReason ?? `Provider ${update.providerId} disabled`)
						: undefined,
					triggeredBy: update.providerDisabled ? update.triggeredBy : undefined,
					triggeredAt: update.providerDisabled ? iso : undefined,
					autoResumeAt: update.providerDisabled ? update.autoResumeAt : undefined,
				};
			}

			const next: KillSwitchState = {
				globalHalted:
					update.globalHalted !== undefined ? update.globalHalted : current.globalHalted,
				globalReason:
					update.globalHalted !== undefined
						? update.globalHalted
							? (update.globalReason ?? 'Global quota kill switch active')
							: undefined
						: current.globalReason,
				globalTriggeredBy:
					update.globalHalted !== undefined
						? update.globalHalted
							? update.triggeredBy
							: undefined
						: current.globalTriggeredBy,
				globalTriggeredAt:
					update.globalHalted !== undefined
						? update.globalHalted
							? iso
							: undefined
						: current.globalTriggeredAt,
				providers: nextProviders,
				updatedAt: iso,
			};

			this.store.setKillSwitchState(next);
			return { ...next, providers: { ...next.providers } };
		});
	}

	setProviderCooldown(providerId: InferenceProviderId, cooldownUntilMs: number | undefined): void {
		this.store.runTransaction(() => {
			this.store.setProviderCooldownUntil(providerId, cooldownUntilMs);
		});
	}

	private isProviderKilled(
		providerId: InferenceProviderId,
		nowMs: number,
	): { disabled: boolean; reason?: string } {
		const ks = this.getKillSwitchState();
		if (ks.globalHalted) {
			return { disabled: true, reason: ks.globalReason ?? 'Global kill switch engaged' };
		}
		const entry = ks.providers[providerId];
		if (!entry || !entry.disabled) {
			return { disabled: false };
		}
		if (entry.autoResumeAt) {
			const resumeMs = Date.parse(entry.autoResumeAt);
			if (Number.isFinite(resumeMs) && nowMs >= resumeMs) {
				return { disabled: false };
			}
		}
		return { disabled: true, reason: entry.reason ?? `Provider ${providerId} kill switch active` };
	}

	/**
	 * Atomically checks all quota dimensions (kill switch, cooldown, single-prompt cap,
	 * RPM, TPM, RPD, TPD, Workers AI neurons/day) and creates a reservation if within limits.
	 */
	reserveQuota(input: ReserveQuotaInput): ReserveQuotaResult {
		const nowMs = input.nowMs ?? this.now();
		return this.store.runTransaction(() => {
			this.store.expireStaleReservations(nowMs);

			const policy = this.getPolicy(input.providerId);
			const requestedTokens =
				Math.max(0, input.estimatedInputTokens) + Math.max(0, input.estimatedOutputTokens);
			const requestedNeurons = Math.max(0, input.estimatedNeurons ?? 0);

			const minuteSinceMs = nowMs - MINUTE_MS;
			const minuteTotals = this.store.aggregateWindowUsage(
				input.providerId,
				minuteSinceMs,
				nowMs,
			);

			const dailyBounds = computeWindowBounds(policy.resetWindow, nowMs);
			const dailyTotals = this.store.aggregateWindowUsage(
				input.providerId,
				dailyBounds.windowStartMs,
				nowMs,
			);

			const rpmCap =
				policy.rpm !== undefined
					? computeEffectiveHardCap(policy.rpm, policy.hardThresholdRatio)
					: undefined;
			const tpmCap =
				policy.tpm !== undefined
					? computeEffectiveHardCap(policy.tpm, policy.hardThresholdRatio)
					: undefined;
			const rpdCap =
				policy.rpd !== undefined
					? computeEffectiveHardCap(policy.rpd, policy.hardThresholdRatio)
					: undefined;
			const tpdCap =
				policy.tpd !== undefined
					? computeEffectiveHardCap(policy.tpd, policy.hardThresholdRatio)
					: undefined;
			const neuronsCap =
				policy.neuronsPerDay !== undefined
					? computeEffectiveHardCap(policy.neuronsPerDay, policy.hardThresholdRatio)
					: undefined;

			const computeRemaining = (addReq: number, addTok: number, addNeu: number): QuotaRemainingSnapshot => ({
				rpmRemaining:
					rpmCap !== undefined
						? Math.max(0, rpmCap - (minuteTotals.requests + addReq))
						: undefined,
				tpmRemaining:
					tpmCap !== undefined
						? Math.max(0, tpmCap - (minuteTotals.tokens + addTok))
						: undefined,
				rpdRemaining:
					rpdCap !== undefined
						? Math.max(0, rpdCap - (dailyTotals.requests + addReq))
						: undefined,
				tpdRemaining:
					tpdCap !== undefined
						? Math.max(0, tpdCap - (dailyTotals.tokens + addTok))
						: undefined,
				neuronsRemaining:
					neuronsCap !== undefined
						? Math.max(0, Math.round((neuronsCap - (dailyTotals.neurons + addNeu)) * 100) / 100)
						: undefined,
			});

			// 1. Kill switch
			const ks = this.isProviderKilled(input.providerId, nowMs);
			if (ks.disabled) {
				return {
					granted: false,
					deniedDimension: 'kill_switch',
					reason: ks.reason,
					remaining: computeRemaining(0, 0, 0),
				};
			}

			// 2. Provider cooldown (e.g. from upstream 429 Retry-After)
			const cooldownUntil = this.store.getProviderCooldownUntil(input.providerId);
			if (cooldownUntil !== undefined && cooldownUntil > nowMs) {
				return {
					granted: false,
					deniedDimension: 'cooldown',
					reason: `Provider ${input.providerId} is in cooldown until ${new Date(cooldownUntil).toISOString()}`,
					retryAfterMs: cooldownUntil - nowMs,
					resetAt: new Date(cooldownUntil).toISOString(),
					remaining: computeRemaining(0, 0, 0),
				};
			}

			// 3. Single prompt token cap (e.g. Groq 6K safety limit under 8K TPM)
			if (
				policy.maxSinglePromptTokens !== undefined &&
				input.estimatedInputTokens > policy.maxSinglePromptTokens
			) {
				return {
					granted: false,
					deniedDimension: 'prompt_too_large',
					reason: `Estimated prompt (${input.estimatedInputTokens} tokens) exceeds ${input.providerId} maxSinglePromptTokens (${policy.maxSinglePromptTokens}).`,
					remaining: computeRemaining(0, 0, 0),
				};
			}

			const minuteRetryMs =
				minuteTotals.oldestTimestampMs !== undefined
					? Math.max(1_000, minuteTotals.oldestTimestampMs + MINUTE_MS - nowMs)
					: MINUTE_MS;
			const dailyRetryMs = Math.max(1_000, dailyBounds.windowEndMs - nowMs);

			// 4. Rolling 1-minute RPM / TPM checks
			if (rpmCap !== undefined && minuteTotals.requests + 1 > rpmCap) {
				return {
					granted: false,
					deniedDimension: 'rpm',
					reason: `${input.providerId} RPM limit reached (${minuteTotals.requests}/${rpmCap})`,
					retryAfterMs: minuteRetryMs,
					resetAt: new Date(nowMs + minuteRetryMs).toISOString(),
					remaining: computeRemaining(0, 0, 0),
				};
			}

			if (tpmCap !== undefined && minuteTotals.tokens + requestedTokens > tpmCap) {
				return {
					granted: false,
					deniedDimension: 'tpm',
					reason: `${input.providerId} TPM limit reached (${minuteTotals.tokens}+${requestedTokens}/${tpmCap})`,
					retryAfterMs: minuteRetryMs,
					resetAt: new Date(nowMs + minuteRetryMs).toISOString(),
					remaining: computeRemaining(0, 0, 0),
				};
			}

			// 5. Daily / reset-window RPD / TPD / Neurons checks
			if (rpdCap !== undefined && dailyTotals.requests + 1 > rpdCap) {
				return {
					granted: false,
					deniedDimension: 'rpd',
					reason: `${input.providerId} daily RPD limit reached (${dailyTotals.requests}/${rpdCap})`,
					retryAfterMs: dailyRetryMs,
					resetAt: dailyBounds.windowEndIso,
					remaining: computeRemaining(0, 0, 0),
				};
			}

			if (tpdCap !== undefined && dailyTotals.tokens + requestedTokens > tpdCap) {
				return {
					granted: false,
					deniedDimension: 'tpd',
					reason: `${input.providerId} daily TPD limit reached (${dailyTotals.tokens}+${requestedTokens}/${tpdCap})`,
					retryAfterMs: dailyRetryMs,
					resetAt: dailyBounds.windowEndIso,
					remaining: computeRemaining(0, 0, 0),
				};
			}

			if (neuronsCap !== undefined && dailyTotals.neurons + requestedNeurons > neuronsCap) {
				return {
					granted: false,
					deniedDimension: 'neurons_per_day',
					reason: `${input.providerId} daily neuron limit reached (${dailyTotals.neurons}+${requestedNeurons}/${neuronsCap})`,
					retryAfterMs: dailyRetryMs,
					resetAt: dailyBounds.windowEndIso,
					remaining: computeRemaining(0, 0, 0),
				};
			}

			// 6. Atomically record reservation
			const id = input.reservationId ?? `qres-${crypto.randomUUID()}`;
			const ttlMs = Math.max(1_000, input.ttlMs ?? this.defaultReservationTtlMs);
			const row: StoredReservationRow = {
				id,
				userId: input.userId,
				projectId: input.projectId,
				taskId: input.taskId,
				providerId: input.providerId,
				modelId: input.modelId,
				estimatedInputTokens: Math.max(0, Math.round(input.estimatedInputTokens)),
				estimatedOutputTokens: Math.max(0, Math.round(input.estimatedOutputTokens)),
				estimatedNeurons: requestedNeurons,
				status: 'reserved',
				reservedAtMs: nowMs,
				expiresAtMs: nowMs + ttlMs,
			};

			this.store.insertReservation(row);
			return {
				granted: true,
				reservation: toPublicReservation(row),
				remaining: computeRemaining(1, requestedTokens, requestedNeurons),
			};
		});
	}

	/**
	 * Commits actual usage against an active reservation.
	 * Conservatively retains estimated usage whenever provider telemetry is missing,
	 * ambiguous, or suspiciously zero so shared allowances are never undercounted.
	 */
	reconcileUsage(input: ReconcileUsageInput): ReconcileUsageResult {
		const nowMs = input.nowMs ?? this.now();
		return this.store.runTransaction(() => {
			const existing = this.store.getReservation(input.reservationId);
			if (!existing || existing.status !== 'reserved') {
				return {
					reconciled: false,
					reservation: existing ? toPublicReservation(existing) : undefined,
					chargedInputTokens: 0,
					chargedOutputTokens: 0,
					chargedNeurons: 0,
					usageSource: 'local_estimate',
					conservativeFallbackApplied: false,
				};
			}

			const missingBoth =
				input.actualInputTokens === undefined && input.actualOutputTokens === undefined;
			const suspiciousZero =
				!input.zeroTokensExpected &&
				(input.actualInputTokens ?? 0) === 0 &&
				(input.actualOutputTokens ?? 0) === 0 &&
				existing.estimatedInputTokens + existing.estimatedOutputTokens > 0;

			const needsConservative =
				input.usageMissing === true ||
				input.ambiguous === true ||
				missingBoth ||
				suspiciousZero;

			const chargedInputTokens = needsConservative
				? Math.max(input.actualInputTokens ?? 0, existing.estimatedInputTokens)
				: Math.max(0, Math.round(input.actualInputTokens ?? existing.estimatedInputTokens));

			const chargedOutputTokens = needsConservative
				? Math.max(input.actualOutputTokens ?? 0, existing.estimatedOutputTokens)
				: Math.max(0, Math.round(input.actualOutputTokens ?? existing.estimatedOutputTokens));

			const chargedNeurons = needsConservative
				? Math.max(input.actualNeurons ?? 0, existing.estimatedNeurons)
				: Math.max(0, input.actualNeurons ?? existing.estimatedNeurons);

			const usageSource: UsageSource = needsConservative
				? 'local_estimate'
				: input.source ?? 'live_provider_reported';

			const updated: StoredReservationRow = {
				...existing,
				actualInputTokens: chargedInputTokens,
				actualOutputTokens: chargedOutputTokens,
				actualNeurons: chargedNeurons,
				status: 'committed',
				settledAtMs: nowMs,
			};

			this.store.updateReservation(updated);
			this.store.insertUsageEntry({
				id: `quse-${crypto.randomUUID()}`,
				providerId: existing.providerId,
				modelId: existing.modelId,
				requests: 1,
				tokens: chargedInputTokens + chargedOutputTokens,
				neurons: chargedNeurons,
				source: usageSource,
				recordedAtMs: nowMs,
			});

			if (
				input.providerCooldownUntilMs !== undefined &&
				input.providerCooldownUntilMs > nowMs
			) {
				const prevCooldown = this.store.getProviderCooldownUntil(existing.providerId) ?? 0;
				this.store.setProviderCooldownUntil(
					existing.providerId,
					Math.max(prevCooldown, input.providerCooldownUntilMs),
				);
			}

			return {
				reconciled: true,
				reservation: toPublicReservation(updated),
				chargedInputTokens,
				chargedOutputTokens,
				chargedNeurons,
				usageSource,
				conservativeFallbackApplied: needsConservative,
			};
		});
	}

	releaseReservation(reservationId: string, nowMs: number = this.now()): boolean {
		return this.store.runTransaction(() => {
			const existing = this.store.getReservation(reservationId);
			if (!existing || existing.status !== 'reserved') {
				return false;
			}
			this.store.updateReservation({
				...existing,
				status: 'released',
				settledAtMs: nowMs,
			});
			return true;
		});
	}

	expireStaleReservations(nowMs: number = this.now()): number {
		return this.store.runTransaction(() => this.store.expireStaleReservations(nowMs));
	}

	getQuotaStatus(
		providerId?: InferenceProviderId,
		nowMs: number = this.now(),
	): ProviderQuotaStatus[] {
		const providers: InferenceProviderId[] = providerId
			? [providerId]
			: (Object.keys(DEFAULT_PROVIDER_QUOTA_POLICIES) as InferenceProviderId[]);

		return this.store.runTransaction(() => {
			this.store.expireStaleReservations(nowMs);

			return providers.map((pid) => {
				const policy = this.getPolicy(pid);
				const ks = this.isProviderKilled(pid, nowMs);
				const cooldownUntilMs = this.store.getProviderCooldownUntil(pid);
				const activeCooldown =
					cooldownUntilMs !== undefined && cooldownUntilMs > nowMs
						? cooldownUntilMs
						: undefined;

				const minuteTotals = this.store.aggregateWindowUsage(pid, nowMs - MINUTE_MS, nowMs);
				const dailyBounds = computeWindowBounds(policy.resetWindow, nowMs);
				const dailyTotals = this.store.aggregateWindowUsage(
					pid,
					dailyBounds.windowStartMs,
					nowMs,
				);

				const rpmCap =
					policy.rpm !== undefined
						? computeEffectiveHardCap(policy.rpm, policy.hardThresholdRatio)
						: undefined;
				const tpmCap =
					policy.tpm !== undefined
						? computeEffectiveHardCap(policy.tpm, policy.hardThresholdRatio)
						: undefined;
				const rpdCap =
					policy.rpd !== undefined
						? computeEffectiveHardCap(policy.rpd, policy.hardThresholdRatio)
						: undefined;
				const tpdCap =
					policy.tpd !== undefined
						? computeEffectiveHardCap(policy.tpd, policy.hardThresholdRatio)
						: undefined;
				const neuronsCap =
					policy.neuronsPerDay !== undefined
						? computeEffectiveHardCap(policy.neuronsPerDay, policy.hardThresholdRatio)
						: undefined;

				const remaining: QuotaRemainingSnapshot = {
					rpmRemaining:
						rpmCap !== undefined ? Math.max(0, rpmCap - minuteTotals.requests) : undefined,
					tpmRemaining:
						tpmCap !== undefined ? Math.max(0, tpmCap - minuteTotals.tokens) : undefined,
					rpdRemaining:
						rpdCap !== undefined ? Math.max(0, rpdCap - dailyTotals.requests) : undefined,
					tpdRemaining:
						tpdCap !== undefined ? Math.max(0, tpdCap - dailyTotals.tokens) : undefined,
					neuronsRemaining:
						neuronsCap !== undefined
							? Math.max(0, Math.round((neuronsCap - dailyTotals.neurons) * 100) / 100)
							: undefined,
				};

				const ratios: number[] = [];
				if (policy.rpm && policy.rpm > 0) ratios.push(minuteTotals.requests / policy.rpm);
				if (policy.tpm && policy.tpm > 0) ratios.push(minuteTotals.tokens / policy.tpm);
				if (policy.rpd && policy.rpd > 0) ratios.push(dailyTotals.requests / policy.rpd);
				if (policy.tpd && policy.tpd > 0) ratios.push(dailyTotals.tokens / policy.tpd);
				if (policy.neuronsPerDay && policy.neuronsPerDay > 0) {
					ratios.push(dailyTotals.neurons / policy.neuronsPerDay);
				}

				const maxRatio = ratios.length > 0 ? Math.max(...ratios) : 0;
				const softThresholdReached = maxRatio >= policy.softThresholdRatio;
				const exhausted =
					ks.disabled ||
					activeCooldown !== undefined ||
					(remaining.rpmRemaining !== undefined && remaining.rpmRemaining <= 0) ||
					(remaining.tpmRemaining !== undefined && remaining.tpmRemaining <= 0) ||
					(remaining.rpdRemaining !== undefined && remaining.rpdRemaining <= 0) ||
					(remaining.tpdRemaining !== undefined && remaining.tpdRemaining <= 0) ||
					(remaining.neuronsRemaining !== undefined && remaining.neuronsRemaining <= 0);

				const nextResetAt =
					activeCooldown !== undefined
						? new Date(activeCooldown).toISOString()
						: dailyBounds.windowEndIso;

				return {
					providerId: pid,
					policy,
					killSwitchDisabled: ks.disabled,
					cooldownUntil:
						activeCooldown !== undefined
							? new Date(activeCooldown).toISOString()
							: undefined,
					activeReservations: dailyTotals.activeReservations,
					minuteWindow: {
						requestsUsed: minuteTotals.requests,
						tokensUsed: minuteTotals.tokens,
						rpmLimit: policy.rpm,
						tpmLimit: policy.tpm,
					},
					dailyWindow: {
						resetWindow: policy.resetWindow,
						windowStart: dailyBounds.windowStartIso,
						windowEnd: dailyBounds.windowEndIso,
						requestsUsed: dailyTotals.requests,
						tokensUsed: dailyTotals.tokens,
						neuronsUsed: Math.round(dailyTotals.neurons * 100) / 100,
						rpdLimit: policy.rpd,
						tpdLimit: policy.tpd,
						neuronsLimit: policy.neuronsPerDay,
					},
					remaining,
					softThresholdReached,
					exhausted,
					nextResetAt,
				};
			});
		});
	}
}

// ========================================
// CLOUDFLARE SQLITE DURABLE OBJECT
// ========================================

/**
 * `HeliosQuotaCoordinatorDO` — SQLite-backed Durable Object (`new_sqlite_classes`)
 * providing single-writer atomic quota coordination across concurrent Worker isolates
 * and agent workflows on Cloudflare Workers Free.
 */
export class HeliosQuotaCoordinatorDO extends DurableObject<Env> {
	private readonly ledger: QuotaLedger;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const sqlStore = new DurableObjectSqlQuotaStore(
			ctx.storage as unknown as DurableObjectStorageLike,
		);
		this.ledger = new QuotaLedger({ store: sqlStore });
	}

	async reserveQuota(input: ReserveQuotaInput): Promise<ReserveQuotaResult> {
		return this.ledger.reserveQuota(input);
	}

	async reconcileUsage(input: ReconcileUsageInput): Promise<ReconcileUsageResult> {
		return this.ledger.reconcileUsage(input);
	}

	async releaseReservation(reservationId: string): Promise<boolean> {
		return this.ledger.releaseReservation(reservationId);
	}

	async getQuotaStatus(providerId?: InferenceProviderId): Promise<ProviderQuotaStatus[]> {
		return this.ledger.getQuotaStatus(providerId);
	}

	async setPolicy(policy: ProviderQuotaPolicy): Promise<ProviderQuotaPolicy> {
		return this.ledger.setPolicy(policy);
	}

	async setKillSwitch(update: KillSwitchUpdate): Promise<KillSwitchState> {
		return this.ledger.setKillSwitch(update);
	}

	async getKillSwitchState(): Promise<KillSwitchState> {
		return this.ledger.getKillSwitchState();
	}

	async setProviderCooldown(
		providerId: InferenceProviderId,
		cooldownUntilMs: number | undefined,
	): Promise<void> {
		this.ledger.setProviderCooldown(providerId, cooldownUntilMs);
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		try {
			if (request.method === 'POST' && url.pathname === '/reserve') {
				const body = (await request.json()) as ReserveQuotaInput;
				return Response.json(await this.reserveQuota(body));
			}
			if (request.method === 'POST' && url.pathname === '/reconcile') {
				const body = (await request.json()) as ReconcileUsageInput;
				return Response.json(await this.reconcileUsage(body));
			}
			if (request.method === 'POST' && url.pathname === '/release') {
				const body = (await request.json()) as { reservationId: string };
				return Response.json({
					released: await this.releaseReservation(body.reservationId),
				});
			}
			if (request.method === 'GET' && url.pathname === '/status') {
				const providerId = url.searchParams.get('providerId') as
					| InferenceProviderId
					| null;
				return Response.json(await this.getQuotaStatus(providerId ?? undefined));
			}
			if (request.method === 'GET' && url.pathname === '/kill-switch') {
				return Response.json(await this.getKillSwitchState());
			}
			if (request.method === 'POST' && url.pathname === '/kill-switch') {
				const body = (await request.json()) as KillSwitchUpdate;
				return Response.json(await this.setKillSwitch(body));
			}
			return Response.json({ error: 'Not found' }, { status: 404 });
		} catch (error) {
			return Response.json(
				{ error: error instanceof Error ? error.message : String(error) },
				{ status: 400 },
			);
		}
	}
}
