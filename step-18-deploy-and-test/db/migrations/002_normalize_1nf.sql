-- Migration 002: First Normal Form (1NF)
-- Rule: Every cell holds one atomic value; no comma-separated repeating groups;
--       every row has a defined primary key and proper numeric types.
-- Columns fixed from staging.flat_sales:
--   product_sku, product_name, category_name, category_manager, quantity, unit_price

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  order_code        TEXT NOT NULL,
  order_date        DATE NOT NULL,
  order_status      TEXT NOT NULL,
  customer_name     TEXT NOT NULL,
  customer_email    TEXT NOT NULL,
  customer_city     TEXT NOT NULL,
  product_sku       TEXT NOT NULL,
  product_name      TEXT NOT NULL,
  category_name     TEXT NOT NULL,
  category_manager  TEXT NOT NULL,
  quantity          INTEGER NOT NULL CHECK (quantity > 0),
  unit_price        NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (order_code, product_sku)
);

INSERT INTO staging.sales_1nf (
  order_code, order_date, order_status,
  customer_name, customer_email, customer_city,
  product_sku, product_name, category_name, category_manager,
  quantity, unit_price
)
SELECT
  f.order_code,
  f.order_date,
  f.order_status,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  btrim(u.sku) AS product_sku,
  btrim(u.pname) AS product_name,
  btrim(u.cname) AS category_name,
  btrim(u.cmgr) AS category_manager,
  btrim(u.qty)::INTEGER AS quantity,
  btrim(u.price)::NUMERIC(10, 2) AS unit_price
FROM staging.flat_sales f
CROSS JOIN LATERAL UNNEST(
  string_to_array(f.product_sku, ','),
  string_to_array(f.product_name, ','),
  string_to_array(f.category_name, ','),
  string_to_array(f.category_manager, ','),
  string_to_array(f.quantity, ','),
  string_to_array(f.unit_price, ',')
) AS u(sku, pname, cname, cmgr, qty, price)
ON CONFLICT (order_code, product_sku) DO NOTHING;
