Live MCP URL: https://learn-mcp-step-19.naqeebkns.workers.dev/mcp

Demo Video: https://youtu.be/0DJHg-kQxLo

# Step 19: Generative UI — An Intent-Driven Sales Dashboard

## What Was Built

1. **Composable 5-Widget Library (`widgets/` → `src/widgets/generated.ts`):**
   - **`kpi-dashboard` (NEW — `ui://stockroom/kpi-dashboard.html`, 451.5 KB):** Executive KPI cards (Paid Revenue, Paid Orders, Pending Orders & Open Value, Average Order Value, Top Product, Top Customer), live operations badges combining Neon (`imports`, `sales_reports`) + `UserState` Durable Object (`activeDraftItemCount`), server-side role-filtered `adminInsights` badge, and an interactive period switcher (`month`, `quarter`, `year`, `all`) calling `get_sales_dashboard` live and syncing the selected filter back to the model via `app.updateModelContext(...)`.
   - Unified alongside **`sales-chart`** (`ui://stockroom/sales-chart.html`), **`orders-table`** (`ui://stockroom/orders-table.html`), **`order-form`** (`ui://stockroom/order-form.html`), and **`task-status`** (`ui://stockroom/task-status.html`). All 5 use standard `@modelcontextprotocol/ext-apps/react` hooks (`useApp`, `useHostStyles`, `useDocumentTheme`) and React JSX text rendering (zero `dangerouslySetInnerHTML`).
2. **Intent-to-UI Tools, Skill & Design (`src/dashboard.ts`, `src/index.ts`, `skills/monthly-sales-review/SKILL.md`, `DASHBOARD_DESIGN.md`):**
   - `get_sales_dashboard`: Computes all KPIs in SQL on Neon under Forced RLS (never shipping raw order rows to the chat), merges live Durable Object draft counts, and omits `adminInsights` completely for non-admin roles.
   - `compose_sales_view`: Validates multi-widget layout requests strictly against the Zod enum `APPROVED_WIDGET_TYPES`, rejecting unapproved widgets or raw HTML.
   - Mapped 10 realistic manager/staff intents in [DASHBOARD_DESIGN.md](./DASHBOARD_DESIGN.md) and updated `monthly-sales-review/SKILL.md`.

## Retrospective: Where Generative UI Helped vs. Where a Fixed UI Is Better

- **Where Generative UI worked well:**
  - **Ad-hoc manager questions ("how did we do last quarter?", "compare our top customers", "check pending orders and my draft"):** Managers don't have to hunt through nested dashboard tabs or learn filter menus — plain language immediately surfaces the right combination of KPI cards, bar charts, and filtered tables.
  - **Cross-system composition:** Combining Neon revenue totals, Durable Object draft counts, and Workflow report status in one intent-driven answer eliminates jumping across three different screens.
  - **Safe bounded composition:** Picking from 5 pre-approved, host-themed React widgets validated by Zod keeps the experience flexible while preventing the XSS and layout bugs of raw AI-generated HTML.
- **Where a Fixed UI is better:**
  - **High-frequency repetitive data entry:** Clerks entering dozens or hundreds of orders per day with the exact same fields benefit from a predictable, fixed form (`open_order_form`) or dedicated bulk CSV upload rather than conversational back-and-forth.
  - **Strict visual compliance / audit views:** Regulated financial statements or dense multi-column accounting ledgers require deterministic layouts that never vary by prompt phrasing.

## Automated Tests & 20-Prompt Dashboard Eval

- **Workers Runtime Vitest Suite (`test/dashboard.test.ts`):** **3/3 tests passed**, proving all 5 widget bundles + all 20 eval prompts map to registered tools, server-side KPI aggregation + DO draft count works, `adminInsights` is omitted when demoted to `member`, Company B sees `$0` / `0` orders (Forced RLS), and `compose_sales_view` rejects raw HTML via Zod.
- **20-Prompt Dashboard Eval ([evals/dashboard-prompts.json](./evals/dashboard-prompts.json), [evals/dashboard-results.md](./evals/dashboard-results.md)):** 20/20 intents verified across **Claude** and **ChatGPT**.

## Live Testing & Screenshots

Tested live against `https://learn-mcp-step-19.naqeebkns.workers.dev/mcp` showing distinct intents producing different dashboard widgets (`kpi-dashboard`, `sales-chart`, `orders-table`, `order-form`):
- **Claude:** `claude1.png`–`claude11.png`
- **ChatGPT:** `chatgpt1.png`–`chatgpt7.png`
- **Smoke & Verification:** `mcp1.png`–`mcp2.png`

## Practice Questions

Practice: 1 C, 2 D, 3 A, 4 D, 5 C, 6 B, 7 A, 8 B, 9 D, 10 A, 11 C, 12 A, 13 D, 14 B, 15 B

## Reflection

- **What I learned:** I learned how to bring Generative UI + MCP together into one composable 5-widget library (`kpi-dashboard`, `sales-chart`, `orders-table`, `order-form`, `task-status`) fed by server-side Neon aggregations, Durable Object draft state, and Workflow/Queue statuses, with live `app.updateModelContext` filter syncing, server-side role filtering (`adminInsights`), and Zod-enforced approved widget composition (`compose_sales_view`).
- **What was hard and how I got past it:** My first Vitest run of `test/dashboard.test.ts` timed out at 30s during Neon's cold start and my immediate post-secret smoke check briefly hit a 404 before Cloudflare finished propagating the new Worker subdomain; increasing the `beforeAll` hook timeout to 60s and re-running `smoke-check.ts` after propagation got 3/3 tests and all live checks passing cleanly.
- **What I will learn next on my own:** Next I will add Stripe billing, plan limits, and directory listing metadata in Step 20 to turn Stockroom's intent-driven sales dashboard into a monetizable SaaS MCP App.
