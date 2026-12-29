-- Step 10: Per-company playbook settings for the dynamic company-playbook MCP Skill.
-- Stored as plain data under Forced Row-Level Security (one row per org_id).

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id         TEXT PRIMARY KEY,
  sales_targets  TEXT NOT NULL DEFAULT '',
  product_terms  TEXT NOT NULL DEFAULT '',
  sign_off_steps TEXT NOT NULL DEFAULT '',
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS company_playbooks_tenant_isolation ON public.company_playbooks;
CREATE POLICY company_playbooks_tenant_isolation
  ON public.company_playbooks
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_playbooks TO stockroom_connector;
REVOKE TRUNCATE ON public.company_playbooks FROM PUBLIC, stockroom_connector;
