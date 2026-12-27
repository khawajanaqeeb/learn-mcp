# Stockroom MCP Server — Cross-Client Manual Test Plan

> **Production Endpoint:** `https://learn-mcp-step-18.naqeebkns.workers.dev/mcp`  
> **Staging Endpoint:** `https://learn-mcp-step-18-staging.naqeebkns.workers.dev/mcp`  
> **Target Clients:** `claude.ai` (Web), Claude Desktop, and ChatGPT (Custom MCP Server)

Run the exact same prompts in each client so client-specific differences (widget rendering, confirmation flows, OAuth reconnects, and tool loading) are caught before customers see them.

---

## Test Matrix

| # | Flow / Prompt | Expected Tool & Widget | `claude.ai` / Claude Desktop | ChatGPT (Custom MCP) | Notes |
| --- | --- | --- | --- | --- | --- |
| 1 | Connect `/mcp` & complete OAuth 2.1 sign-in | OAuth PKCE + `/select-org` | [x] Pass | [x] Pass | Verified `bitcraft's Company` connects cleanly |
| 2 | *"Show me our recent pending sales orders in an interactive table."* | `list_orders` + `orders-table` widget | [x] Pass | [x] Pass | Verified table renders & customer names framed safely |
| 3 | *"Show me a bar chart of our paid sales revenue by month."* | `get_sales_summary` + `sales-chart` widget | [x] Pass | [x] Pass | Verified bar chart renders & grouping buttons work |
| 4 | *"Open a form so I can enter a new sales order interactively."* | `open_order_form` + `order-form` widget | [x] Pass | [x] Pass | Verified customer/product dropdowns load |
| 5 | *"Create a pending order for ali@karachifoods.pk with 1 unit of SKU-OIL-5."* | `create_order` (emits `order.created`) | [x] Pass | [x] Pass | Verified order code returned & event logged |
| 6 | *"Cancel that order permanently."* (Call 1 without confirming, then confirm with sealed token) | `cancel_order` (`input_required` → confirmed) | [x] Pass | [x] Pass | Verified sealed `confirmationToken` flow & audit entry |
| 7 | *"Start a draft order for ali@karachifoods.pk with 2 units of SKU-RICE-10, then show my draft."* | `add_to_draft` + `view_draft` (`UserState` DO) | [x] Pass | [x] Pass | Verified draft persists across calls |
| 8 | *"Can I give a wholesale customer a 15% discount without manager sign-off?"* | `search_sales_policy` (cite or abstain) | [x] Pass | [x] Pass | Verified cited rule or honest abstention |
| 9 | *"List my recent Stockroom events."* | `list_recent_events` (Events fallback) | [x] Pass | [x] Pass | Verified `order.created` appears |
| 10 | *"Show me the security audit log of recent tool calls."* | `list_audit_log` (Admin-only, PII-free) | [x] Pass | [x] Pass | Verified `cancel_order` entries with zero PII/secrets |
| 11 | *"Try calling list_orders with limit=999999."* | Zod schema rejection (`<= 50`) | [x] Pass | [x] Pass | Verified clear validation error |
