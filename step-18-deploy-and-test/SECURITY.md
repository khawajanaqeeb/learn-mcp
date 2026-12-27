# Stockroom MCP Server — Security Threat Model & Hardening Proof

> **Scope:** `learn-mcp-step-16` (Stockroom Sales Assistant MCP Server on Cloudflare Workers)  
> **Prepared for:** Enterprise Retailer Security Review  
> **Standard:** MCP Security Best Practices (2026-07-28), OAuth 2.1 Authorization Security Considerations, OWASP LLM01 (Prompt Injection)

---

## 1. Assets We Protect

| Asset | Storage / Runtime | Confidentiality & Integrity Need |
| --- | --- | --- |
| **Company sales data** (`customers`, `products`, `orders`, `order_items`, `company_settings`, `company_playbooks`, `policy_passages`, `imports`, `sales_reports`, `event_outbox`, `audit_log`) | Neon Postgres (Forced RLS via Hyperdrive) | Strict tenant isolation; no company may read, infer, or mutate another company's rows. |
| **Authentication, memberships & roles** (`user`, `organization`, `member`, `invitation`, `oauth_*`, `jwks`) | Cloudflare D1 (`AUTH_DB`) | Authoritative source of identity and live role/membership; never stale in background work. |
| **Per-user ephemeral state** (draft orders, rate-limit windows, event subscriptions, webhook HMAC secrets, seen event IDs) | Cloudflare Durable Objects (`UserState`, named `org:<orgId>:user:<userId>`) | Strong consistency and strict per-(company, user) isolation. |
| **Tenant settings cache** | Cloudflare Workers KV (`TENANT_CACHE`) | Keyed exclusively via `tenantKey(tenant, ...)` — never shared across companies. |
| **Worker & signing secrets** (`BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `HYPERDRIVE` credentials, per-webhook `whsec_*`) | Cloudflare Worker Secrets / DO storage | Must never appear in git, logs, error messages, or tool outputs. |

---

## 2. Threat Actors (Attackers)

1. **Unauthenticated external attacker:** Probes `/mcp`, OAuth endpoints, or tries replaying stolen tokens issued for other services.
2. **Cross-tenant insider (malicious customer of Company B):** Holds a valid OAuth token for Company B and attempts to read, modify, or replay confirmations against Company A using guessed IDs, crafted company names, or cache keys.
3. **Low-privilege / former employee (demoted or removed member):** Holds a still-unexpired OAuth token or started a background import/workflow/event subscription before being demoted from `admin` to `member` or removed from the company.
4. **Indirect prompt-injection attacker:** Embeds adversarial instructions inside outsider-controlled text (CSV import customer/product names, order notes, policy text, or event payloads) hoping to trick the client's LLM into calling write/destructive tools or leaking data.
5. **SSRF / abusive caller:** Supplies internal/private webhook URLs or redirect chains to probe internal infrastructure, or floods endpoints with oversized inputs / high-frequency tool calls.

---

## 3. Entry Points & Trust Boundaries

- **MCP Streamable HTTP (`POST /mcp`):** Protected by `requireMcpAuth` + explicit issuer/audience/expiry validation + live D1 membership/role resolution + per-tool scope & role guards + per-user rate limiting.
- **OAuth & Auth UI (`/api/auth/*`, `/.well-known/*`, `/sign-in`, `/select-org`, `/consent`, `/accept-invite`):** Better Auth OAuth 2.1 with PKCE, strict redirect URI validation, and resource-bound tokens.
- **MCP Apps Widgets (`ui://stockroom/*.html`):** Self-contained React bundles; all text rendered via React JSX escaping (no `dangerouslySetInnerHTML`), never relied on for access control ("hidden is not protected").
- **MCP Skills (`skills/list`, `skills/get`):** Company playbook fields are capped at 400 chars and rendered strictly as quoted untrusted data (`cacheScope: "private"`).
- **Elicitation / Confirmation Retries:** Stateless HMAC-sealed `requestState` passed through the client and re-verified on retry.
- **Background Workers (`ORDER_IMPORTS_QUEUE`, `EVENTS_QUEUE`, `GenerateSalesReportWorkflow`, MCP Tasks):** Carry the Step 7 tenant envelope and re-verify live D1 membership and role immediately before every consequential action.

---

## 4. Top Ranked Risks, Controls & Automated Proofs

| Rank | Risk ID | Threat Scenario | Control / Defense in Depth | Automated Proof (`test/security.test.ts`) |
| --- | --- | --- | --- | --- |
| **1** | **R1** | **Token replay from another audience / wrong issuer / expired token / token passthrough** | Strict JWT/token validation checking exact `iss`, exact `aud` (`${baseURL}/mcp`), and `exp` (401 on mismatch); server never forwards user bearer tokens to Neon, Workers AI, or webhooks (uses its own bindings/credentials). | ✅ Passed — `test/security.test.ts` (`R1: refuses wrong-audience, wrong-issuer, and expired tokens with 401`) |
| **2** | **R2** | **Cross-tenant data & cache leakage** (guessed order/task/import IDs, injected company names, shared KV keys) | Two independent guards: TypeScript `forTenant` + `tenantKey`/`tenantObjectName` derived only from verified OAuth claims AND Postgres Forced RLS (`NOBYPASSRLS`). Identical "not found" errors prevent ID existence leaks. | ✅ Passed — `test/security.test.ts` (`R2, R5, R8, R9, R10: ...`) & `test/events.test.ts` |
| **3** | **R3** | **Unconfirmed destructive actions & replayed/tampered `requestState`** | Every destructive/irreversible tool (`cancel_order`, `remove_member`, `clear_draft`, `cancel_sales_report`, `unsubscribe_events`) requires confirmation via MCP Elicitation (form mode) + two-call fallback with HMAC-SHA256 sealed `requestState` (`createRequestStateCodec`) bound to `(orgId, userId, toolName, canonicalArgs, exp=300s)`. Missing, altered, expired, or cross-company/cross-user state is refused. | ✅ Passed — `test/security.test.ts` (`R3: enforces HMAC-sealed requestState confirmation and refuses tampered, wrong-arg, expired, and cross-company replays`) |
| **4** | **R4** | **Over-privileged tools / missing scope & role enforcement** | Per-tool scope declarations (`sales:read`, `sales:write`, `sales:admin`) enforced via MCP SDK v2 `requireScopes` + live D1 role check (`isAdminRole`) returning clear 403 errors; read-only tokens cannot invoke write/admin tools even if called directly. | ✅ Passed — `test/security.test.ts` (`R4 & R6: enforces per-tool requireScopes (read-only token refused) and live D1 demotion/removal`) |
| **5** | **R5** | **Prompt injection through DB records, CSV imports, events, or widgets** | Tool outputs explicitly delimit outsider-controlled fields as untrusted data (`wrapUntrustedData`); destructive tools require out-of-band sealed confirmation (so injected text alone cannot trigger a write/delete); widgets render text via React auto-escaping with zero `dangerouslySetInnerHTML`. | ✅ Passed — `test/security.test.ts` (`R2, R5, R8, R9, R10: ...`) |
| **6** | **R6** | **Stale authority in background work (removal or demotion mid-run)** | Queue consumers (`ORDER_IMPORTS_QUEUE`, `EVENTS_QUEUE`), Workflow publish step (`GenerateSalesReportWorkflow`), and MCP Tasks re-check live D1 `member` table (`role` and active membership) right before executing. Removed or demoted users' pending jobs are refused and stale subscriptions are dropped. | ✅ Passed — `test/security.test.ts` (`R4 & R6: ...`) & `test/events.test.ts` |
| **7** | **R7** | **SSRF & open-redirect abuse via event webhooks** | `validateWebhookUrl` enforces `https://` only, blocks `localhost`, `.local`, `.internal`, single-label hosts, and private/loopback/metadata IPv4/IPv6; `deliverWebhookEvent` re-validates on send, sets `redirect: "manual"`, refuses all `3xx`, and signs with HMAC-SHA256. | ✅ Passed — `test/events.test.ts` (`blocks SSRF webhook URLs ... and verifies HMAC signatures`) |
| **8** | **R8** | **Oversized or malformed input (DoS / schema bypass)** | Tight Zod 4 schemas with explicit `min`/`max` bounds on all strings, arrays, limits, dates, emails, and CSV payloads; oversized or malformed inputs fail early with clear validation errors. | ✅ Passed — `test/security.test.ts` (`R2, R5, R8, R9, R10: ...`) |
| **9** | **R9** | **Secret leakage in code, logs, errors, or tool outputs** | Secrets live only in Worker secrets / local gitignored `.dev.vars`; `redactSecrets` strips Bearer tokens, connection strings, `whsec_*`, and secret env values; append-only `public.audit_log` records only `(orgId, actorType, actorId, toolName, outcome, durationMs)` — never secrets or customer PII. | ✅ Passed — `test/security.test.ts` (`R2, R5, R8, R9, R10: ...`) |
| **10** | **R10** | **Abuse / cost exhaustion via unthrottled tool calls** | Exact per-user sliding-window rate limits in `UserState` Durable Object (20 writes/min and 120 reads/min) plus append-only structured audit trail in `public.audit_log` (Forced RLS). | ✅ Passed — `test/security.test.ts` (`R2, R5, R8, R9, R10: ...`) & `test/durable-objects.test.ts` |

---

## 5. Secret Inventory & Rotation Runbook

| Secret | Purpose | Where Stored | Rotation Procedure |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Signs Better Auth sessions and encrypts OAuth `jwks` private keys in D1 | Cloudflare Worker Secret (synced across Workers sharing `learn-mcp-step-13-auth`) | Generate 32 random bytes, update via `npx wrangler secret put BETTER_AUTH_SECRET` on all Workers sharing the auth D1, and rotate `jwks` rows in D1 (users re-authenticate cleanly via OAuth). |
| `REQUEST_STATE_SECRET` | HMAC-SHA256 key sealing stateless elicitation `requestState` tokens | Cloudflare Worker Secret (`learn-mcp-step-16`) | Generate 32 random bytes and run `npx wrangler secret put REQUEST_STATE_SECRET`. Pending confirmations expire in 5 minutes and users simply re-confirm. |
| `HYPERDRIVE` / Neon `stockroom_connector` password | Least-privilege (`NOBYPASSRLS`) Postgres connection | Cloudflare Hyperdrive config | Rotate `stockroom_connector` password in Neon, then update Hyperdrive via `npx wrangler hyperdrive update <id> --connection-string ...`. Zero code deploy required. |
| Per-user webhook secret (`whsec_*`) | Signs `X-Stockroom-Signature` on outbound webhooks | User's `UserState` Durable Object | User calls `subscribe_events` with a new/updated URL (or `unsubscribe_events` then `subscribe_events`) to mint a fresh `whsec_*` secret. |

> **Incident rule:** If any secret is ever committed to Git (even if deleted in a later commit), **rotate it immediately** — rewriting Git history does not undo exposure.
