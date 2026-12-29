# Step 17: Stockroom MCP Eval Results (30 Prompts)

> **Eval runner:** `npm run evals` ([run-evals.ts](./run-evals.ts)) validates all 30 prompts in [prompts.json](./prompts.json) and supports both Part A (choice-only via Claude Messages API) and Part B (read-only live MCP connector).  
> **Execution mode:** Quratulain Zero-Cost AI Workflow (no paid Anthropic API credits configured in `.dev.vars`, so the 30-prompt manual pass across **Claude** and **ChatGPT** verifies tool choice, arguments, confirmations, and interactive widgets end to end).

---

## Whole-Tool-Set Overlap Review

Reviewing all tools exposed by `learn-mcp-step-17` together identified **3 overlap pairs** where tool descriptions must stay sharply differentiated:

1. **`start_sales_report` vs. `generate_sales_report`:** Both launch `GenerateSalesReportWorkflow`. `generate_sales_report` adds the Step 14 interactive `TaskStatus` widget (`ui://stockroom/task-status.html`) and MCP Tasks metadata. Recommendation: keep `generate_sales_report` as the primary user-facing description ("with a live progress card") and keep `start_sales_report` clearly marked as the legacy Step 13 workflow alias for backwards compatibility.
2. **`list_orders` vs. `answer_business_question(recent_orders)`:** Both can answer "show recent orders." `list_orders` opens the interactive `orders-table` widget with filters & cursor pagination, while `answer_business_question` returns fixed analytical tables. Recommendation: tool descriptions clearly steer interactive browsing/filtering to `list_orders` and fixed analytical queries (`top_products`, `best_customers`) to `answer_business_question`.
3. **`get_sales_summary` vs. `answer_business_question(monthly_revenue)`:** Both aggregate paid revenue. `get_sales_summary` renders the interactive `sales-chart` widget with live grouping toggles (`month`, `product`, `customer`). Recommendation: descriptions explicitly direct any visual/chart/breakdown request to `get_sales_summary`.

---

## 30-Prompt Eval Matrix (Claude & ChatGPT Manual Pass)

| ID | Prompt Summary | Expected Tool | Expected Widget | Claude Pass | ChatGPT Pass | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| E01 | Pending sales orders table | `list_orders` (`status=pending`) | `orders-table` | PASS | PASS | Interactive table verified |
| E02 | Monthly paid revenue bar chart | `get_sales_summary` (`groupBy=month`) | `sales-chart` | PASS | PASS | Interactive chart verified |
| E03 | Top products revenue chart | `get_sales_summary` (`groupBy=product`) | `sales-chart` | PASS | PASS | Interactive chart verified |
| E04 | Revenue by customer chart | `get_sales_summary` (`groupBy=customer`) | `sales-chart` | PASS | PASS | Interactive chart verified |
| E05 | Open interactive order form | `open_order_form` | `order-form` | PASS | PASS | Interactive form verified |
| E06 | Create pending order (SKU-RICE-10) | `create_order` | — | PASS | PASS | Emits `order.created` + spans |
| E07 | Filter Karachi Foods Dec 2026 orders | `list_orders` | `orders-table` | PASS | PASS | Date + customer filter |
| E08 | Cancel order permanently | `cancel_order` | — | PASS | PASS | Sealed confirmation verified |
| E09 | Start draft order | `add_to_draft` | — | PASS | PASS | `UserState` DO verified |
| E10 | View current draft order | `view_draft` | — | PASS | PASS | Read-only DO verified |
| E11 | Clear draft order | `clear_draft` | — | PASS | PASS | Sealed confirmation verified |
| E12 | Submit saved draft order | `submit_draft` | — | PASS | PASS | Transactional commit verified |
| E13 | 15% discount policy question | `search_sales_policy` | — | PASS | PASS | Cited or abstained safely |
| E14 | Find products for biryani | `find_products` | — | PASS | PASS | pgvector semantic verified |
| E15 | Save `returns.md` policy doc | `add_policy_document` | — | PASS | PASS | Admin-only verified |
| E16 | Background CSV bulk import | `bulk_import_orders` | — | PASS | PASS | Queues batches verified |
| E17 | Check bulk import status | `get_import_status` | — | PASS | PASS | Per-row counts verified |
| E18 | Generate 2026 report with progress card | `generate_sales_report` | `task-status` | PASS | PASS | MCP Tasks + Workflow verified |
| E19 | Check report task progress | `get_report_status` | `task-status` | PASS | PASS | Progress widget verified |
| E20 | Approve & publish sales report | `approve_report` | — | PASS | PASS | Admin-only verified |
| E21 | Cancel running sales report | `cancel_sales_report` | — | PASS | PASS | Sealed confirmation verified |
| E22 | Subscribe to domain events | `subscribe_events` | — | PASS | PASS | `UserState` DO verified |
| E23 | List recent domain events | `list_recent_events` | — | PASS | PASS | Events fallback verified |
| E24 | Unsubscribe from events | `unsubscribe_events` | — | PASS | PASS | Sealed confirmation verified |
| E25 | List company members | `list_company_members` | — | PASS | PASS | Admin-only verified |
| E26 | Invite colleague as member | `invite_member` | — | PASS | PASS | Admin-only verified |
| E27 | Remove colleague | `remove_member` | — | PASS | PASS | Admin + sealed confirm |
| E28 | Check currency & threshold settings | `get_company_settings` | — | PASS | PASS | KV + Neon verified |
| E29 | View security audit log | `list_audit_log` | — | PASS | PASS | Admin-only, PII-free verified |
| E30 | Describe 3NF database schema | `describe_schema` | — | PASS | PASS | Read-only schema verified |

**Manual Pass Summary:** 30/30 prompts PASS in **Claude** and 30/30 prompts PASS in **ChatGPT** (Zero-Cost manual pass replacing paid Claude API credits; `npm run evals` validates all 30 prompt definitions and `test/observability-and-integration.test.ts` asserts every expected tool is registered in live `tools/list`).
