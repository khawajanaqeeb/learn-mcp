Live MCP URL: https://learn-mcp-step-06.naqeebkns.workers.dev/mcp

## Video Walkthrough

- Video link: https://youtu.be/oL7zQ4Lw8c0

## Production Data Access & Security Summary

- **Cloudflare Hyperdrive (`HYPERDRIVE`, ID `c6f019989ab042f8bae493c4dc2cf08f`):** Pools short-lived Worker requests to the `step-06` Neon Postgres branch using `node-postgres` (`pg`), with **query caching disabled (`--caching-disabled=true`)** so cached SQL responses can never leak across companies when `app.tenant_id` changes per transaction.
- **Least-Privilege Role (`stockroom_connector`):** Created in SQL (`005_rls_and_connector_role.sql`) with `NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE` (never in the Neon Console, which adds `neon_superuser` / `BYPASSRLS`). Granted only `SELECT, INSERT, UPDATE, DELETE` on the 5 business tables (`customers`, `categories`, `products`, `orders`, `order_items`) and read-only `SELECT` on `staging.flat_sales`. `CREATE` on `public` and `TRUNCATE` on all business tables are revoked for both roles.
- **Forced Row-Level Security & `forTenant`:** Every business table has both `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, with a `tenant_isolation` policy for `TO PUBLIC` enforcing `org_id = current_setting('app.tenant_id', true)` in both `USING` and `WITH CHECK` (failing closed when no company is set). Every MCP tool runs through `forTenant(env, orgId, fn)` in `src/db.ts`, which opens a transaction and sets `set_config('app.tenant_id', $1, true)` (transaction-local only, from the verified JWT token).
- **Production Tools:** Added cursor-paginated `list_orders` (filters by date range, customer, product SKU, status), compact `get_sales_summary` (by month, product, or customer), and transactional `create_order` (atomic insert of `orders` + `order_items`, copying `catalog_price` into `unit_price`, returning identical `"Customer not found"` / `"Product not found"` errors whether a row is missing or belongs to another company).

## Which Check Catches Which Planted Bug

| Planted Bug | Caught By | Why |
| --- | --- | --- |
| 1. Policy with `WITH CHECK (true)` on a business table | **Data Matrix write test** (`test/mcp.test.ts`) | Acting as Company B (`app.tenant_id = orgB`), the matrix attempts to `INSERT` a row with `org_id = orgA`. Real RLS rejects it with `row-level security policy`; a `WITH CHECK (true)` bug lets the write succeed and fails the test. |
| 2. A query run outside `forTenant` (no `app.tenant_id` set) | **Fail-closed connector test** (`test/mcp.test.ts`) | Connects as `stockroom_connector` without calling `set_config` and queries all 5 tables. With `current_setting('app.tenant_id', true)`, every table returns `0` rows (fails closed) and writes are rejected. |
| 3. A tool query that omits `WHERE org_id = ...` | **Static Query Check** (`test/mcp.test.ts`) | The RLS Data Matrix **cannot** catch this bug because Forced RLS still hides the other company's rows. Inspecting every SQL query in `src/sales-queries.ts` that touches a business table and asserting an explicit `org_id` predicate catches it directly, preserving defense-in-depth. |

## Practice Questions

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B, 11 A, 12 D, 13 D, 14 B, 15 C

## Reflection

- **What I learned:** I learned how to make Neon Postgres production-ready for an MCP server by pooling connections through Cloudflare Hyperdrive (with query caching turned off), creating a least-privilege `stockroom_connector` role in SQL with `NOBYPASSRLS` and no `TRUNCATE`, forcing Row-Level Security (`USING` and `WITH CHECK`) on all 5 business tables inside a single `forTenant` transaction helper (`set_config('app.tenant_id', $1, true)`), and building paginated `list_orders`, `get_sales_summary`, and transactional `create_order` tools.
- **What was hard and how I got past it:** Understanding all the small places where tenant data can still leak outside RLS — like Hyperdrive query caching, table owners skipping RLS without `FORCE`, roles created in Neon Console getting `BYPASSRLS`, and why a missing `WHERE org_id` isn't caught by the RLS Data Matrix alone — was the trickiest part, and testing every guard on my real `step-06-dev` branch with both the Data Matrix and a static query check made everything click clearly.
- **What I will learn next on my own:** I want to research how multi-tenant architectures combine shared RLS tables with dedicated Neon databases for enterprise customers in Step 7, and how Postgres `security_invoker` views work under RLS.
