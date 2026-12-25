import type { SqlClient } from "./db";
import type { TenantDbBinding, TenantTier } from "./tenant";

/**
 * Supported MCP Events (`io.modelcontextprotocol/events`) emitted by Stockroom.
 *
 * 1. `order.created`
 *    Emitted inside the same Postgres transaction as `create_order` / `submit_draft`
 *    (transactional outbox pattern), then published asynchronously through
 *    `EVENTS_QUEUE`.
 *    Payload is intentionally small and actionable:
 *      - `orderId` (number)
 *      - `orderCode` (string, e.g. `ORD-0042`)
 *      - `orderTotal` (number)
 *      - `customerName` (string — display name only; NEVER email, phone, address, or notes)
 *      - `status` (`pending` | `paid` | `cancelled`)
 *      - `orderDate` (YYYY-MM-DD)
 *    If the model needs line items or customer contact details, it calls `list_orders`
 *    or `get_sales_summary` under normal auth and RLS checks.
 *
 * 2. `sales.threshold_reached`
 *    Emitted when a company's paid monthly revenue crosses its configured threshold
 *    (default: $5,000, configurable per company). Deduplicated per month & threshold
 *    so managers are alerted once rather than on every subsequent order.
 *    Payload:
 *      - `month` (YYYY-MM)
 *      - `monthlyTotal` (number)
 *      - `threshold` (number)
 *    Actionable follow-up: the model can start a `generate_sales_report` task (Step 14)
 *    or render the interactive sales chart widget (Step 9).
 */
export const EVENT_TYPES = ["order.created", "sales.threshold_reached"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const DEFAULT_MONTHLY_SALES_THRESHOLD = 5000;

export interface OrderCreatedPayload {
  orderId: string;
  orderCode: string;
  orderTotal: number;
  customerName: string;
  status: string;
  orderDate: string;
}

export interface SalesThresholdReachedPayload {
  month: string;
  monthlyTotal: number;
  threshold: number;
}

export type StockroomEventPayload =
  | OrderCreatedPayload
  | SalesThresholdReachedPayload;

/**
 * Standard event envelope delivered to subscribers (push, webhook, or poll fallback).
 * Always carries a unique `eventId` so duplicate deliveries are harmlessly ignored,
 * plus the verified tenant metadata (`orgId`, `tier`) checked at delivery time.
 */
export interface StockroomEventEnvelope {
  eventId: string;
  eventType: EventType;
  occurredAt: string;
  tenant: {
    orgId: string;
    tier: TenantTier;
  };
  payload: StockroomEventPayload;
}

/**
 * Message shape placed onto `EVENTS_QUEUE` AFTER the Postgres transaction commits.
 * Carries the full Step 7 tenant routing envelope so the queue consumer can verify
 * membership and update the company's `event_outbox` row under Forced RLS.
 */
export interface EventQueueMessage {
  kind: "stockroom.event";
  eventId: string;
  eventType: EventType;
  occurredAt: string;
  orgId: string;
  tier: TenantTier;
  dbBinding: TenantDbBinding;
  createdByUserId: string;
  payload: StockroomEventPayload;
}

export interface EventOutboxRow extends Record<string, unknown> {
  org_id: string;
  event_id: string;
  event_type: EventType;
  payload_json: StockroomEventPayload;
  status: "pending" | "queued" | "delivered" | "failed";
  created_by_user_id: string;
  delivery_attempts: number;
  delivered_count: number;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
}

export interface WebhookValidationResult {
  ok: boolean;
  url?: string;
  error?: string;
}

function isPrivateOrLocalIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;

  const [a, b] = nums;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  return false;
}

function isPrivateOrLocalIpv6(host: string): boolean {
  const stripped = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!stripped.includes(":")) return false;
  if (stripped === "::" || stripped === "::1") return true;
  if (stripped.startsWith("fe80:")) return true; // link-local
  if (stripped.startsWith("fc") || stripped.startsWith("fd")) return true; // ULA fc00::/7
  if (stripped.startsWith("::ffff:")) {
    // IPv4-mapped IPv6 address (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    const tail = stripped.slice("::ffff:".length);
    if (isPrivateOrLocalIpv4(tail)) return true;
    // Reject any IPv4-mapped IPv6 literal to avoid hex bypasses
    return true;
  }
  return false;
}

/**
 * Strict SSRF validation for user-supplied webhook URLs:
 * - `https:` scheme only (never `http:`, `file:`, etc.)
 * - No embedded username/password credentials
 * - Blocks `localhost`, `.localhost`, `.local`, `.internal`, `metadata.google.internal`
 * - Blocks private, loopback, link-local, and CGNAT IPv4/IPv6 literals
 *
 * Called both at subscription time and again immediately before delivery.
 */
export function validateWebhookUrl(rawUrl: string): WebhookValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "Webhook URL cannot be empty." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Webhook URL is not a valid URL." };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      error: "Webhook URL must use https:// (plain http:// and other schemes are rejected).",
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "Webhook URL must not contain embedded credentials.",
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "metadata.google.internal" ||
    hostname === "ip6-localhost" ||
    hostname === "ip6-loopback"
  ) {
    return {
      ok: false,
      error: `Webhook host "${hostname}" is a local or internal address and is blocked.`,
    };
  }

  if (isPrivateOrLocalIpv4(hostname) || isPrivateOrLocalIpv6(hostname)) {
    return {
      ok: false,
      error: `Webhook host "${hostname}" is a private or loopback IP address and is blocked.`,
    };
  }

  // Reject single-label hostnames (e.g. https://intranet/hook) that lack a public TLD
  if (!hostname.includes(".")) {
    return {
      ok: false,
      error: `Webhook host "${hostname}" must be a fully qualified public domain name.`,
    };
  }

  return { ok: true, url: parsed.toString() };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Generates a cryptographically random 32-byte hex secret shared with a
 * webhook subscriber at subscription time for HMAC-SHA256 verification.
 */
export function generateWebhookSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `whsec_${bytesToHex(bytes)}`;
}

/**
 * Computes `sha256=<hex>` HMAC-SHA256 signature over the exact JSON body.
 */
export async function signWebhookPayload(
  secret: string,
  body: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return `sha256=${bytesToHex(new Uint8Array(sigBuffer))}`;
}

/**
 * Constant-time verification helper for webhook receivers and automated tests.
 */
export async function verifyWebhookSignature(
  secret: string,
  body: string,
  signatureHeader: string,
): Promise<boolean> {
  const expected = await signWebhookPayload(secret, body);
  if (expected.length !== signatureHeader.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ signatureHeader.charCodeAt(i);
  }
  return diff === 0;
}

export interface WebhookDeliveryResult {
  ok: boolean;
  status: number;
  error?: string;
}

/**
 * Delivers one signed event envelope to a subscriber's webhook URL.
 * - Re-validates the URL against SSRF rules before sending.
 * - Sets `redirect: "manual"` and refuses any 3xx redirect so an attacker
 *   cannot bounce a public URL into an internal/private address.
 */
export async function deliverWebhookEvent(
  webhookUrl: string,
  webhookSecret: string,
  envelope: StockroomEventEnvelope,
  fetchFn: typeof fetch = fetch,
): Promise<WebhookDeliveryResult> {
  const check = validateWebhookUrl(webhookUrl);
  if (!check.ok || !check.url) {
    return { ok: false, status: 0, error: check.error ?? "Invalid webhook URL." };
  }

  const body = JSON.stringify(envelope);
  const signature = await signWebhookPayload(webhookSecret, body);

  try {
    const response = await fetchFn(check.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        "X-Stockroom-Event-Id": envelope.eventId,
        "X-Stockroom-Event-Type": envelope.eventType,
        "X-Stockroom-Signature": signature,
      },
      body,
    });

    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        status: response.status,
        error: "Webhook returned a redirect (3xx); redirects are refused to prevent SSRF.",
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: `Webhook endpoint returned HTTP ${response.status}.`,
      };
    }

    return { ok: true, status: response.status };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : "Webhook delivery failed.",
    };
  }
}

/**
 * Inserts an event into `public.event_outbox` inside the caller's existing
 * `forTenant` transaction. Because it uses `ON CONFLICT (org_id, event_id) DO NOTHING`,
 * retries are completely idempotent.
 */
export async function insertOutboxEvent(
  client: SqlClient,
  params: {
    orgId: string;
    eventId: string;
    eventType: EventType;
    payload: StockroomEventPayload;
    createdByUserId: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO public.event_outbox (
       org_id, event_id, event_type, payload_json, status, created_by_user_id
     )
     VALUES ($1, $2, $3, $4::jsonb, 'pending', $5)
     ON CONFLICT (org_id, event_id) DO NOTHING`,
    [
      params.orgId,
      params.eventId,
      params.eventType,
      JSON.stringify(params.payload),
      params.createdByUserId,
    ],
  );
}

/**
 * Updates delivery tracking metadata on an outbox row under Forced RLS.
 */
export async function updateOutboxEventStatus(
  client: SqlClient,
  params: {
    orgId: string;
    eventId: string;
    status: "queued" | "delivered" | "failed";
    incrementAttempts?: boolean;
    deliveredCount?: number;
    lastError?: string | null;
  },
): Promise<void> {
  await client.query(
    `UPDATE public.event_outbox
        SET status = $3,
            delivery_attempts = delivery_attempts + $4,
            delivered_count = COALESCE($5, delivered_count),
            last_error = $6,
            delivered_at = CASE WHEN $3 = 'delivered' THEN now() ELSE delivered_at END
      WHERE org_id = $1 AND event_id = $2`,
    [
      params.orgId,
      params.eventId,
      params.status,
      params.incrementAttempts ? 1 : 0,
      params.deliveredCount ?? null,
      params.lastError ?? null,
    ],
  );
}

/**
 * Queries recent events for the current tenant (Forced RLS guarantees a company
 * can only ever read its own outbox rows). Used by `list_recent_events` (fallback)
 * and the `events/list` protocol handler.
 */
export async function listRecentEventsFromDb(
  client: SqlClient,
  opts: {
    eventType?: EventType;
    limit?: number;
  } = {},
): Promise<EventOutboxRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  if (opts.eventType) {
    const res = await client.query<EventOutboxRow>(
      `SELECT org_id, event_id, event_type, payload_json, status,
              created_by_user_id, delivery_attempts, delivered_count,
              last_error, created_at::text, delivered_at::text
         FROM public.event_outbox
        WHERE event_type = $1
        ORDER BY created_at DESC
        LIMIT $2`,
      [opts.eventType, limit],
    );
    return res.rows;
  }

  const res = await client.query<EventOutboxRow>(
    `SELECT org_id, event_id, event_type, payload_json, status,
            created_by_user_id, delivery_attempts, delivered_count,
            last_error, created_at::text, delivered_at::text
       FROM public.event_outbox
      ORDER BY created_at DESC
      LIMIT $1`,
    [limit],
  );
  return res.rows;
}

/**
 * Queries this company's total paid revenue for a given `YYYY-MM` month inside
 * the caller's active `forTenant` transaction.
 */
export async function getMonthlyPaidTotal(
  client: SqlClient,
  orgId: string,
  month: string,
): Promise<number> {
  const res = await client.query<{ total: string }>(
    `SELECT COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::text AS total
       FROM public.orders o
       INNER JOIN public.order_items oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
        AND o.status = 'paid'
        AND to_char(o.order_date, 'YYYY-MM') = $2`,
    [orgId, month],
  );
  return Number(res.rows[0]?.total ?? 0);
}

/**
 * Checks whether a `sales.threshold_reached` event has already been recorded in
 * `public.event_outbox` for this company, month, and threshold (or higher).
 */
export async function hasThresholdEventBeenEmitted(
  client: SqlClient,
  orgId: string,
  month: string,
  threshold: number,
): Promise<boolean> {
  const res = await client.query<{ found: number }>(
    `SELECT 1 AS found
       FROM public.event_outbox
      WHERE org_id = $1
        AND event_type = 'sales.threshold_reached'
        AND payload_json->>'month' = $2
        AND (payload_json->>'threshold')::numeric >= $3
      LIMIT 1`,
    [orgId, month, threshold],
  );
  return res.rows.length > 0;
}

/**
 * Returns a concise, model-friendly next-step suggestion for an event,
 * connecting MCP Events to Step 9 widgets and Step 14 Tasks.
 */
export function suggestActionForEvent(event: {
  eventType: EventType;
  payload: StockroomEventPayload;
}): string {
  if (event.eventType === "sales.threshold_reached") {
    const p = event.payload as SalesThresholdReachedPayload;
    const year = Number(p.month.slice(0, 4)) || new Date().getUTCFullYear();
    return `Monthly revenue for ${p.month} reached $${p.monthlyTotal.toFixed(2)} (threshold: $${p.threshold.toFixed(2)}). You can start a background report task with generate_sales_report(year=${year}) or show the interactive chart with get_sales_summary.`;
  }
  const p = event.payload as OrderCreatedPayload;
  return `Order ${p.orderCode} ($${p.orderTotal.toFixed(2)}, ${p.status}) was created for ${p.customerName}. You can inspect full line items with list_orders.`;
}
