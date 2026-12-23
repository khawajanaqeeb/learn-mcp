# Monthly Sales Review — Quality Checklist

Before sending the final monthly sales review, verify every item:

- [ ] Every revenue number comes directly from `get_sales_summary` or `list_orders` (zero hand-computed sums).
- [ ] Both the **Sales Chart** (`get_sales_summary`) and **Orders Table** (`list_orders`) were called when relevant so clients with MCP Apps render visual screens.
- [ ] Pending or cancelled orders are separated from paid revenue.
- [ ] Any policy rule mentioned includes its exact `documentId:line` citation from `search_sales_policy`.
- [ ] Recommendations stay grounded in the signed-in company's own data and playbook targets.
