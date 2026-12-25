import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const WRITE_RATE_LIMIT_MAX = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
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
