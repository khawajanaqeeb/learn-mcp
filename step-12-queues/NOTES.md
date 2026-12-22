Live MCP URL: https://learn-mcp-step-12.naqeebkns.workers.dev/mcp

Demo Video: https://youtu.be/DN7n6CEYmek

# Step 12 — Background Work with Cloudflare Queues

## What Was Built

- **Queues & Dead-Letter Queue (`wrangler.jsonc`):**
  - Created `learn-mcp-step-12-order-imports` (bound as producer `ORDER_IMPORTS_QUEUE` and consumer with `max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 3`, and `dead_letter_queue: "learn-mcp-step-12-order-imports-dlq"`).
  - Created and bound `learn-mcp-step-12-order-imports-dlq` as a consumer on the same Worker so messages that exhaust retries mark their rows failed and let the import finish instead of hanging forever.
- **Database Schema (`db/migrations/009_bulk_imports.sql` on `learn-mcp-2` `step-12`):**
  - Created `public.imports` and `public.import_row_results` (`PRIMARY KEY (org_id, import_id, row_number)`) under **Forced Row-Level Security** with least-privilege grants for `stockroom_connector` (`TRUNCATE` revoked).
- **Producer & Status Tools (`src/imports.ts` & `src/index.ts`):**
  - `bulk_import_orders`: validates CSV size (max 200 KB / 1,000 rows) and required header (`customer_email,sku,quantity,order_date,status`), creates a Neon `imports` row, chunks rows into batches of 50 wrapped in a verified `TenantEnvelope` (`orgId`, `userId`, `requestId`), sends them via `ORDER_IMPORTS_QUEUE.sendBatch(...)`, and returns `importId` immediately (rate-limited at 20 writes/min).
  - `get_import_status`: returns `succeededRows`, `failedRows`, `pendingRows`, `isFinished`, and up to 15 compact `failureSamples` (row number + reason) strictly for the signed-in user's imports (or company admins).
- **Idempotent Queue Consumer + Live Authority Check (`queue()` handler in `src/index.ts`):**
  - Re-checks live D1 `member` status before writing each batch — if the user was removed mid-import, stops and marks the import `refused` with a reason.
  - Inserts valid orders through `forTenant` (Forced RLS) and records every row in `import_row_results` with `ON CONFLICT (org_id, import_id, row_number) DO NOTHING`, so at-least-once redeliveries never create duplicate orders.
  - Uses per-message `ack()` for completed/validation-error batches and `retry()` only for transient DB/network errors.

## Looking Ahead: MCP File Uploads Extension

- Right now `bulk_import_orders` accepts CSV text inline (capped at 200 KB / 1,000 rows) because tool arguments travel through the model's context window.
- Once clients support MCP's experimental **File Uploads** extension, `bulk_import_orders` will return a short-lived pre-signed upload URL pointing to **Cloudflare R2** under a tenant-scoped key (`org:<orgId>:imports/<importId>.csv`). The client will upload the raw file directly to R2 over HTTPS (bypassing the model's context completely), and the queue consumer will stream and batch-import rows directly from R2 under the verified `TenantEnvelope`.

## Automated Tests (`test/queues.test.ts`)

- **`test/queues.test.ts` — 3/3 passed:**
  1. Delivered a 4-row batch (2 valid, 2 bad) **twice** to prove 100% idempotency (exactly 2 orders in Neon, zero duplicates), accurate per-row failure reporting, and tenant isolation (Company B blocked from reading Company A's `importId`).
  2. Removed the user from D1 **mid-import** between Batch 1 and Batch 2 — proved Batch 2 was refused (`status: "refused"`) and wrote zero additional rows.
  3. Delivered an exhausted batch to `learn-mcp-step-12-order-imports-dlq` — proved rows were marked failed and the import completed cleanly (`isFinished: true`).

## Live Testing & Screenshots

- Deployed to `https://learn-mcp-step-12.naqeebkns.workers.dev/mcp` and tested live in both **Claude** (`claude1.png`–`claude3.png`) and **ChatGPT** (`chatgpt1.png`–`chatgpt6.png`) with a 5-row CSV containing 3 valid rows and 2 deliberately bad rows (invalid date + unknown SKU), confirming immediate `importId` return and accurate `get_import_status` reporting.

## Practice Questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 D, 6 B, 7 A, 8 C, 9 D, 10 A, 11 B, 12 A, 13 B, 14 D, 15 C

## Reflection

- **What I learned:** I learned how to offload bulk CSV order imports to Cloudflare Queues inside the same Worker that serves `/mcp`, splitting rows into 50-row batches wrapped in a verified `TenantEnvelope`, processing them idempotently using a `(org_id, import_id, row_number)` key under Forced RLS, re-checking live D1 membership before writing, handling exhausted batches with a dead-letter queue consumer, and reporting compact per-row status through `get_import_status`.
- **What was hard and how I got past it:** When I started Step 12, my original Neon project `learn-mcp` had reached the 10-branch free limit, so I created a second free Neon project (`learn-mcp-2`) and applied all 9 migrations cleanly without touching any earlier deployed step. Testing at-least-once delivery and mid-import user removal in `test/queues.test.ts` also forced me to separate permanent row validation errors (recorded and acked) from transient database errors (retried until the DLQ).
- **What I will learn next on my own:** Next, I want to learn how to orchestrate multi-step durable jobs with waits and automatic step checkpointing using Cloudflare Workflows in Step 13.
