-- Step 21 Capstone: Stockroom Inventory 3NF Schema (Forced Row-Level Security)
-- Completely independent of the Steps 1-20 sales tables so earlier steps keep working.

CREATE TABLE IF NOT EXISTS public.inv_suppliers (
  org_id          TEXT NOT NULL,
  supplier_id     TEXT NOT NULL,
  name            TEXT NOT NULL,
  email           TEXT NOT NULL,
  lead_time_days  INTEGER NOT NULL DEFAULT 5 CHECK (lead_time_days >= 1 AND lead_time_days <= 180),
  payment_terms   TEXT NOT NULL DEFAULT 'Net-30',
  notes           TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS public.inv_products (
  org_id          TEXT NOT NULL,
  product_id      TEXT NOT NULL,
  sku             TEXT NOT NULL,
  name            TEXT NOT NULL,
  category        TEXT NOT NULL,
  supplier_id     TEXT NOT NULL,
  unit_cost       NUMERIC(10, 2) NOT NULL CHECK (unit_cost >= 0),
  stock_on_hand   INTEGER NOT NULL DEFAULT 0 CHECK (stock_on_hand >= 0),
  reorder_point   INTEGER NOT NULL DEFAULT 10 CHECK (reorder_point >= 0),
  reorder_qty     INTEGER NOT NULL DEFAULT 25 CHECK (reorder_qty >= 1),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.inv_suppliers (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS public.inv_stock_movements (
  org_id              TEXT NOT NULL,
  movement_id         TEXT NOT NULL,
  product_id          TEXT NOT NULL,
  delta               INTEGER NOT NULL CHECK (delta <> 0),
  reason              TEXT NOT NULL CHECK (
                        reason IN ('receive_po', 'sale_dispatch', 'cycle_count', 'damaged', 'manual_adjustment')
                      ),
  reference_code      TEXT NOT NULL DEFAULT '',
  created_by_user_id  TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.inv_products (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS public.inv_purchase_orders (
  org_id              TEXT NOT NULL,
  po_id               TEXT NOT NULL,
  po_code             TEXT NOT NULL,
  supplier_id         TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'ordered' CHECK (
                        status IN ('draft', 'ordered', 'received', 'cancelled')
                      ),
  expected_date       DATE NOT NULL,
  notes               TEXT NOT NULL DEFAULT '',
  created_by_user_id  TEXT NOT NULL,
  approved_by_user_id TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_code),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.inv_suppliers (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS public.inv_purchase_order_items (
  org_id      TEXT NOT NULL,
  po_id       TEXT NOT NULL,
  product_id  TEXT NOT NULL,
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  unit_cost   NUMERIC(10, 2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES public.inv_purchase_orders (org_id, po_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES public.inv_products (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS public.inv_reorder_playbooks (
  org_id              TEXT PRIMARY KEY,
  reorder_rules       TEXT NOT NULL,
  approval_rules      TEXT NOT NULL,
  preferred_carriers  TEXT NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Enable and FORCE Row-Level Security on every single inventory table
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'inv_suppliers',
    'inv_products',
    'inv_stock_movements',
    'inv_purchase_orders',
    'inv_purchase_order_items',
    'inv_reorder_playbooks'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_isolation ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I_tenant_isolation ON public.%I AS PERMISSIVE FOR ALL TO PUBLIC USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      tbl,
      tbl
    );
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO stockroom_connector', tbl);
    EXECUTE format('REVOKE TRUNCATE ON public.%I FROM PUBLIC, stockroom_connector', tbl);
  END LOOP;
END $$;
