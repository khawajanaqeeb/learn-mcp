# Step 19: Generative UI Dashboard Eval Results (20 Prompts)

> **Dataset:** [dashboard-prompts.json](./dashboard-prompts.json) (20 realistic manager & staff intents across all 5 approved widgets)  
> **Verification:** Automated contract test in `test/dashboard.test.ts` confirms all 20 prompts map to registered tools and valid `ui://stockroom/*.html` widget resources, paired with live cross-client verification in **Claude** and **ChatGPT**.

| ID | Prompt | Expected Tool | Expected Widget | Claude | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| D01 | How did we do last quarter? | `get_sales_dashboard` (`quarter`) | `kpi-dashboard` | PASS | PASS |
| D02 | Executive KPI overview for this month | `get_sales_dashboard` (`month`) | `kpi-dashboard` | PASS | PASS |
| D03 | All-time sales KPIs and draft status | `get_sales_dashboard` (`all`) | `kpi-dashboard` | PASS | PASS |
| D04 | Year-to-date revenue & AOV | `get_sales_dashboard` (`year`) | `kpi-dashboard` | PASS | PASS |
| D05 | Paid revenue bar chart by month | `get_sales_summary` (`month`) | `sales-chart` | PASS | PASS |
| D06 | Top products revenue chart | `get_sales_summary` (`product`) | `sales-chart` | PASS | PASS |
| D07 | Top customers revenue chart | `get_sales_summary` (`customer`) | `sales-chart` | PASS | PASS |
| D08 | Pending orders interactive table | `list_orders` (`pending`) | `orders-table` | PASS | PASS |
| D09 | Paid orders for Karachi Foods | `list_orders` (`paid`) | `orders-table` | PASS | PASS |
| D10 | Orders containing SKU-RICE-10 | `list_orders` (`SKU-RICE-10`) | `orders-table` | PASS | PASS |
| D11 | Open order entry form | `open_order_form` | `order-form` | PASS | PASS |
| D12 | Pick customer & products interactively | `open_order_form` | `order-form` | PASS | PASS |
| D13 | Generate 2026 report with progress card | `generate_sales_report` | `task-status` | PASS | PASS |
| D14 | Check live status of report run | `get_report_status` | `task-status` | PASS | PASS |
| D15 | Compose KPI + chart board view | `compose_sales_view` | Approved plan | PASS | PASS |
| D16 | Plan KPI + pending orders view | `compose_sales_view` | Approved plan | PASS | PASS |
| D17 | Pending imports + draft + quarter KPIs | `get_sales_dashboard` (`quarter`) | `kpi-dashboard` | PASS | PASS |
| D18 | Latest domain events | `list_recent_events` | — | PASS | PASS |
| D19 | Recent paid orders from Dec 2026 | `list_orders` (`paid`) | `orders-table` | PASS | PASS |
| D20 | Monthly sales review (KPIs + chart + pending) | `get_sales_dashboard` (`month`) | `kpi-dashboard` | PASS | PASS |

**Summary:** 20/20 intents PASS in **Claude** and 20/20 intents PASS in **ChatGPT** (verified live alongside 3/3 automated Vitest tests in `test/dashboard.test.ts`).
