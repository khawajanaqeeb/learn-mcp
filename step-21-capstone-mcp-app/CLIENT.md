# Client Validation & Handover — Stockroom Inventory

- **Client:** Stockroom Pilot Customer — *Karachi Foods & Wholesale Distributors* (small FMCG distributor, 12 staff, 1 central warehouse)
- **Product:** **Stockroom Inventory** (`https://learn-mcp-step-21.naqeebkns.workers.dev/mcp`)
- **Prepared by:** Forward Deployed Engineer (CCDV-F Bootcamp Capstone)

---

## 1. Discovery Notes (30-Minute Interview)

**How they track stock today:**
- Warehouse clerks currently update a shared Excel spreadsheet at the end of each shift and send WhatsApp messages to the purchasing manager whenever staple items (rice, cooking oil, tea) look low.
- Because counts are updated late, two clerks occasionally overwrite each other's numbers, and urgent restock POs are missed until shelves are already empty.
- The purchasing manager spends 2–3 hours every Friday cross-checking low stock against open supplier WhatsApp threads so they don't accidentally double-order.

**Top pain points:**
1. **No single view of low-stock risk + open POs:** Staff cannot tell in 10 seconds what is low vs. what is already on the way.
2. **Multi-message purchasing workflow:** Buyers build a supplier order over several messages during the day before placing it, and lose track of draft items across chats.
3. **Inconsistent approval rules:** New staff don't always remember the company's $1,500 manager-approval threshold or preferred freight carriers.
4. **Fear of accidental edits:** Management wants a strict confirmation gate before any PO is cancelled, and wants zero chance of another distributor seeing their supplier pricing.

---

## 2. One-Page Proposal

### Objective
Deliver **Stockroom Inventory**, an AI-native inventory and purchasing MCP App that runs directly inside **Claude** and **ChatGPT**, giving warehouse staff and managers live stock visibility, transactional stock/PO updates, persistent multi-turn PO drafts, and company-specific reorder rules — without building or maintaining a separate web portal.

### In Scope
- **Multi-tenant OAuth sign-in & roles:** Better Auth + D1 with company isolation (`admin` and `member` roles).
- **Normalized 3NF inventory database:** Suppliers, products, stock movements, purchase orders, PO line items, and company reorder playbooks in Neon Postgres under Forced Row-Level Security (RLS).
- **4 intent-driven MCP Apps screens:** Executive KPI Dashboard (`inventory-kpi`), Interactive Stock Table (`stock-table`), Purchase Order Reorder Form (`reorder-form`), and Purchase Order Detail Card (`po-card`).
- **Extra #1 — Durable Object PO Drafts & Rate Limits:** Per-user persistent PO drafts (`PoDraftState`) that survive across turns/reconnects with 24-hour auto-cleanup, plus per-user write/read rate limits.
- **Extra #2 — Skills over MCP + Plain-Tool Fallback:** Shared `weekly-reorder-review` procedure plus private per-company `reorder-playbook` skill (`cacheScope: "private"`) with `get_reorder_playbook` fallback for clients without Skills support.
- **Security & Observability:** Threat model (`SECURITY.md`), HMAC-sealed confirmations on `cancel_purchase_order` and `clear_po_draft`, untrusted-data framing on supplier/PO notes, PII-free `audit_log`, structured JSON logs/traces, and automated Workers-runtime tests.

### Out of Scope (Deferred to Phase 2)
- Barcode/RFID hardware scanner integration
- Automated CSV bulk imports via Queues (client has < 200 SKUs today; manual/conversational updates suffice)
- Multi-day automated manager-approval Workflows / Slack webhooks / Stripe self-serve billing (invoiced directly per company)
- Enterprise dedicated Neon database tier (client is comfortable with shared Forced-RLS tables in Phase 1)

---

## 3. Pricing & Running Costs

| Cost Component | Estimated Monthly Cost (per company, 10–15 staff) | Notes |
| --- | --- | --- |
| Cloudflare Workers + Durable Objects | ~$1.50 | Base Workers Paid plan ($5/mo) amortized across companies + negligible SQLite DO storage/requests |
| Cloudflare D1 (Auth) + Hyperdrive | ~$0.50 | Included in Workers Paid plan at SMB request volume |
| Neon Serverless Postgres | ~$4.00 | Launch/Scale tier amortized across shared-RLS tenants (~10–25 companies per project) |
| Observability & CI Maintenance | ~$2.00 | Workers Logs retention + GitHub Actions CI |
| **Total Direct Infrastructure Cost** | **~$8.00 / company / month** | |

- **Proposed Client Price:** **$79 / month per company** (up to 15 staff seats, 5,000 tool calls/month, billed monthly by invoice).
- **Value Justification:** Saves the purchasing manager ~10 hours/month of manual Friday stock reconciliation and prevents even one stockout or duplicate supplier PO (which typically costs $300–$800 per incident). Gross margin is ~90% (~$71/company/month), cleanly covering ongoing FDE support.

---

## 4. Live Demo Feedback

During the live walkthrough in **Claude** and **ChatGPT**:
- **What resonated most:** The Executive KPI Dashboard (`inventory-kpi`) with clickable category pills and the one-click **"+ Draft PO"** button inside the Stock Table (`stock-table`) immediately clicked with the purchasing manager.
- **Safety feedback:** Management liked that `cancel_purchase_order` refused to cancel without typing the exact PO code (`PO-2026-002`) and that `get_reorder_playbook` refused to guess approval thresholds when none were configured yet.
- **Follow-up request for Phase 2:** Add a low-stock email/webhook alert once they expand to a second warehouse.

---

## 5. Client Acceptance Tests

| # | Client Acceptance Criterion (in the client's words) | How We Verified It | Result |
| --- | --- | --- | --- |
| **AT-1** | *"When I ask what is low on stock, show me a clean table where I can filter and click to add items to my draft order."* | Tested `"Show all low-stock items in our warehouse stock table"` in Claude & ChatGPT (`stock-table` widget + **"+ Draft PO"** button calling `add_to_po_draft`). | **Passed** |
| **AT-2** | *"Let me build a purchase order over several messages without losing my draft, then turn it into real POs grouped by supplier."* | Verified `add_to_po_draft` → `view_po_draft` → `submit_po_draft` in `test/inventory.test.ts` (Test 3) and live in Claude. | **Passed** |
| **AT-3** | *"When a delivery arrives and we mark a PO received, update warehouse stock automatically in one step so counts never drift."* | Verified `receive_purchase_order` atomically increments `stock_on_hand` and logs `receive_po` movements inside one Postgres transaction (`test/inventory.test.ts` Test 3 + `po-card` widget). | **Passed** |
| **AT-4** | *"Never cancel a purchase order by accident or from a weird supplier note — always make a person confirm the exact PO code."* | Verified HMAC-sealed confirmation refusal on tampered & cross-company tokens (`test/inventory.test.ts` Test 4), live prompt test on `PO-2026-002`, and untrusted-data framing on supplier notes (Test 5). | **Passed** |
| **AT-5** | *"Make sure no other distributor using Stockroom can ever see our stock counts, supplier prices, or PO drafts."* | Verified cross-tenant isolation between Company A and Company B across Neon Forced RLS and `PoDraftState` Durable Objects (`test/inventory.test.ts` Test 2). | **Passed** |
