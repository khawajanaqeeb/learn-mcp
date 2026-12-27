import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import {
  deliverWebhookEvent,
  EVENT_TYPES,
  getMonthlyPaidTotal,
  hasThresholdEventBeenEmitted,
  insertOutboxEvent,
  listRecentEventsFromDb,
  suggestActionForEvent,
  updateOutboxEventStatus,
  validateWebhookUrl,
  type EventQueueMessage,
  type EventType,
  type OrderCreatedPayload,
  type SalesThresholdReachedPayload,
  type StockroomEventEnvelope,
} from "./events";
import {
  createOrder,
  getCompanySettingsFromDb,
  type CreatedOrderResult,
  type CreateOrderInput,
} from "./sales-queries";
import { getTenantContext, type TenantContext } from "./tenant";
import { withSpan } from "./observability";
import { getUserStateStub } from "./user-state";

const EventsSubscribeParamsSchema = z.object({
  eventTypes: z.array(z.enum(EVENT_TYPES)).min(1),
  webhookUrl: z.string().url().optional(),
});

const EventsUnsubscribeParamsSchema = z.object({}).optional();

const EventsListParamsSchema = z
  .object({
    eventType: z.enum(EVENT_TYPES).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .optional();

/**
 * Creates a sales order AND writes its domain events (`order.created`, plus
 * `sales.threshold_reached` if monthly paid revenue crosses the company's
 * threshold for the first time this month) into `public.event_outbox` in the
 * SAME Postgres transaction (the transactional outbox pattern).
 *
 * Events are enqueued onto `EVENTS_QUEUE` ONLY AFTER the Postgres transaction
 * commits, so:
 * - A rolled-back order never announces an event.
 * - A slow subscriber webhook never blocks `create_order` / `submit_draft`.
 * - A failed queue send after commit still leaves the event durably recorded
 *   in `public.event_outbox`.
 */
export async function createOrderWithEvents(
  workerEnv: Env,
  tenant: TenantContext,
  input: CreateOrderInput,
): Promise<
  | {
      ok: true;
      order: CreatedOrderResult;
      emittedEvents: Array<{
        eventId: string;
        eventType: EventType;
        suggestedAction: string;
      }>;
    }
  | { ok: false; error: string }
> {
  const txResult = await forTenant(workerEnv, tenant, async (client) => {
    const created = await createOrder(client, tenant.orgId, input);
    if (!created.ok) {
      return { ok: false as const, error: created.error };
    }

    const order = created.order;
    const occurredAt = new Date().toISOString();
    const outboxMessages: EventQueueMessage[] = [];

    // 1. Always write `order.created` into the transactional outbox
    const orderEventId = `evt_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const orderPayload: OrderCreatedPayload = {
      orderId: order.orderId,
      orderCode: order.orderCode,
      orderTotal: order.orderTotal,
      customerName: order.customerName,
      status: order.status,
      orderDate: order.orderDate,
    };

    await insertOutboxEvent(client, {
      orgId: tenant.orgId,
      eventId: orderEventId,
      eventType: "order.created",
      payload: orderPayload,
      createdByUserId: tenant.userId,
    });

    outboxMessages.push({
      kind: "stockroom.event",
      eventId: orderEventId,
      eventType: "order.created",
      occurredAt,
      orgId: tenant.orgId,
      tier: tenant.tier,
      dbBinding: tenant.dbBinding,
      createdByUserId: tenant.userId,
      payload: orderPayload,
    });

    // 2. If this order is paid, check whether monthly paid revenue crossed the threshold
    if (order.status === "paid") {
      const month = order.orderDate.slice(0, 7);
      const settings = await getCompanySettingsFromDb(client, tenant.orgId);
      const threshold = settings.highValueThreshold;
      const monthlyTotal = await getMonthlyPaidTotal(client, tenant.orgId, month);

      if (threshold > 0 && monthlyTotal >= threshold) {
        const alreadyEmitted = await hasThresholdEventBeenEmitted(
          client,
          tenant.orgId,
          month,
          threshold,
        );
        if (!alreadyEmitted) {
          const thresholdEventId = `evt_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
          const thresholdPayload: SalesThresholdReachedPayload = {
            month,
            monthlyTotal,
            threshold,
          };

          await insertOutboxEvent(client, {
            orgId: tenant.orgId,
            eventId: thresholdEventId,
            eventType: "sales.threshold_reached",
            payload: thresholdPayload,
            createdByUserId: tenant.userId,
          });

          outboxMessages.push({
            kind: "stockroom.event",
            eventId: thresholdEventId,
            eventType: "sales.threshold_reached",
            occurredAt,
            orgId: tenant.orgId,
            tier: tenant.tier,
            dbBinding: tenant.dbBinding,
            createdByUserId: tenant.userId,
            payload: thresholdPayload,
          });
        }
      }
    }

    return {
      ok: true as const,
      order,
      outboxMessages,
    };
  });

  if (!txResult.ok) {
    return txResult;
  }

  // Publish to Cloudflare Queue ONLY AFTER Postgres COMMIT succeeded
  for (const msg of txResult.outboxMessages) {
    try {
      await withSpan(
        "queue.publish.events",
        {
          traceId: tenant.requestId.replace(/-/g, ""),
          orgId: tenant.orgId,
          attributes: { eventType: msg.eventType, eventId: msg.eventId },
        },
        () => workerEnv.EVENTS_QUEUE.send(msg),
      );
      await forTenant(workerEnv, tenant, (client) =>
        updateOutboxEventStatus(client, {
          orgId: tenant.orgId,
          eventId: msg.eventId,
          status: "queued",
        }),
      );
    } catch (err) {
      // Event stays safely in `public.event_outbox` as 'pending' even if queue send fails
      console.error(`Failed to enqueue event ${msg.eventId}:`, err);
    }
  }

  return {
    ok: true,
    order: txResult.order,
    emittedEvents: txResult.outboxMessages.map((m) => ({
      eventId: m.eventId,
      eventType: m.eventType,
      suggestedAction: suggestActionForEvent({
        eventType: m.eventType,
        payload: m.payload,
      }),
    })),
  };
}

export interface SubscriberDeliveryOutcome {
  delivered: boolean;
  reason:
    | "delivered_webhook"
    | "delivered_poll_state"
    | "not_member_dropped"
    | "not_subscribed"
    | "duplicate_ignored"
    | "threshold_already_notified"
    | "webhook_failed";
  error?: string;
}

/**
 * Attempts to deliver a single event envelope to ONE user's `UserState` Durable Object.
 *
 * Security & correctness checks enforced on EVERY delivery:
 * 1. Tenant match: `envelope.tenant.orgId` MUST equal `targetOrgId`.
 * 2. Live D1 membership re-check: if the user was removed from the company,
 *    their stale subscription is immediately cleared and nothing is delivered.
 * 3. Deduplication by `eventId`: a repeated delivery is harmlessly ignored.
 * 4. Threshold deduplication: `sales.threshold_reached` alerts each user at most
 *    once per month per threshold.
 * 5. Signed webhook delivery with SSRF guard + `redirect: "manual"`.
 */
export async function deliverEventToSubscriber(
  workerEnv: Env,
  targetOrgId: string,
  targetUserId: string,
  envelope: StockroomEventEnvelope,
  fetchFn: typeof fetch = fetch,
): Promise<SubscriberDeliveryOutcome> {
  if (envelope.tenant.orgId !== targetOrgId) {
    return { delivered: false, reason: "not_subscribed" };
  }

  const stub = getUserStateStub(workerEnv, {
    orgId: targetOrgId,
    userId: targetUserId,
  });

  // Live D1 membership check before delivering anything
  const membership = await workerEnv.AUTH_DB.prepare(
    "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
  )
    .bind(targetOrgId, targetUserId)
    .first<{ role: string }>();

  if (!membership) {
    await stub.clearEventSubscription();
    return { delivered: false, reason: "not_member_dropped" };
  }

  const subscription = await stub.getEventSubscription();
  if (!subscription || !subscription.eventTypes.includes(envelope.eventType)) {
    return { delivered: false, reason: "not_subscribed" };
  }

  const dedup = await stub.recordSeenEventId(envelope.eventId);
  if (dedup.isDuplicate) {
    return { delivered: false, reason: "duplicate_ignored" };
  }

  if (envelope.eventType === "sales.threshold_reached") {
    const p = envelope.payload as SalesThresholdReachedPayload;
    const claimed = await stub.claimThresholdNotification(p.month, p.threshold);
    if (!claimed) {
      return { delivered: false, reason: "threshold_already_notified" };
    }
  }

  if (subscription.webhookUrl && subscription.webhookSecret) {
    const res = await deliverWebhookEvent(
      subscription.webhookUrl,
      subscription.webhookSecret,
      envelope,
      fetchFn,
    );
    if (!res.ok) {
      return {
        delivered: false,
        reason: "webhook_failed",
        error: res.error,
      };
    }
    return { delivered: true, reason: "delivered_webhook" };
  }

  return { delivered: true, reason: "delivered_poll_state" };
}

/**
 * Processes one `EventQueueMessage` from `EVENTS_QUEUE`:
 * fans out ONLY to active D1 members of `msg.orgId`, delivers via each user's
 * `UserState` Durable Object, and marks the outbox row `delivered`.
 */
export async function deliverQueuedEvent(
  workerEnv: Env,
  msg: EventQueueMessage,
  fetchFn: typeof fetch = fetch,
): Promise<{
  deliveredCount: number;
  failedWebhooks: number;
}> {
  return withSpan(
    "queue.consume.events",
    {
      orgId: msg.orgId,
      attributes: { eventType: msg.eventType, eventId: msg.eventId },
    },
    async () => {
      const envelope: StockroomEventEnvelope = {
        eventId: msg.eventId,
        eventType: msg.eventType,
        occurredAt: msg.occurredAt,
        tenant: {
          orgId: msg.orgId,
          tier: msg.tier,
        },
        payload: msg.payload,
      };

      // Find active members of THIS company only
      const memberRes = await workerEnv.AUTH_DB.prepare(
        "SELECT userId FROM member WHERE organizationId = ?",
      )
        .bind(msg.orgId)
        .all<{ userId: string }>();

      const members = memberRes.results ?? [];
      let deliveredCount = 0;
      let failedWebhooks = 0;
      let lastError: string | null = null;

      for (const m of members) {
        const outcome = await deliverEventToSubscriber(
          workerEnv,
          msg.orgId,
          m.userId,
          envelope,
          fetchFn,
        );
        if (outcome.delivered) {
          deliveredCount += 1;
        } else if (outcome.reason === "webhook_failed") {
          failedWebhooks += 1;
          lastError = outcome.error ?? "Webhook delivery failed.";
        }
      }

      await forTenant(
        workerEnv,
        { orgId: msg.orgId, dbBinding: msg.dbBinding },
        (client) =>
          updateOutboxEventStatus(client, {
            orgId: msg.orgId,
            eventId: msg.eventId,
            status: failedWebhooks > 0 && deliveredCount === 0 ? "failed" : "delivered",
            incrementAttempts: true,
            deliveredCount,
            lastError,
          }),
      );

      return { deliveredCount, failedWebhooks };
    },
  );
}

/**
 * Registers MCP Events extension JSON-RPC handlers (`events/subscribe`,
 * `events/unsubscribe`, `events/list`) on the low-level MCP server.
 */
export function attachEventsHandlers(server: McpServer, workerEnv: Env): void {
  const lowLevel = server.server;

  lowLevel.setRequestHandler(
    "events/subscribe",
    { params: EventsSubscribeParamsSchema },
    async ({ eventTypes, webhookUrl }) => {
      const tenant = getTenantContext();
      let validatedUrl: string | undefined;
      if (webhookUrl) {
        const check = validateWebhookUrl(webhookUrl);
        if (!check.ok || !check.url) {
          throw new Error(check.error ?? "Invalid webhook URL.");
        }
        validatedUrl = check.url;
      }

      const stub = getUserStateStub(workerEnv, tenant);
      const { subscription, newWebhookSecret } =
        await stub.setEventSubscription({
          eventTypes,
          webhookUrl: validatedUrl,
        });

      return {
        subscribed: true,
        organizationId: tenant.orgId,
        eventTypes: subscription.eventTypes,
        deliveryMode: subscription.webhookUrl ? "webhook" : "poll",
        webhookUrl: subscription.webhookUrl ?? null,
        ...(newWebhookSecret ? { webhookSecret: newWebhookSecret } : {}),
        updatedAt: subscription.updatedAt,
      };
    },
  );

  lowLevel.setRequestHandler(
    "events/unsubscribe",
    { params: EventsUnsubscribeParamsSchema },
    async () => {
      const tenant = getTenantContext();
      const stub = getUserStateStub(workerEnv, tenant);
      const { cleared } = await stub.clearEventSubscription();
      return {
        unsubscribed: true,
        cleared,
        organizationId: tenant.orgId,
      };
    },
  );

  lowLevel.setRequestHandler(
    "events/list",
    { params: EventsListParamsSchema },
    async (params) => {
      const tenant = getTenantContext();
      const rows = await forTenant(workerEnv, tenant, (client) =>
        listRecentEventsFromDb(client, {
          eventType: params?.eventType,
          limit: params?.limit ?? 20,
        }),
      );

      return {
        events: rows.map((row) => ({
          eventId: row.event_id,
          eventType: row.event_type,
          occurredAt: row.created_at,
          status: row.status,
          tenant: {
            orgId: row.org_id,
            tier: tenant.tier,
          },
          payload: row.payload_json,
          suggestedAction: suggestActionForEvent({
            eventType: row.event_type,
            payload: row.payload_json,
          }),
        })),
      };
    },
  );
}
