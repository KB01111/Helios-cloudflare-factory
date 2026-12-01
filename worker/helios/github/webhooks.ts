import { verify as verifyWebhookSignature } from '@octokit/webhooks-methods';
import {
	GitHubWebhookEventSchema,
	GitHubWebhookEventTypeSchema,
	type GitHubWebhookEvent,
	type GitHubWebhookEventType,
} from 'shared/helios';

/**
 * Helios Workers-Safe GitHub Webhook Processor
 *
 * Uses `@octokit/webhooks-methods` (`verify`) directly against the exact raw
 * request body string (`x-hub-signature-256`) using pure WebCrypto HMAC-SHA256
 * (no Node-only `@octokit/webhooks` / `setTimeout.unref` issues).
 *
 * Includes a replay-safe delivery deduplication store (`x-github-delivery`)
 * so replayed or redelivered webhooks are safely ignored without re-triggering
 * agent workflows.
 */

export interface WebhookDeliveryStore {
	has(deliveryId: string): Promise<boolean> | boolean;
	markProcessed(deliveryId: string, ttlSeconds?: number): Promise<void> | void;
}

export class InMemoryWebhookDeliveryStore implements WebhookDeliveryStore {
	private readonly entries = new Map<string, number>();
	private readonly now: () => number;

	constructor(now: () => number = () => Date.now()) {
		this.now = now;
	}

	has(deliveryId: string): boolean {
		this.pruneExpired();
		const expiresAt = this.entries.get(deliveryId);
		if (expiresAt === undefined) {
			return false;
		}
		if (expiresAt <= this.now()) {
			this.entries.delete(deliveryId);
			return false;
		}
		return true;
	}

	markProcessed(deliveryId: string, ttlSeconds = 86_400): void {
		this.pruneExpired();
		this.entries.set(deliveryId, this.now() + ttlSeconds * 1000);
	}

	size(): number {
		this.pruneExpired();
		return this.entries.size;
	}

	private pruneExpired(): void {
		const current = this.now();
		for (const [id, exp] of this.entries.entries()) {
			if (exp <= current) {
				this.entries.delete(id);
			}
		}
	}
}

export type GitHubWebhookHandler = (event: GitHubWebhookEvent) => Promise<void> | void;

export interface GitHubWebhookProcessorConfig {
	webhookSecret: string;
	deliveryStore?: WebhookDeliveryStore;
	deliveryTtlSeconds?: number;
	now?: () => Date;
}

export interface ProcessWebhookInput {
	rawBody: string;
	headers: Headers | Record<string, string | undefined>;
}

export interface ProcessWebhookResult {
	accepted: boolean;
	duplicate: boolean;
	statusCode: number;
	reasonCode:
		| 'PROCESSED'
		| 'REPLAY_DUPLICATE_IGNORED'
		| 'MISSING_HEADERS'
		| 'INVALID_SIGNATURE'
		| 'INVALID_JSON_PAYLOAD'
		| 'UNSUPPORTED_EVENT_TYPE';
	message: string;
	event?: GitHubWebhookEvent;
}

function getHeaderCaseInsensitive(
	headers: Headers | Record<string, string | undefined>,
	name: string,
): string | undefined {
	if (headers instanceof Headers) {
		return headers.get(name) ?? undefined;
	}
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target) {
			return value;
		}
	}
	return undefined;
}

export class GitHubWebhookProcessor {
	private readonly webhookSecret: string;
	private readonly deliveryStore: WebhookDeliveryStore;
	private readonly deliveryTtlSeconds: number;
	private readonly now: () => Date;
	private readonly handlers = new Map<GitHubWebhookEventType | '*', GitHubWebhookHandler[]>();

	constructor(config: GitHubWebhookProcessorConfig) {
		if (!config.webhookSecret || config.webhookSecret.trim().length < 12) {
			throw new Error('GitHubWebhookProcessor requires a webhookSecret of at least 12 characters.');
		}
		this.webhookSecret = config.webhookSecret.trim();
		this.deliveryStore = config.deliveryStore ?? new InMemoryWebhookDeliveryStore();
		this.deliveryTtlSeconds = config.deliveryTtlSeconds ?? 86_400;
		this.now = config.now ?? (() => new Date());
	}

	on(eventType: GitHubWebhookEventType | '*', handler: GitHubWebhookHandler): void {
		const list = this.handlers.get(eventType) ?? [];
		list.push(handler);
		this.handlers.set(eventType, list);
	}

	async processRequest(request: Request): Promise<ProcessWebhookResult> {
		const rawBody = await request.text();
		return this.processWebhook({
			rawBody,
			headers: request.headers,
		});
	}

	async processWebhook(input: ProcessWebhookInput): Promise<ProcessWebhookResult> {
		const deliveryId = getHeaderCaseInsensitive(input.headers, 'x-github-delivery')?.trim();
		const eventHeader = getHeaderCaseInsensitive(input.headers, 'x-github-event')?.trim();
		const signature = getHeaderCaseInsensitive(input.headers, 'x-hub-signature-256')?.trim();

		if (!deliveryId || !eventHeader || !signature) {
			return {
				accepted: false,
				duplicate: false,
				statusCode: 400,
				reasonCode: 'MISSING_HEADERS',
				message:
					'Missing required GitHub webhook headers (x-github-delivery, x-github-event, x-hub-signature-256).',
			};
		}

		// Step 1: Verify HMAC-SHA256 signature against exact raw body BEFORE JSON parsing or replay lookup
		let signatureValid = false;
		try {
			signatureValid = await verifyWebhookSignature(
				this.webhookSecret,
				input.rawBody,
				signature,
			);
		} catch {
			signatureValid = false;
		}

		if (!signatureValid) {
			return {
				accepted: false,
				duplicate: false,
				statusCode: 401,
				reasonCode: 'INVALID_SIGNATURE',
				message: 'GitHub webhook HMAC-SHA256 signature verification failed.',
			};
		}

		// Step 2: Replay-safe idempotency check (`x-github-delivery` dedupe)
		const alreadyProcessed = await this.deliveryStore.has(deliveryId);
		if (alreadyProcessed) {
			return {
				accepted: true,
				duplicate: true,
				statusCode: 200,
				reasonCode: 'REPLAY_DUPLICATE_IGNORED',
				message: `Duplicate GitHub webhook delivery '${deliveryId}' ignored (replay protection).`,
			};
		}

		// Step 3: Validate event type
		const parsedEventType = GitHubWebhookEventTypeSchema.safeParse(eventHeader);
		if (!parsedEventType.success) {
			return {
				accepted: false,
				duplicate: false,
				statusCode: 400,
				reasonCode: 'UNSUPPORTED_EVENT_TYPE',
				message: `Unsupported GitHub webhook event type '${eventHeader}'.`,
			};
		}

		// Step 4: Parse raw JSON payload
		let rawPayload: unknown;
		try {
			rawPayload = JSON.parse(input.rawBody);
		} catch {
			return {
				accepted: false,
				duplicate: false,
				statusCode: 400,
				reasonCode: 'INVALID_JSON_PAYLOAD',
				message: 'Webhook request body is not valid JSON.',
			};
		}

		if (typeof rawPayload !== 'object' || rawPayload === null || Array.isArray(rawPayload)) {
			return {
				accepted: false,
				duplicate: false,
				statusCode: 400,
				reasonCode: 'INVALID_JSON_PAYLOAD',
				message: 'Webhook payload must be a JSON object.',
			};
		}

		const payloadObj = rawPayload as Record<string, unknown>;
		const repoObj = payloadObj.repository as { full_name?: unknown } | undefined;
		const senderObj = payloadObj.sender as { login?: unknown } | undefined;
		const installationObj = payloadObj.installation as { id?: unknown } | undefined;

		const repositoryFullName =
			typeof repoObj?.full_name === 'string' && repoObj.full_name.trim()
				? repoObj.full_name.trim()
				: 'unknown/unknown';

		const event = GitHubWebhookEventSchema.parse({
			deliveryId,
			eventType: parsedEventType.data,
			action: typeof payloadObj.action === 'string' ? payloadObj.action : undefined,
			repositoryFullName,
			senderLogin: typeof senderObj?.login === 'string' ? senderObj.login : undefined,
			installationId:
				typeof installationObj?.id === 'number' && installationObj.id > 0
					? installationObj.id
					: undefined,
			signatureVerified: true,
			payload: payloadObj,
			receivedAt: this.now().toISOString(),
		});

		// Mark delivery processed BEFORE firing side-effect handlers to prevent concurrent races
		await this.deliveryStore.markProcessed(deliveryId, this.deliveryTtlSeconds);

		const matchingHandlers = [
			...(this.handlers.get(event.eventType) ?? []),
			...(this.handlers.get('*') ?? []),
		];
		for (const handler of matchingHandlers) {
			await handler(event);
		}

		return {
			accepted: true,
			duplicate: false,
			statusCode: 200,
			reasonCode: 'PROCESSED',
			message: `Processed GitHub '${event.eventType}' webhook delivery '${deliveryId}'.`,
			event,
		};
	}
}
