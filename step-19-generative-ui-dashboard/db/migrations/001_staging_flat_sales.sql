-- Migration 001: Load Stockroom's legacy flat sales spreadsheet into staging.flat_sales.
-- This table intentionally preserves real spreadsheet flaws so we can inspect
-- update, insert, and delete anomalies before normalizing through 1NF, 2NF, and 3NF.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id            SERIAL PRIMARY KEY,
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
  quantity          TEXT NOT NULL,
  unit_price        TEXT NOT NULL
);

INSERT INTO staging.flat_sales (
  order_code, order_date, order_status,
  customer_name, customer_email, customer_city,
  product_sku, product_name, category_name, category_manager,
  quantity, unit_price
) VALUES
  -- January 2026
  ('ORD-2026-001', '2026-01-08', 'paid',      'Karachi Foods',            'ali@karachifoods.pk',     'Karachi',    'SKU-RICE-10',  'Basmati Rice 10kg',                'Grains',    'Bilal',  '20',   '24.00'),
  ('ORD-2026-001', '2026-01-08', 'paid',      'Karachi Foods',            'ali@karachifoods.pk',     'Karachi',    'SKU-OIL-5',    'Cooking Oil 5L',                   'Oils',      'Sana',   '15',   '14.50'),
  ('ORD-2026-002', '2026-01-19', 'paid',      'Lahore Mart',              'zara@lahoremart.pk',      'Lahore',     'SKU-TEA-1',    'Black Tea 1kg',                    'Beverages', 'Hamza',  '30',   '9.00'),
  -- February 2026 (1NF violation: two products jammed into one row)
  ('ORD-2026-003', '2026-02-05', 'paid',      'Islamabad Fresh',          'omar@isbfresh.pk',        'Islamabad',  'SKU-RICE-10, SKU-OIL-5', 'Basmati Rice 10kg, Cooking Oil 5L', 'Grains, Oils', 'Bilal, Sana', '10, 8', '24.00, 14.50'),
  ('ORD-2026-004', '2026-02-22', 'paid',      'Multan Grocers',           'hina@multangrocers.pk',   'Multan',     'SKU-FLOUR-20', 'Whole Wheat Flour 20kg',           'Grains',    'Bilal',  '25',   '16.00'),
  -- March 2026
  ('ORD-2026-005', '2026-03-11', 'paid',      'Karachi Foods',            'ali@karachifoods.pk',     'Karachi',    'SKU-MILK-12',  'UHT Milk Carton (12x1L)',          'Dairy',     'Ayesha', '40',   '12.00'),
  ('ORD-2026-006', '2026-03-27', 'paid',      'Peshawar Traders',         'tariq@peshawartraders.pk','Peshawar',   'SKU-TEA-1',    'Black Tea 1kg',                    'Beverages', 'Hamza',  '50',   '9.00'),
  -- April 2026
  ('ORD-2026-007', '2026-04-06', 'paid',      'Lahore Mart',              'zara@lahoremart.pk',      'Lahore',     'SKU-RICE-10',  'Basmati Rice 10kg',                'Grains',    'Bilal',  '35',   '24.00'),
  ('ORD-2026-007', '2026-04-06', 'paid',      'Lahore Mart',              'zara@lahoremart.pk',      'Lahore',     'SKU-SPICE-1',  'Garam Masala 1kg',                 'Spices',    'Usman',  '12',   '11.50'),
  ('ORD-2026-008', '2026-04-18', 'cancelled', 'Faisalabad Cash & Carry',  'kamran@faisalabadcc.pk',  'Faisalabad', 'SKU-OIL-5',    'Cooking Oil 5L',                   'Oils',      'Sana',   '10',   '14.50'),
  -- May 2026
  ('ORD-2026-009', '2026-05-09', 'paid',      'Islamabad Fresh',          'omar@isbfresh.pk',        'Islamabad',  'SKU-MILK-12',  'UHT Milk Carton (12x1L)',          'Dairy',     'Ayesha', '30',   '12.00'),
  ('ORD-2026-010', '2026-05-21', 'paid',      'Karachi Foods',            'ali@karachifoods.pk',     'Karachi',    'SKU-SPICE-1',  'Garam Masala 1kg',                 'Spices',    'Usman',  '18',   '11.50'),
  -- June 2026 (1NF violation: two products jammed into one row)
  ('ORD-2026-011', '2026-06-14', 'paid',      'Multan Grocers',           'hina@multangrocers.pk',   'Multan',     'SKU-TEA-1, SKU-MILK-12', 'Black Tea 1kg, UHT Milk Carton (12x1L)', 'Beverages, Dairy', 'Hamza, Ayesha', '20, 15', '9.00, 12.00'),
  -- July 2026 (Basmati Rice catalog price rises from 24.00 to 26.50; Karachi Foods opens Lahore hub -> UPDATE ANOMALY!)
  ('ORD-2026-012', '2026-07-04', 'paid',      'Karachi Foods',            'ali@karachifoods.pk',     'Lahore',     'SKU-RICE-10',  'Basmati Rice 10kg',                'Grains',    'Bilal',  '30',   '26.50'),
  ('ORD-2026-013', '2026-07-19', 'paid',      'Peshawar Traders',         'tariq@peshawartraders.pk','Peshawar',   'SKU-FLOUR-20', 'Whole Wheat Flour 20kg',           'Grains',    'Bilal',  '40',   '16.00'),
  -- August 2026
  ('ORD-2026-014', '2026-08-08', 'paid',      'Lahore Mart',              'zara@lahoremart.pk',      'Lahore',     'SKU-OIL-5',    'Cooking Oil 5L',                   'Oils',      'Sana',   '28',   '14.50'),
  ('ORD-2026-014', '2026-08-08', 'paid',      'Lahore Mart',              'zara@lahoremart.pk',      'Lahore',     'SKU-MILK-12',  'UHT Milk Carton (12x1L)',          'Dairy',     'Ayesha', '22',   '12.00'),
  -- September 2026
  ('ORD-2026-015', '2026-09-12', 'paid',      'Faisalabad Cash & Carry',  'kamran@faisalabadcc.pk',  'Faisalabad', 'SKU-RICE-10',  'Basmati Rice 10kg',                'Grains',    'Bilal',  '25',   '26.50'),
  ('ORD-2026-016', '2026-09-25', 'paid',      'Islamabad Fresh',          'omar@isbfresh.pk',        'Islamabad',  'SKU-SPICE-1',  'Garam Masala 1kg',                 'Spices',    'Usman',  '16',   '11.50'),
  -- October 2026 (Karachi Foods again recorded with 'Lahore' while Jan-May rows still say 'Karachi')
  ('ORD-2026-017', '2026-10-10', 'paid',      'Karachi Foods',            'ali@karachifoods.pk',     'Lahore',     'SKU-OIL-5',    'Cooking Oil 5L',                   'Oils',      'Sana',   '35',   '14.50'),
  ('ORD-2026-017', '2026-10-10', 'paid',      'Karachi Foods',            'ali@karachifoods.pk',     'Lahore',     'SKU-TEA-1',    'Black Tea 1kg',                    'Beverages', 'Hamza',  '25',   '9.00'),
  -- November 2026 (Delete anomaly: SKU-SAFFRON-50 only exists on this single order!)
  ('ORD-2026-018', '2026-11-05', 'paid',      'Lahore Mart',              'zara@lahoremart.pk',      'Lahore',     'SKU-FLOUR-20', 'Whole Wheat Flour 20kg',           'Grains',    'Bilal',  '30',   '16.00'),
  ('ORD-2026-019', '2026-11-18', 'paid',      'Multan Grocers',           'hina@multangrocers.pk',   'Multan',     'SKU-SAFFRON-50','Saffron Pack 50g',                'Spices',    'Usman',  '4',    '45.00'),
  -- December 2026
  ('ORD-2026-020', '2026-12-03', 'pending',   'Karachi Foods',            'ali@karachifoods.pk',     'Lahore',     'SKU-RICE-10',  'Basmati Rice 10kg',                'Grains',    'Bilal',  '45',   '26.50'),
  ('ORD-2026-021', '2026-12-07', 'paid',      'Peshawar Traders',         'tariq@peshawartraders.pk','Peshawar',   'SKU-OIL-5',    'Cooking Oil 5L',                   'Oils',      'Sana',   '20',   '14.50');
