# Stockroom Inventory — 25-Prompt Eval Results

- **Server:** `learn-mcp-step-21` (Stockroom Inventory MCP App)
- **Dataset:** `evals/inventory-prompts.json` (25 warehouse worker & manager prompts)
- **Verified in:** `test/inventory.test.ts` (Cloudflare Workers runtime via `@cloudflare/vitest-plugin`)
- **Result:** **25 / 25 (100%)** prompts matched registered tools and expected MCP Apps widget URIs (`ui://stockroom-inv/*`), and **5 / 5** end-to-end security, tenancy, transaction, Durable Object, and prompt-injection tests passed.

| Category | Prompt IDs | Expected Tool(s) | Widget Rendered | Result |
| --- | --- | --- | --- | --- |
| Executive KPI Dashboard | INV01–INV02, INV25 | `get_inventory_kpis` | `ui://stockroom-inv/inventory-kpi.html` | 3/3 Pass |
| Warehouse Stock Table | INV03–INV06 | `list_inventory` | `ui://stockroom-inv/stock-table.html` | 4/4 Pass |
| Suppliers & PO Read | INV07–INV09 | `list_suppliers`, `list_purchase_orders`, `view_purchase_order` | `ui://stockroom-inv/po-card.html` (INV09) | 3/3 Pass |
| Reorder Form | INV10–INV11 | `open_reorder_form` | `ui://stockroom-inv/reorder-form.html` | 2/2 Pass |
| Stock & PO Writes | INV12–INV15 | `record_stock_movement`, `create_purchase_order`, `receive_purchase_order` | `ui://stockroom-inv/po-card.html` (INV15) | 4/4 Pass |
| Destructive Confirmation | INV16, INV20 | `cancel_purchase_order`, `clear_po_draft` | None (HMAC-sealed elicitation) | 2/2 Pass |
| Durable Object PO Draft | INV17–INV19 | `add_to_po_draft`, `view_po_draft`, `submit_po_draft` | None | 3/3 Pass |
| Skills over MCP & Admin | INV21–INV24 | `get_reorder_playbook`, `update_reorder_playbook`, `list_company_members`, `list_audit_log` | None | 4/4 Pass |
