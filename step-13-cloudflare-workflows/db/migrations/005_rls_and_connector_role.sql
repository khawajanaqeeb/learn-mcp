-- Migration 005: Least-Privilege Connector Role (NOBYPASSRLS) + Forced Row-Level Security
-- Book lessons 19.8, 19.9, 19.10:
--   1. Create `stockroom_connector` in SQL with NOBYPASSRLS (never in Neon Console,
--      which would add neon_superuser / BYPASSRLS).
--   2. Grant only SELECT, INSERT, UPDATE, DELETE on the 5 business tables (no DDL,
--      no CREATE on schema public, no TRUNCATE for either role).
--   3. ENABLE and FORCE ROW LEVEL SECURITY on every business table with a policy
--      for ALL roles (TO PUBLIC) using current_setting('app.tenant_id', true) in both
--      USING and WITH CHECK so queries fail closed when no tenant is set.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  ELSE
    ALTER ROLE stockroom_connector WITH LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

-- Least-privilege schema & table grants for the Worker connector role
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM stockroom_connector;
GRANT USAGE ON SCHEMA public TO stockroom_connector;
GRANT USAGE ON SCHEMA staging TO stockroom_connector;

REVOKE ALL ON public.customers, public.categories, public.products, public.orders, public.order_items
  FROM stockroom_connector;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.customers, public.categories, public.products, public.orders, public.order_items
  TO stockroom_connector;

-- Read-only access to the legacy comparison spreadsheet (for compare_designs)
GRANT SELECT ON staging.flat_sales TO stockroom_connector;

-- RLS does not apply to TRUNCATE: revoke TRUNCATE from both roles
REVOKE TRUNCATE ON public.customers, public.categories, public.products, public.orders, public.order_items
  FROM PUBLIC, stockroom_connector;
REVOKE TRUNCATE ON public.customers, public.categories, public.products, public.orders, public.order_items
  FROM CURRENT_USER;

-- Enable AND Force Row-Level Security on every business table
ALTER TABLE public.customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers   FORCE  ROW LEVEL SECURITY;

ALTER TABLE public.categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories  FORCE  ROW LEVEL SECURITY;

ALTER TABLE public.products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products    FORCE  ROW LEVEL SECURITY;

ALTER TABLE public.orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders      FORCE  ROW LEVEL SECURITY;

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE  ROW LEVEL SECURITY;

-- Policy for ALL roles (TO PUBLIC) so both connector and owner (under FORCE RLS)
-- must set app.tenant_id via set_config('app.tenant_id', $1, true) inside a transaction.
DROP POLICY IF EXISTS tenant_isolation ON public.customers;
CREATE POLICY tenant_isolation ON public.customers
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON public.categories;
CREATE POLICY tenant_isolation ON public.categories
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON public.products;
CREATE POLICY tenant_isolation ON public.products
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON public.orders;
CREATE POLICY tenant_isolation ON public.orders
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON public.order_items;
CREATE POLICY tenant_isolation ON public.order_items
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
