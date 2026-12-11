Live MCP URL: https://learn-mcp-step-05.naqeebkns.workers.dev/mcp

## Video Walkthrough

- Video link: https://youtu.be/llZQAFpXT3M

## Normalization Walkthrough (Flat Spreadsheet → 1NF → 2NF → 3NF)

### Starting Point: `staging.flat_sales` (`001_staging_flat_sales.sql`)
Stockroom's legacy spreadsheet stored one row per order line with customer details, product details, category details, and order details all repeated on every row. Running queries against it exposed three classic anomalies:
- **Update anomaly:** `Karachi Foods` (`ali@karachifoods.pk`) moved to Lahore in July, so older rows kept `Karachi` while newer rows had `Lahore` — two conflicting cities for the same customer.
- **Insert anomaly:** Because `order_code`, `order_date`, and `customer_email` are `NOT NULL`, a new product cannot be added to the catalog until someone places an order for it.
- **Delete anomaly:** `Saffron Pack 50g` (`SKU-SAFFRON-50`) only appeared in one order (`ORD-2026-019`); deleting that order erases the product completely.
- **Multi-value cells:** Two orders (`ORD-2026-003` and `ORD-2026-011`) jammed two products, two quantities (`"10, 8"`), and two prices (`"24.00, 14.50"`) into single text cells, causing naive SQL sums to undercount revenue.

### 1. First Normal Form (1NF) — `002_normalize_1nf.sql`
- **Rule:** Every cell holds one atomic value (no comma-separated repeating groups), every column has proper types, and every row has a primary key.
- **Columns fixed:** `product_sku`, `product_name`, `category_name`, `category_manager`, `quantity` (converted to `INTEGER CHECK (quantity > 0)`), and `unit_price` (converted to `NUMERIC(10,2) CHECK (unit_price >= 0)`).
- **Result:** Split the 2 multi-item rows using `UNNEST(string_to_array(...))` into `staging.sales_1nf` with primary key `(order_code, product_sku)` (`25` flat rows → `27` atomic order lines).

### 2. Second Normal Form (2NF) — `003_normalize_2nf.sql`
- **Rule:** In a table with a composite primary key `(order_code, product_sku)`, every non-key column must depend on the **whole** key, not just part of it.
- **Columns fixed:**
  - `order_date`, `order_status`, `customer_name`, `customer_email`, and `customer_city` depended only on `order_code` → moved to `staging.orders_2nf`.
  - `product_name`, `category_name`, `category_manager`, and `latest_price` depended only on `product_sku` → moved to `staging.products_2nf`.
  - `quantity` and `unit_price` depended on both `(order_code, product_sku)` → kept in `staging.order_items_2nf`.

### 3. Third Normal Form (3NF) + Tenant-Scoped Keys — `004_normalize_3nf.sql`
- **Rule:** No non-key column may depend on another non-key column (no transitive dependencies).
- **Columns fixed:**
  - In `orders_2nf`, `customer_name` and `customer_city` depended on `customer_email`, not `order_code` → moved to `public.customers` (eliminating the Karachi/Lahore update anomaly).
  - In `products_2nf`, `category_manager` depended on `category_name`, not `product_sku` → moved to `public.categories`.
- **Copy kept on purpose:** `public.order_items.unit_price` intentionally stores the sale price at order time even though `public.products.catalog_price` exists. When `Basmati Rice 10kg` rose from `$24.00` to `$26.50` in July, January–April invoices remained accurate at `$24.00`.
- **Tenant safety:** Every table includes `org_id` in its primary key and in every composite foreign key (`FOREIGN KEY (org_id, ...)`) so Postgres itself prevents cross-tenant references.

## Entity-Relationship (ER) Diagram

```mermaid
erDiagram
  customers {
    text org_id PK
    text customer_id PK
    text name
    text email
    text city
    timestamptz created_at
  }

  categories {
    text org_id PK
    text category_id PK
    text name
    text manager_name
  }

  products {
    text org_id PK
    text product_id PK
    text sku
    text name
    text category_id FK
    numeric catalog_price
  }

  orders {
    text org_id PK
    text order_id PK
    text order_code
    text customer_id FK
    date order_date
    text status
  }

  order_items {
    text org_id PK, FK
    text order_id PK, FK
    text product_id PK, FK
    integer quantity
    numeric unit_price
  }

  customers ||--o{ orders : "places (org_id, customer_id)"
  categories ||--o{ products : "groups (org_id, category_id)"
  orders ||--|{ order_items : "contains (org_id, order_id)"
  products ||--o{ order_items : "sold in (org_id, product_id)"
```

## Practice Questions

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C, 11 D, 12 C, 13 B, 14 B, 15 A

## Reflection

- **What I learned:** I learned how to connect a remote MCP server to Neon Postgres, take a messy flat sales spreadsheet step by step through 1NF, 2NF, and 3NF using numbered SQL migrations, keep `unit_price` on `order_items` on purpose so old invoices never change, scope every primary and foreign key with `org_id`, and answer business questions with fixed parameterized SQL tools instead of letting the model write SQL.
- **What was hard and how I got past it:** Deployed Cloudflare Workers blocked direct raw TCP connections on port 5432 with `pg` (without Hyperdrive yet), and an accidental quote around `DATABASE_URL` caused an `Invalid URL string` error — switching the Worker client to `@neondatabase/serverless` over WebSockets (keeping `client.on("error", ...)` and the same SQL queries) and sanitizing the URL fixed it cleanly, and seeding my own company's `org_id` on the `step-05` Neon branch brought all the live sales data into Claude and ChatGPT.
- **What I will learn next on my own:** I want to learn how Cloudflare Hyperdrive connection pooling and Postgres Row-Level Security (`USING` and `WITH CHECK` policies) work together in Step 6 so the database itself enforces tenant isolation even on write tools.
