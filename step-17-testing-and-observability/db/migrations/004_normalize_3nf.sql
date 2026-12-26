-- Migration 004: Third Normal Form (3NF) + Tenant-Scoped Composite Keys
-- Rule: No non-key column may depend on another non-key column (no transitive dependencies).
-- Transitive dependencies removed from 2NF:
--   - In staging.orders_2nf: customer_name and customer_city depend on customer_email,
--     not on order_code -> moved to public.customers (fixes the Karachi/Lahore update anomaly!).
--   - In staging.products_2nf: category_manager depends on category_name,
--     not on product_sku -> moved to public.categories.
-- Copy kept on purpose:
--   - order_items.unit_price is stored at sale time even though products.catalog_price exists,
--     so historical invoices stay accurate when catalog prices change later.
-- Tenant safety (Book Lesson 19.7):
--   - Every table includes org_id in its primary key and in every composite foreign key,
--     so Postgres itself prevents any row from referencing another company's row.

CREATE TABLE IF NOT EXISTS public.customers (
  org_id       TEXT NOT NULL,
  customer_id  TEXT NOT NULL,
  name         TEXT NOT NULL,
  email        TEXT NOT NULL,
  city         TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS public.categories (
  org_id       TEXT NOT NULL,
  category_id  TEXT NOT NULL,
  name         TEXT NOT NULL,
  manager_name TEXT NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id         TEXT NOT NULL,
  product_id     TEXT NOT NULL,
  sku            TEXT NOT NULL,
  name           TEXT NOT NULL,
  category_id    TEXT NOT NULL,
  catalog_price  NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE IF NOT EXISTS public.orders (
  org_id        TEXT NOT NULL,
  order_id      TEXT NOT NULL,
  order_code    TEXT NOT NULL,
  customer_id   TEXT NOT NULL,
  order_date    DATE NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('paid', 'pending', 'cancelled')),
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_code),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS public.order_items (
  org_id      TEXT NOT NULL,
  order_id    TEXT NOT NULL,
  product_id  TEXT NOT NULL,
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  unit_price  NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- Load normalized sample data into the demo company ('demo-stockroom').
-- Use each customer's most recent city so Karachi Foods has one consistent city ('Lahore').
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (customer_email)
  'demo-stockroom',
  'cust-' || substr(md5(customer_email), 1, 8),
  customer_name,
  customer_email,
  customer_city
FROM staging.orders_2nf
ORDER BY customer_email, order_date DESC
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO public.categories (org_id, category_id, name, manager_name)
SELECT DISTINCT ON (category_name)
  'demo-stockroom',
  'cat-' || substr(md5(category_name), 1, 8),
  category_name,
  category_manager
FROM staging.products_2nf
ORDER BY category_name
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
SELECT
  'demo-stockroom',
  'prod-' || substr(md5(p.product_sku), 1, 8),
  p.product_sku,
  p.product_name,
  c.category_id,
  p.latest_price
FROM staging.products_2nf p
INNER JOIN public.categories c
  ON c.org_id = 'demo-stockroom' AND c.name = p.category_name
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO public.orders (org_id, order_id, order_code, customer_id, order_date, status)
SELECT
  'demo-stockroom',
  'ord-' || substr(md5(o.order_code), 1, 8),
  o.order_code,
  cust.customer_id,
  o.order_date,
  o.order_status
FROM staging.orders_2nf o
INNER JOIN public.customers cust
  ON cust.org_id = 'demo-stockroom' AND cust.email = o.customer_email
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
  'demo-stockroom',
  ord.order_id,
  prod.product_id,
  oi.quantity,
  oi.unit_price
FROM staging.order_items_2nf oi
INNER JOIN public.orders ord
  ON ord.org_id = 'demo-stockroom' AND ord.order_code = oi.order_code
INNER JOIN public.products prod
  ON prod.org_id = 'demo-stockroom' AND prod.sku = oi.product_sku
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
