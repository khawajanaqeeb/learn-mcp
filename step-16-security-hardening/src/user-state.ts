import { DurableObject } from "cloudflare:workers";
import {
  generateWebhookSecret,
  type EventType,
} from "./events";
import { tenantObjectName, type TenantContext } from "./tenant";

export const WRITE_RATE_LIMIT_MAX = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export const READ_RATE_LIMIT_MAX = 120;
export const READ_RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface DraftLineItem {
  sku: string;
  quantity: number;
}

export interface DraftOrder {
  draftId: string;
  customerEmail?: string;
  orderDate?: string;
  status: "pending" | "paid";
  items: DraftLineItem[];
  updatedAt: string;
  expiresAt: string;
}

export interface AddToDraftPatch {
  customerEmail?: string;
  orderDate?: string;
  status?: "pending" | "paid";
  items?: DraftLineItem[];
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  used: number;
  retryAfterSeconds: number;
}

const DRAFT_KEY = "draft_order";
const RATE_TIMESTAMPS_KEY = "write_rate_timestamps";
const READ_RATE_TIMESTAMPS_KEY = "read_rate_timestamps";
const EVENT_SUBSCRIPTION_KEY = "event_subscription";
const THRESHOLD_NOTIFIED_KEY = "threshold_notified";
const SEEN_EVENT_IDS_KEY = "seen_event_ids";
const MAX_SEEN_EVENT_IDS = 500;

export interface EventSubscription {
  eventTypes: EventType[];
  webhookUrl?: string;
  webhookSecret?: string;
  updatedAt: string;
}

/**
 * Per-user strongly consistent Durable Object (`org:<orgId>:user:<userId>`).
 *
 * Holds short-lived application state that does not belong in Neon Postgres
 * and cannot tolerate KV eventual consistency:
 * 1. A draft order built across multiple tool calls, auto-cleared by an alarm
 *    after 24 hours of inactivity.
 * 2. An exact per-user write rate limit (20 write-tool calls per 60 seconds).
 */
export class UserState extends DurableObject<Env> {
  async checkWriteRateLimit(): Promise<RateLimitDecision> {
    const now = Date.now();
    const cutoff = now - WRITE_RATE_LIMIT_WINDOW_MS;

    const existing =
      (await this.ctx.storage.get<number[]>(RATE_TIMESTAMPS_KEY)) ?? [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= WRITE_RATE_LIMIT_MAX) {
      const oldest = recent[0] ?? now;
      const retryAfterMs = Math.max(1_000, oldest + WRITE_RATE_LIMIT_WINDOW_MS - now);
      return {
        allowed: false,
        limit: WRITE_RATE_LIMIT_MAX,
        remaining: 0,
        used: recent.length,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }

    recent.push(now);
    await this.ctx.storage.put(RATE_TIMESTAMPS_KEY, recent);

    return {
      allowed: true,
      limit: WRITE_RATE_LIMIT_MAX,
      remaining: WRITE_RATE_LIMIT_MAX - recent.length,
      used: recent.length,
      retryAfterSeconds: 0,
    };
  }

  async checkReadRateLimit(): Promise<RateLimitDecision> {
    const now = Date.now();
    const cutoff = now - READ_RATE_LIMIT_WINDOW_MS;

    const existing =
      (await this.ctx.storage.get<number[]>(READ_RATE_TIMESTAMPS_KEY)) ?? [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= READ_RATE_LIMIT_MAX) {
      const oldest = recent[0] ?? now;
      const retryAfterMs = Math.max(1_000, oldest + READ_RATE_LIMIT_WINDOW_MS - now);
      return {
        allowed: false,
        limit: READ_RATE_LIMIT_MAX,
        remaining: 0,
        used: recent.length,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }

    recent.push(now);
    await this.ctx.storage.put(READ_RATE_TIMESTAMPS_KEY, recent);

    return {
      allowed: true,
      limit: READ_RATE_LIMIT_MAX,
      remaining: READ_RATE_LIMIT_MAX - recent.length,
      used: recent.length,
      retryAfterSeconds: 0,
    };
  }

  async getDraft(): Promise<DraftOrder | null> {
    const draft = await this.ctx.storage.get<DraftOrder>(DRAFT_KEY);
    if (!draft) return null;
    if (Date.now() >= Date.parse(draft.expiresAt)) {
      await this.ctx.storage.delete(DRAFT_KEY);
      return null;
    }
    return draft;
  }

  async addToDraft(patch: AddToDraftPatch): Promise<DraftOrder> {
    const now = Date.now();
    const existing = await this.getDraft();
    const itemsBySku = new Map<string, number>();

    if (existing) {
      for (const item of existing.items) {
        itemsBySku.set(item.sku, item.quantity);
      }
    }

    if (patch.items) {
      for (const item of patch.items) {
        const currentQty = itemsBySku.get(item.sku) ?? 0;
        itemsBySku.set(item.sku, currentQty + item.quantity);
      }
    }

    const updated: DraftOrder = {
      draftId: existing?.draftId ?? crypto.randomUUID(),
      customerEmail: patch.customerEmail ?? existing?.customerEmail,
      orderDate: patch.orderDate ?? existing?.orderDate,
      status: patch.status ?? existing?.status ?? "pending",
      items: Array.from(itemsBySku.entries()).map(([sku, quantity]) => ({
        sku,
        quantity,
      })),
      updatedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + DRAFT_TTL_MS).toISOString(),
    };

    await this.ctx.storage.put(DRAFT_KEY, updated);
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return updated;
  }

  async clearDraft(): Promise<{ cleared: boolean }> {
    const existed = (await this.ctx.storage.get<DraftOrder>(DRAFT_KEY)) != null;
    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
    return { cleared: existed };
  }

  override async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<DraftOrder>(DRAFT_KEY);
    if (!draft) return;
    if (Date.now() >= Date.parse(draft.expiresAt)) {
      await this.ctx.storage.delete(DRAFT_KEY);
    } else {
      await this.ctx.storage.setAlarm(Date.parse(draft.expiresAt));
    }
  }

  /**
   * Stores or updates this user's MCP Event subscription in their strongly
   * consistent Durable Object (`org:<orgId>:user:<userId>`).
   */
  async setEventSubscription(input: {
    eventTypes: EventType[];
    webhookUrl?: string;
  }): Promise<{ subscription: EventSubscription; newWebhookSecret?: string }> {
    const existing =
      await this.ctx.storage.get<EventSubscription>(EVENT_SUBSCRIPTION_KEY);
    const uniqueTypes = Array.from(new Set(input.eventTypes));

    let webhookUrl = input.webhookUrl;
    let webhookSecret = existing?.webhookSecret;
    let newWebhookSecret: string | undefined;

    if (webhookUrl) {
      // Generate a fresh HMAC signing secret whenever a webhook URL is newly set or changed
      if (!webhookSecret || existing?.webhookUrl !== webhookUrl) {
        webhookSecret = generateWebhookSecret();
        newWebhookSecret = webhookSecret;
      }
    } else {
      webhookUrl = undefined;
      webhookSecret = undefined;
    }

    const subscription: EventSubscription = {
      eventTypes: uniqueTypes,
      ...(webhookUrl ? { webhookUrl, webhookSecret } : {}),
      updatedAt: new Date().toISOString(),
    };

    await this.ctx.storage.put(EVENT_SUBSCRIPTION_KEY, subscription);
    return { subscription, newWebhookSecret };
  }

  async getEventSubscription(): Promise<EventSubscription | null> {
    return (
      (await this.ctx.storage.get<EventSubscription>(EVENT_SUBSCRIPTION_KEY)) ??
      null
    );
  }

  async clearEventSubscription(): Promise<{ cleared: boolean }> {
    const existed =
      (await this.ctx.storage.get<EventSubscription>(EVENT_SUBSCRIPTION_KEY)) !=
      null;
    await this.ctx.storage.delete(EVENT_SUBSCRIPTION_KEY);
    return { cleared: existed };
  }

  /**
   * Deduplicates `sales.threshold_reached` alerts per month and threshold.
   * Returns `true` ONLY the first time a given month crosses `threshold`;
   * subsequent orders in the same month return `false` so managers aren't spammed.
   */
  async claimThresholdNotification(
    monthKey: string,
    threshold: number,
  ): Promise<boolean> {
    const map =
      (await this.ctx.storage.get<Record<string, number>>(
        THRESHOLD_NOTIFIED_KEY,
      )) ?? {};

    const alreadyNotifiedThreshold = map[monthKey];
    if (
      alreadyNotifiedThreshold !== undefined &&
      alreadyNotifiedThreshold >= threshold
    ) {
      return false;
    }

    map[monthKey] = threshold;
    // Keep at most the most recent 24 months
    const keys = Object.keys(map).sort();
    while (keys.length > 24) {
      const oldest = keys.shift();
      if (oldest) delete map[oldest];
    }

    await this.ctx.storage.put(THRESHOLD_NOTIFIED_KEY, map);
    return true;
  }

  /**
   * Deduplicates event delivery by unique `eventId`.
   * Returns `{ isDuplicate: true }` if this user's DO has already processed `eventId`.
   */
  async recordSeenEventId(
    eventId: string,
  ): Promise<{ isDuplicate: boolean }> {
    const seen =
      (await this.ctx.storage.get<string[]>(SEEN_EVENT_IDS_KEY)) ?? [];
    if (seen.includes(eventId)) {
      return { isDuplicate: true };
    }
    seen.push(eventId);
    while (seen.length > MAX_SEEN_EVENT_IDS) {
      seen.shift();
    }
    await this.ctx.storage.put(SEEN_EVENT_IDS_KEY, seen);
    return { isDuplicate: false };
  }
}

/**
 * Always derives the Durable Object name from the verified OAuth tenant context
 * (`org:<orgId>:user:<userId>`), never from tool input.
 */
export function getUserStateStub(
  workerEnv: Env,
  tenant: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const objectName = tenantObjectName(tenant, "user");
  const id = workerEnv.USER_STATE.idFromName(objectName);
  return workerEnv.USER_STATE.get(id);
}

/**
 * Checks the per-user write rate limit (20 write-tool calls / minute).
 * Returns null if allowed, or an MCP error result instructing the model when
 * to retry if exceeded.
 */
export async function enforceWriteRateLimit(
  workerEnv: Env,
  tenant: Pick<TenantContext, "orgId" | "userId">,
): Promise<{
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} | null> {
  const stub = getUserStateStub(workerEnv, tenant);
  const decision = await stub.checkWriteRateLimit();
  if (decision.allowed) {
    return null;
  }

  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Rate limit exceeded: you have reached the limit of ${decision.limit} write-tool calls per minute (${decision.used}/${decision.limit} used). Do not retry immediately — wait ${decision.retryAfterSeconds} second(s) and then try again.`,
      },
    ],
  };
}

/**
 * Checks the per-user read rate limit (120 read-tool calls / minute).
 */
export async function enforceReadRateLimit(
  workerEnv: Env,
  tenant: Pick<TenantContext, "orgId" | "userId">,
): Promise<{
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} | null> {
  const stub = getUserStateStub(workerEnv, tenant);
  const decision = await stub.checkReadRateLimit();
  if (decision.allowed) {
    return null;
  }

  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Rate limit exceeded: you have reached the limit of ${decision.limit} read-tool calls per minute (${decision.used}/${decision.limit} used). Wait ${decision.retryAfterSeconds} second(s) and try again.`,
      },
    ],
  };
}
