https://learn-mcp-step-21.naqeebkns.workers.dev/mcp

# Step 21: Capstone — Stockroom Inventory MCP App

- **Live MCP URL:** `https://learn-mcp-step-21.naqeebkns.workers.dev/mcp`
- **Worker Version:** `54eeb968-fdb4-43a5-99b1-324fac64feaf`
- **Demo & Project Defence Video:** https://youtu.be/In-tYFBOs9I
- **Client Handover Document:** [CLIENT.md](./CLIENT.md)
- **Threat Model & Security Runbook:** [SECURITY.md](./SECURITY.md)
- **25-Prompt Eval Set & Results:** [evals/inventory-prompts.json](./evals/inventory-prompts.json) · [evals/inventory-results.md](./evals/inventory-results.md)

---

## 1. Architecture Diagram

```mermaid
flowchart TD
    Clients["Claude.ai / Claude Desktop / ChatGPT (Custom MCP)"]
    Worker["Cloudflare Worker: learn-mcp-step-21 (/mcp, /health, OAuth 2.1)"]
    Auth["Better Auth + D1 (learn-mcp-step-13-auth)<br/>Users, Organizations, Live Roles, OAuth JWT"]
    Tenant["Verified Tenant Context (orgId, userId, role, scopes)<br/>Validated JWT iss/aud/exp + Live D1 Membership Check"]
    Neon["Neon Serverless Postgres via Hyperdrive<br/>6 3NF inv_* Tables + audit_log (Forced RLS via forTenant)"]
    DO["PoDraftState SQLite Durable Object<br/>Key: org:orgId:user:userId (PO Drafts + 24h Alarm + Rate Limits)"]
    Skills["Skills over MCP (weekly-reorder-review + private reorder-playbook)<br/>Fallback Tool: get_reorder_playbook"]
    Widgets["4 React MCP Apps Widgets (ui://stockroom-inv/*)<br/>inventory-kpi | stock-table | reorder-form | po-card"]

    Clients -->|"Streamable HTTP + Bearer JWT"| Worker
    Worker -->|"Sign-in / Org Picker / Live Role Check"| Auth
    Worker --> Tenant
    Tenant -->|"BEGIN + set_config('app.tenant_id', orgId, true)"| Neon
    Tenant -->|"Per-user strongly consistent PO draft & rate limits"| DO
    Tenant -->|"cacheScope: private, quoted data blocks"| Skills
    Worker -->|"Intent-driven UI + updateModelContext"| Widgets
```

---

## 2. Core & Extra Requirements Justification

### All 9 Core Requirements Implemented
1. **Remote server, good tools:** 18 Zod-validated Stockroom Inventory tools on Cloudflare Workers (`learn-mcp-step-21`) with MCP annotations and recoverable error messages.
2. **Sign-in, many companies:** Better Auth OAuth 2.1 + D1 organization plugin (`admin` / `member` roles) with `validateTokenClaims` (`iss`, `aud`, `exp`) and live D1 membership checks.
3. **Tenant isolation everywhere:** `forTenant` sets `app.tenant_id` per transaction across 6 Forced-RLS `inv_*` tables + `audit_log`; `PoDraftState` DO keyed by `org:<orgId>:user:<userId>`; 2 seeded companies (`bitcraft's Company` and `Lahore Fresh Grocers`) verified in `test/inventory.test.ts`.
4. **Business data (3NF):** `inv_suppliers`, `inv_products`, `inv_stock_movements`, `inv_purchase_orders`, `inv_purchase_order_items`, and `inv_reorder_playbooks` in Neon Postgres (`015_inventory_capstone.sql`).
5. **Screens in the chat (Generative UI):** 4 bundled React MCP Apps widgets (`inventory-kpi`, `stock-table`, `reorder-form`, `po-card`) selected by the model from user intent, with `updateModelContext` filter sync.
6. **Safe against attack:** `SECURITY.md` threat model (T1–T8), `requireScopes` + live D1 role checks, HMAC-sealed confirmations (`createRequestStateCodec`) on `cancel_purchase_order` and `clear_po_draft`, `wrapUntrustedData` on supplier/PO notes, secret redaction, and PII-free `audit_log`.
7. **Proven and observable:** 5/5 Workers-runtime tests passing (`test/inventory.test.ts`), 25/25 eval prompt alignment, structured JSON tool logs and `db.forTenant` spans (`src/observability.ts`).
8. **Production & CI/CD:** Live Cloudflare deploy (`learn-mcp-step-21`), `scripts/smoke-check.ts` (3/3 passed), and `.github/workflows/step-21-ci.yml`.
9. **A price:** \$79/month per company backed by ~\$8/month direct Cloudflare + Neon infrastructure cost (detailed in [CLIENT.md](./CLIENT.md)).

### Chosen Extras (2) — Need, Why Simpler Isn't Enough, Cost & Fallback
1. **Consistent Per-User State — Cloudflare Durable Objects (`PoDraftState`):**
   - **Client need:** Buyers build a supplier purchase order across multiple chat turns during the day and cannot lose draft lines if the Worker restarts or routes to another isolate; staff also need per-user write rate limiting (20 writes/min).
   - **Why something simpler isn't enough:** Worker memory is lost between isolates, and Workers KV is eventually consistent (two quick "+ Draft PO" clicks from the Stock Table could overwrite each other).
   - **Running cost:** < \$0.50/company/month on Cloudflare Workers Paid (SQLite DO storage + 24h auto-cleanup Alarm).
2. **Know-How — Skills over MCP (`weekly-reorder-review` + private `reorder-playbook`):**
   - **Client need:** Warehouse staff need a repeatable weekly reorder checklist that always checks open POs before ordering and respects each company's private approval threshold and preferred carriers.
   - **Why something simpler isn't enough:** Hardcoding one company's rules in tool descriptions leaks across tenants and cannot be updated by company admins without a redeploy.
   - **Running cost:** \$0 extra (served directly from the Worker + existing Neon `inv_reorder_playbooks` table with `cacheScope: "private"`).
   - **Fallback:** Plain tool `get_reorder_playbook` (and `update_reorder_playbook` for admins) works identically in clients that do not yet expose Skills over MCP.

### Omitted Extras (1-Line Reason Each)
- **Reference data & starter prompts:** The 4 interactive widgets and `list_inventory` / `list_suppliers` tools already surface live catalog and supplier data directly on demand.
- **Company SSO:** Pilot SMB distributors (10–15 staff) use email/password sign-in and do not run Okta/Azure AD yet.
- **Enterprise dedicated Neon database:** All Phase 1 SMB clients are comfortable with shared Forced-RLS tables; dedicated databases are deferred until an enterprise contract requires them.
- **Search by meaning (pgvector):** Stockroom Inventory queries structured SKUs, categories, and PO codes rather than long policy PDFs.
- **Fast, slightly stale data (Workers KV):** Inventory counts and PO statuses must be strongly consistent; stale stock counts cause overselling and double orders.
- **Background bulk CSV imports (Queues):** Pilot warehouses manage < 200 SKUs and do not run 1,000-row CSV imports in Phase 1.
- **Multi-step waiting approval jobs (Workflows) & Tasks:** Orders are currently reviewed synchronously during the weekly reorder check; multi-day async approvals are deferred to Phase 2.
- **Push notifications (Events):** Clients check the KPI dashboard and stock table on demand today; push alerts are planned for Phase 2 multi-warehouse expansion.
- **Self-serve Stripe billing & Directory listing:** Stockroom Inventory is sold directly by invoice to existing Stockroom B2B accounts rather than via public self-serve checkout or app directories.

---

## 3. Evaluation & Verification Results

- **Automated Workers-Runtime Suite (`npm test`):** **5 / 5 passed** (`test/inventory.test.ts`), verifying `/health`, 401 on unauthenticated `/mcp`, 18 tools & 4 widgets, 25/25 eval prompt alignment, cross-tenant Neon RLS + `PoDraftState` DO isolation, transactional stock movement & PO receive, HMAC-sealed confirmation refusal on tampered/cross-company `cancel_purchase_order`, and prompt-injection framing on supplier notes.
- **Live Smoke Check (`npm run smoke:production`):** **3 / 3 passed** (`/health` 200, OAuth metadata 200, unauthenticated `/mcp` 401 + `WWW-Authenticate`).
- **25-Prompt Evaluation (`evals/inventory-prompts.json`):** **25 / 25 (100%)** aligned with expected tools and widgets; live cross-client verification completed in **Claude** (`claude1.png`–`claude8.png`) and **ChatGPT** (`chatgpt1.png`–`chatgpt8.png`), plus MCP inspector/connector checks (`mcp1.png`–`mcp3.png`), demonstrating 4 distinct intent-driven screens (`inventory-kpi`, `stock-table`, `reorder-form`, `po-card`), Durable Object PO drafts, reorder playbook safety, and HMAC-sealed cancellation confirmation.

---

## 4. Setup Steps for a New Client, Known Limits & Demo Script

### New Client Setup
1. Admin signs in at `https://learn-mcp-step-21.naqeebkns.workers.dev/sign-in` (auto-creates their isolated company in D1) and invites warehouse staff via `/accept-invite`.
2. Connect `https://learn-mcp-step-21.naqeebkns.workers.dev/mcp` in Claude (Settings → Connectors) or ChatGPT (Plugins / Custom MCP Server) and complete OAuth sign-in.
3. Admin sets company approval thresholds and preferred carriers using `update_reorder_playbook`, then loads initial suppliers and SKUs.

### Known Limits & Fallbacks
- **Skills over MCP client rollout:** Clients that do not yet load `skill://` resources automatically use the `get_reorder_playbook` plain tool.
- **Hyperdrive read caching:** Freshly seeded/updated rows may take up to a few seconds to reflect on cached read queries; writes always run inside direct transactions.
- **Per-user rate limits:** Capped at 20 writes/min and 120 reads/min per user via `PoDraftState` DO to prevent runaway agent loops.

### 3-Minute Demo Script
1. **0:00–0:45 (Executive View):** Ask *"Show me our Stockroom Inventory KPI dashboard"* → show `inventory-kpi` widget (Total Stock Value, Low-Stock Alerts, Open POs, Active Draft) and click a category pill.
2. **0:45–1:30 (Stock Table + Durable Object Draft):** Ask *"Show all low-stock items in our warehouse stock table"* → show `stock-table`, click **"+ Draft PO"** on a low-stock SKU, and show it persisted in `view_po_draft`.
3. **1:30–2:15 (Reorder Form & PO Card):** Open `reorder-form` prefilled for `INV-RICE-10`, then open `PO-2026-001` in `po-card` showing line items and status.
4. **2:15–3:00 (Playbook + Security):** Ask for the company reorder playbook and attempt to cancel `PO-2026-002` without confirming → show the HMAC-sealed confirmation gate blocking accidental deletion.

### Suggested Monthly Price
- **\$79 / month per company** (up to 15 seats, 5,000 tool calls/month), vs. **~\$8 / month** direct Cloudflare + Neon serving cost (~90% gross margin; full breakdown in [CLIENT.md](./CLIENT.md)).

---

## 5. Sell the Work, Not the Software

The first service I would sell is a **Weekly Inventory & Reorder Audit** for small wholesale distributors and FMCG retailers (10–30 staff) who still track stock in spreadsheets and WhatsApp groups. Instead of pitching "an MCP server," I would sell the finished weekly outcome: every Friday morning their buyer gets a clean low-stock report cross-checked against open purchase orders, plus ready-to-approve supplier POs — priced at **\$150 per weekly cycle (or \$500/month per warehouse)**, backed by Stockroom Inventory running inside the Claude or ChatGPT accounts they already use.

---

Practice: 1 B, 2 C, 3 A, 4 D, 5 A, 6 B, 7 C, 8 D, 9 D, 10 A, 11 B, 12 A, 13 D, 14 C, 15 B

## Reflection

- **What I learned:** I learned how to turn a client brief into a clean, multi-tenant MCP App from scratch—picking only the extras the client actually needed (`PoDraftState` Durable Objects and Skills over MCP with a plain-tool fallback) instead of over-engineering, and backing it with 3NF Forced-RLS tables, 4 intent-driven widgets, security tests, and a cost-based client price.
- **What was hard and how I got past it:** Keeping the capstone completely independent from the sales server while staying within Cloudflare's free-tier resource limits was tricky at first, so I designed an additive `inv_*` 3NF schema with Forced RLS, synced `BETTER_AUTH_SECRET` with my auth D1 database, and verified cross-tenant isolation and HMAC-sealed confirmations in a dedicated Workers-runtime test suite before deploying.
- **What I will learn next on my own:** Next, I will move into Step 22 to map everything I built across steps 1–21 to the CCDV-F / PCDV-F Connector Exam blueprint and test my weak spots under timed exam conditions.
