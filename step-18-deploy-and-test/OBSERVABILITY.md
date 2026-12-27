# Stockroom MCP Server — Observability Runbook

> **Worker:** `learn-mcp-step-17` (`https://learn-mcp-step-17.naqeebkns.workers.dev/mcp`)  
> **Config:** `wrangler.jsonc` (`observability.logs.enabled = true`, `observability.traces.enabled = true`, `head_sampling_rate = 1`)

---

## 1. What We Log (and What We Never Log)

Every instrumented tool call emits a single structured JSON line (`kind: "mcp.tool.call"`):
- `service`, `ts`, `tool`, `orgId`, `userId`, `requestId`, `traceId`, `durationMs`, `outcome` (`ok | error | denied | rate_limited | confirmation_required`), and `errorType` (if failed).

Every database transaction, queue publish/consume, and workflow launch emits a custom span (`kind: "mcp.span"`):
- `spanName` (e.g. `db.forTenant`, `queue.publish.events`, `queue.consume.events`, `workflow.sales_report`), `spanId`, `traceId`, `orgId`, `durationMs`, `status`, and sanitized non-PII `attributes`.

**Strictly excluded from all logs and spans:** Bearer tokens, `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, Postgres connection strings, `whsec_*` webhook secrets, customer emails, phone numbers, addresses, and raw free-text arguments (`sanitizeSpanAttributes` + `redactSecrets`).

---

## 2. Where to Look When Something Breaks

| Symptom | Where to Look First | What to Check |
| --- | --- | --- |
| **"A tool call failed or returned 401/403"** | Cloudflare Dashboard → **Workers & Pages → `learn-mcp-step-17` → Observability → Logs** (or `npx cf observability tail`) | Filter by `kind = "mcp.tool.call"` and `outcome = "denied"` or `"error"`. Check `errorType`, `orgId`, and `userId`, then cross-check `list_audit_log` for persistent security trail. |
| **"Order creation or listing is slow (> 3s)"** | **Observability → Traces** (or filter `kind = "mcp.span"`, `spanName = "db.forTenant"`) | Compare `db.forTenant` `durationMs` against total tool `durationMs`. If `db.forTenant` dominates, check Neon branch cold-start/wake time and Hyperdrive connection pooling health. |
| **"A bulk import or event never finished"** | Filter logs by `traceId` or `spanName = "queue.consume.events"` + Cloudflare **Queues → `learn-mcp-step-17-order-imports-dlq`** | Follow the shared `traceId` from producer (`queue.publish.*`) to consumer (`queue.consume.*`). Check if live D1 membership revocation caused a clean refusal (`not_member_dropped`) or if transient DB errors exhausted retries into the DLQ. |
| **"A sales report task is stuck"** | Cloudflare **Workflows → `learn-mcp-step-17-sales-report`** + `get_report_status` | Check whether the Workflow is paused at `wait-for-approval` (`awaiting_approval`) or `input_required` (multi-year confirmation), or check `error_message` / `refused_reason` in `public.sales_reports`. |
| **"Traffic spike or rate-limit complaints"** | **Workers Metrics & Analytics** (Requests, Error rate, CPU time p95/p99) + filter `outcome = "rate_limited"` | Confirm whether one `userId` is hitting the 20 writes/min or 120 reads/min Durable Object sliding window. |

---

## 3. Useful CLI Commands

```powershell
# Live tail structured JSON logs and spans from the deployed Worker
npx wrangler tail learn-mcp-step-17 --format pretty

# Query stored Workers Logs & telemetry via Cloudflare CLI (cf 1.0)
npx cf observability tail learn-mcp-step-17
npx cf o11y telemetry query --worker learn-mcp-step-17
```
