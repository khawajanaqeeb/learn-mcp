Live MCP URL: https://learn-mcp-step-15.naqeebkns.workers.dev/mcp

Project Defence Video: https://youtu.be/VkEcp9gVE48

# Step 15: Events (`io.modelcontextprotocol/events`)

## Client Support Matrix Status

Per the official [MCP Extensions Client Support Matrix](https://modelcontextprotocol.io/extensions/client-matrix):
- **Claude (`claude.ai` / Claude Desktop):** No native MCP Events push support yet. All other server features (OAuth, tools, widgets, skills, Durable Objects, Queues, Workflows, Tasks) work normally, and the `list_recent_events`, `subscribe_events`, and `unsubscribe_events` fallback tools work end to end.
- **ChatGPT (Custom MCP Server):** Webhook-only Events support in the matrix. All server tools, widgets, and the `list_recent_events` / `subscribe_events` fallback tools work cleanly end to end.

## What Was Built

1. **Transactional Outbox (`db/migrations/012_event_outbox.sql`):**
   - Added `public.event_outbox` keyed by `(org_id, event_id)` with **Forced Row-Level Security** and least-privilege grants for `stockroom_connector` (`TRUNCATE` revoked).
   - Both `create_order` and `submit_draft` insert `order.created` (and `sales.threshold_reached` when monthly paid revenue crosses `company_settings.high_value_threshold` for the first time that month) inside the **same Postgres transaction** as the order write, then enqueue onto `EVENTS_QUEUE` only after `COMMIT`. A rolled-back order never emits an event, and a slow webhook never blocks order creation.
2. **Small, Actionable Event Payloads (`src/events.ts`):**
   - `order.created`: carries `orderId`, `orderCode`, `orderTotal`, `customerName`, `status`, and `orderDate` — never customer email, phone, address, or internal notes.
   - `sales.threshold_reached`: carries `month`, `monthlyTotal`, and `threshold`, with actionable next-step hints to start `generate_sales_report` (Step 14 Task) or open `get_sales_summary` (Step 9 chart widget).
   - Every event carries a unique `eventId` and verified tenant metadata (`orgId`, `tier`).
3. **Queue Delivery, Security & Deduplication (`src/event-handlers.ts`, `src/user-state.ts`, `src/index.ts`):**
   - `EVENTS_QUEUE` (`learn-mcp-step-15-events`) fans out each event only to active D1 members of the same company (`orgId`), re-checking live D1 membership at delivery time and dropping stale subscriptions immediately if a member was removed.
   - Deduplicates repeated deliveries by `eventId` (`recordSeenEventId`) and deduplicates `sales.threshold_reached` per month & threshold (`claimThresholdNotification`).
   - Strict SSRF guard (`validateWebhookUrl`) enforces `https://` only and blocks `localhost`, `.local`, `.internal`, single-label hosts, and private/loopback/metadata IPv4 & IPv6 addresses. Deliveries sign the JSON body with HMAC-SHA256 (`X-Stockroom-Signature`) and use `redirect: "manual"` to refuse all `3xx` redirects.
   - Registered `subscribe_events`, `unsubscribe_events`, and `list_recent_events` tools alongside MCP protocol handlers `events/subscribe`, `events/unsubscribe`, and `events/list`.

## Architectural Trade-Off: Per-User `UserState` DO vs. Per-Company DO

I kept event subscriptions, seen `eventId` history, and per-user threshold tracking inside each user's existing **`UserState` Durable Object** (`org:<orgId>:user:<userId>` from Step 11) rather than introducing a single company-wide Durable Object (`org:<orgId>`):
- **Why per-user `UserState` DO fits here:** Every user's subscription, webhook secret, and `eventId` dedup list stay isolated in their own strongly consistent object, with zero risk of one member's webhook secret leaking into another member's state and no hot-spot contention on a single company object.
- **The trade-off:** Fanning out a company-wide event like `sales.threshold_reached` requires querying D1 for the company's active `member` list first and then contacting each member's `UserState` DO. For small-to-medium Stockroom distributors, that extra D1 lookup is fast and gives us a free live membership check on every delivery. If a future enterprise tenant had thousands of concurrent subscribers, a dedicated per-company fan-out DO (or sharded subscriber table) would reduce fan-out hops at the cost of holding every member's subscription metadata in one object.

## Automated Verification

Ran `npx vitest run test/events.test.ts` inside the Cloudflare Workers runtime — **3/3 tests passed**:
1. SSRF URL rejection (`http://`, `localhost`, `127.0.0.1`, `10.0.0.1`, `172.16.x.x`, `192.168.x.x`, `169.254.169.254`, `[::1]`, `.internal`), `302` redirect refusal, and HMAC-SHA256 signature verification.
2. Transactional outbox emission (`order.created` without customer email + single `sales.threshold_reached` per month), Forced RLS cross-tenant isolation (Company B sees 0 events), and same-company-only webhook fan-out.
3. Duplicate `eventId` deduplication (`duplicate_ignored`) and live D1 membership revocation dropping a removed user's subscription (`not_member_dropped`).

## Live Testing & Screenshots

Tested live against `https://learn-mcp-step-15.naqeebkns.workers.dev/mcp` in both **Claude** (`claude1.png`–`claude8.png`) and **ChatGPT** (`chatgpt1.png`–`chatgpt9.png`):
- Subscribed to `order.created` and `sales.threshold_reached`,
- Created paid and pending orders to trigger both events,
- Verified events via `list_recent_events` and connected `sales.threshold_reached` to the monthly sales chart widget,
- Confirmed SSRF webhook rejection on `http://127.0.0.1/hook` and `https://127.0.0.1/hook`.

## Practice Questions

Practice: 1 B, 2 A, 3 D, 4 C, 5 B, 6 A, 7 D, 8 C, 9 B, 10 D, 11 A, 12 B, 13 A, 14 C, 15 D

## Reflection

- **What I learned:** I learned how to build server-initiated MCP Events (`order.created` and `sales.threshold_reached`) using the transactional outbox pattern in Neon with Forced RLS, asynchronous fan-out through Cloudflare Queues, per-user subscriptions and deduplication in Durable Objects, HMAC-SHA256 webhook signing with SSRF/no-redirect protection, and a `list_recent_events` fallback tool that works across Claude and ChatGPT today.
- **What was hard and how I got past it:** Hitting Cloudflare's 10-Hyperdrive free limit and seeing my background Miniflare queue consumer deduplicate the same `eventId` before my manual test call were both tricky at first, so I safely reused `learn-mcp-step-14-shared` with an additive-only `012_event_outbox.sql` migration and updated the fan-out isolation test to use a fresh `eventId` and poll-mode setup, getting all 3/3 Vitest tests to pass.
- **What I will learn next on my own:** Next I will explore how to combine webhook delivery with exponential backoff and dead-letter alerting for failing customer endpoints, and prepare for Step 16's full security hardening and threat modeling.
