-- Migration 003: Second Normal Form (2NF)
-- Rule: In a table with a composite primary key (order_code, product_sku),
--       every non-key column must depend on the WHOLE key, not just part of it.
-- Partial dependencies removed from staging.sales_1nf:
--   - order_date, order_status, customer_* depend ONLY on order_code -> staging.orders_2nf
--   - product_name, category_name, category_manager depend ONLY on product_sku -> staging.products_2nf
--   - quantity and unit_price depend on BOTH (order_code, product_sku) -> staging.order_items_2nf

CREATE TABLE IF NOT EXISTS staging.orders_2nf (
  order_code      TEXT PRIMARY KEY,
  order_date      DATE NOT NULL,
  order_status    TEXT NOT NULL,
  customer_name   TEXT NOT NULL,
  customer_email  TEXT NOT NULL,
  customer_city   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS staging.products_2nf (
  product_sku       TEXT PRIMARY KEY,
  product_name      TEXT NOT NULL,
  category_name     TEXT NOT NULL,
  category_manager  TEXT NOT NULL,
  latest_price      NUMERIC(10, 2) NOT NULL CHECK (latest_price >= 0)
);

CREATE TABLE IF NOT EXISTS staging.order_items_2nf (
  order_code   TEXT NOT NULL REFERENCES staging.orders_2nf (order_code),
  product_sku  TEXT NOT NULL REFERENCES staging.products_2nf (product_sku),
  quantity     INTEGER NOT NULL CHECK (quantity > 0),
  unit_price   NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (order_code, product_sku)
);

INSERT INTO staging.orders_2nf (
  order_code, order_date, order_status, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (order_code)
  order_code, order_date, order_status, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY order_code, order_date DESC
ON CONFLICT (order_code) DO NOTHING;

INSERT INTO staging.products_2nf (
  product_sku, product_name, category_name, category_manager, latest_price
)
SELECT DISTINCT ON (product_sku)
  product_sku, product_name, category_name, category_manager, unit_price
FROM staging.sales_1nf
ORDER BY product_sku, order_date DESC
ON CONFLICT (product_sku) DO NOTHING;

INSERT INTO staging.order_items_2nf (
  order_code, product_sku, quantity, unit_price
)
SELECT order_code, product_sku, quantity, unit_price
FROM staging.sales_1nf
ON CONFLICT (order_code, product_sku) DO NOTHING;
