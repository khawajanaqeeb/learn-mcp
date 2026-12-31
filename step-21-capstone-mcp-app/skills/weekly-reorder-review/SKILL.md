---
name: weekly-reorder-review
description: Run a structured weekly warehouse reorder review using Stockroom Inventory tools and the company's custom reorder playbook.
---

# Weekly Reorder Review (Stockroom Inventory)

Use this procedure whenever a warehouse manager or buyer asks for a weekly stock check, reorder plan, or restock review.

## Steps

1. **Check the company's custom reorder playbook first**
   - Read the company's `reorder-playbook` skill (or call `get_reorder_playbook` if the client does not expose Skills over MCP).
   - Respect the company's minimum order quantities, preferred lead-time buffer, and approval thresholds.

2. **Pull executive KPIs and low-stock items**
   - Call `get_inventory_kpis` to see total stock value, low-stock count, open PO value, and any active PO draft.
   - Call `list_inventory` with `lowStockOnly: true` to inspect every SKU at or below its `reorderPoint`.

3. **Check open purchase orders before reordering**
   - Call `list_purchase_orders` with `status: "sent"` (and `"draft"`) so you do not double-order stock that is already on the way.

4. **Build a draft Purchase Order (do not submit blindly)**
   - Group needed SKUs by supplier and stage them with `add_to_po_draft` (stored in the user's Durable Object draft).
   - Summarize the proposed quantities, unit costs, supplier lead times, and total spend.
   - Ask the buyer to review and confirm before calling `submit_po_draft` or `create_purchase_order`.

See `references/CHECKLIST.md` for the sign-off checklist.
