# Stockroom Generative UI — Intent-to-Dashboard Design

> **North Star:** *Generative UI + MCP* — managers ask in plain language instead of navigating menus, and the model composes from our **5 approved, host-themed MCP Apps widgets** fed by live Neon Postgres, Durable Object, Queue, and Workflow data.

---

## 1. Approved Composable Widget Library (Never Open HTML)

| Widget ID | Resource URI | Backing Tool | Data Sources |
| --- | --- | --- | --- |
| `kpi-dashboard` | `ui://stockroom/kpi-dashboard.html` | `get_sales_dashboard` | Neon Postgres (server-aggregated KPIs + imports + reports) + `UserState` DO (draft item count) |
| `sales-chart` | `ui://stockroom/sales-chart.html` | `get_sales_summary` | Neon Postgres (paid revenue grouped by `month`, `product`, or `customer`) |
| `orders-table` | `ui://stockroom/orders-table.html` | `list_orders` | Neon Postgres (filtered, cursor-paginated orders) |
| `order-form` | `ui://stockroom/order-form.html` | `open_order_form` | Neon Postgres (company customers + product catalog) |
| `task-status` | `ui://stockroom/task-status.html` | `generate_sales_report` / `get_report_status` | Neon `sales_reports` + Cloudflare Workflow |

---

## 2. Ten Plain-Language Intents → Tools, Skills & Widgets

| # | User Intent (Plain Language) | Skill / Tool(s) Called | Composed Widget(s) | Governance / Safety Control |
| --- | --- | --- | --- | --- |
| 1 | *"How did we do last quarter?"* | `get_sales_dashboard(period="quarter")` + `get_sales_summary(groupBy="month")` | `kpi-dashboard` + `sales-chart` | Server-side SQL totals; `adminInsights` omitted for non-admins |
| 2 | *"Give me an executive overview of this month's sales."* | `get_sales_dashboard(period="month")` | `kpi-dashboard` | Interactive period switcher syncs back via `updateModelContext` |
| 3 | *"Prepare our monthly sales review using our company playbook."* | `monthly-sales-review` + `company-playbook` skills → `get_sales_dashboard`, `get_sales_summary`, `list_orders(status="pending")` | `kpi-dashboard` + `sales-chart` + `orders-table` | Company playbook rendered as quoted data (`cacheScope: "private"`) |
| 4 | *"Which products are driving the most revenue?"* | `get_sales_summary(groupBy="product")` | `sales-chart` | Forced RLS scoped to signed-in company |
| 5 | *"Who are our top wholesale customers?"* | `get_sales_summary(groupBy="customer")` | `sales-chart` | React JSX text rendering prevents XSS from customer names |
| 6 | *"Show me all pending orders we still need to collect on."* | `list_orders(status="pending")` | `orders-table` | Cursor-paginated; customer names framed as untrusted data |
| 7 | *"I need to enter a new order for a customer."* | `open_order_form` → `create_order` | `order-form` | Fixed UI for repeated form entry; server validates prices & rate limit |
| 8 | *"Check my draft order and any running imports."* | `get_sales_dashboard(period="all")` + `view_draft` | `kpi-dashboard` | Combines Neon `imports` + per-user `UserState` Durable Object |
| 9 | *"Generate our 2026 annual sales report and show live progress."* | `generate_sales_report(reportYear=2026)` | `task-status` | Backed by Cloudflare Workflow + admin-only `approve_report` |
| 10 | *"Build a custom view with KPI cards and pending orders."* | `compose_sales_view(widgets=["kpi-dashboard", "orders-table"])` | Approved widget plan → calls backing tools | Zod enum rejects any unapproved widget name or raw HTML |
