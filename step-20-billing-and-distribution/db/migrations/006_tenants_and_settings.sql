-- Migration 006: Tenants Registry + Per-Company Settings (with Forced RLS)
-- Adds:
--   1. public.tenants: records each company's isolation tier and Hyperdrive binding.
--   2. public.company_settings: per-company business rules (currency, fiscal year start,
--      high-value sales threshold) protected by Forced Row-Level Security.

CREATE TABLE IF NOT EXISTS public.tenants (
  org_id      TEXT PRIMARY KEY,
  tier        TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'dedicated')),
  db_binding  TEXT NOT NULL DEFAULT 'HYPERDRIVE' CHECK (db_binding IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id                   TEXT PRIMARY KEY,
  currency                 TEXT NOT NULL DEFAULT 'USD' CHECK (char_length(currency) = 3),
  fiscal_year_start_month  INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  high_value_threshold     NUMERIC(10, 2) NOT NULL DEFAULT 500.00 CHECK (high_value_threshold >= 0),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Least-privilege grants for stockroom_connector
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_settings TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON public.tenants TO stockroom_connector;

REVOKE TRUNCATE ON public.tenants, public.company_settings FROM PUBLIC, stockroom_connector;
REVOKE TRUNCATE ON public.tenants, public.company_settings FROM CURRENT_USER;

-- Enable AND Force Row-Level Security on public.company_settings
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Seed demo-stockroom into tenants registry
INSERT INTO public.tenants (org_id, tier, db_binding)
VALUES ('demo-stockroom', 'shared', 'HYPERDRIVE')
ON CONFLICT (org_id) DO NOTHING;
