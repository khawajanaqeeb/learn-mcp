# Security & Threat Model — Stockroom Inventory (`learn-mcp-step-21`)

This document describes the threat model, implemented defenses, and incident/rotation runbook for **Stockroom Inventory**, an AI-native multi-tenant MCP App built on Cloudflare Workers, Better Auth (D1), Neon Postgres (Forced RLS), Durable Objects, and MCP Apps widgets.

## 1. Security Boundaries

- **Identity & Tenancy Boundary:** Every `/mcp` request requires an OAuth 2.1 Bearer JWT issued by this Worker (`validateTokenClaims` checks `iss`, `aud === ${baseURL}/mcp`, and `exp`). `orgId` and `userId` come strictly from verified JWT claims (`org_id`, `sub`), never from tool arguments. Active membership and live `role` (`admin` / `member`) are re-checked in D1 on every request.
- **Database Boundary:** Every business query runs inside `forTenant(env, tenant, ...)` which executes `BEGIN` + `SELECT set_config('app.tenant_id', $1, true)` on a dedicated transaction using the non-superuser `stockroom_connector` role. All 6 `inv_*` tables and `audit_log` have `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
- **Per-User State Boundary:** `PoDraftState` Durable Objects are addressed strictly by `org:<orgId>:user:<userId>` via `tenantObjectName(tenant, "user")`. Drafts auto-expire after 24 hours via Durable Object Alarm.
- **UI Widget Boundary:** All 4 React MCP Apps widgets (`stock-table`, `reorder-form`, `po-card`, `inventory-kpi`) render strictly with React JSX (zero `dangerouslySetInnerHTML`, zero inline `eval`, zero external CDN scripts).

## 2. Threat Matrix

| ID | Threat | Mitigation in `learn-mcp-step-21` | Automated Test |
| --- | --- | --- | --- |
| **T1** | Cross-tenant read/write (Company B viewing or modifying Company A's stock, POs, or playbooks) | Verified JWT `org_id` + `forTenant` + Forced RLS on all `inv_*` tables (`stockroom_connector` role) | `test/inventory.test.ts` (Test 2) |
| **T2** | Cross-tenant Durable Object PO draft collision | `tenantObjectName(tenant, "user")` (`org:<orgId>:user:<userId>`) | `test/inventory.test.ts` (Test 2) |
| **T3** | Unauthenticated `/mcp` access or wrong-audience JWT replay | `requireMcpAuth` + `validateTokenClaims` (`iss`, `aud`, `exp`) returning HTTP 401 + `WWW-Authenticate` | `test/inventory.test.ts` (Test 1) |
| **T4** | Privilege escalation (regular member calling admin tools or read-only token calling writes) | Two-layer `enforceToolAuthorization`: MCP SDK v2 `requireScopes(...)` + live D1 `isAdminRole(tenant.role)` | `src/security.ts` + `src/index.ts` |
| **T5** | Accidental or prompt-injected destructive action (`cancel_purchase_order`, `clear_po_draft`) | HMAC-sealed `createRequestStateCodec` confirmation token bound to `(orgId, userId, toolName, canonicalArgs, exp=300s)` + exact `confirmationText` check | `test/inventory.test.ts` (Test 4) |
| **T6** | Prompt injection hidden inside supplier names, supplier notes, PO notes, or company playbooks | `wrapUntrustedData(...)` on all outsider/supplier/PO text fields; `quoteAsDataBlock(...)` + explicit data-only heading on `reorder-playbook` skill | `test/inventory.test.ts` (Test 5) |
| **T7** | Secret or credential leakage in error messages or logs | `redactSecrets(...)` strips Bearer tokens, `postgresql://` URLs, and configured secrets; `sanitizeSpanAttributes(...)` drops sensitive keys; `audit_log` stores zero PII or raw args | `src/security.ts` + `src/observability.ts` |
| **T8** | Write flooding / runaway agent loops | Per-user sliding-window rate limits in `PoDraftState` DO (20 writes/min, 120 reads/min) | `src/po-draft.ts` |

## 3. Secret Rotation Runbook

1. **`REQUEST_STATE_SECRET`:** Rotate via `npx wrangler secret put REQUEST_STATE_SECRET`. In-flight 5-minute confirmation prompts simply require the user to confirm once more; zero downtime.
2. **`BETTER_AUTH_SECRET`:** Rotate via `npx wrangler secret put BETTER_AUTH_SECRET` (note: invalidates existing OAuth sessions and requires users to reconnect in Claude/ChatGPT).
3. **Hyperdrive / Neon `stockroom_connector` password:** Create a new password in Neon, update the Hyperdrive configuration, verify `/health` and a read tool, then revoke the old password.
