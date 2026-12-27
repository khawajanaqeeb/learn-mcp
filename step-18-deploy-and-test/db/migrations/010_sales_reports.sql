-- Step 13: Durable year-end sales reports driven by Cloudflare Workflows.
-- Keyed by (org_id, run_id) so every upsert and publish step is 100% idempotent
-- on Workflow retries, protected by Forced Row-Level Security.

CREATE TABLE IF NOT EXISTS public.sales_reports (
  org_id              TEXT NOT NULL,
  run_id              TEXT NOT NULL,
  started_by_user_id  TEXT NOT NULL,
  report_year         INTEGER NOT NULL CHECK (report_year >= 2000 AND report_year <= 2100),
  status              TEXT NOT NULL CHECK (
                        status IN ('queued', 'running', 'awaiting_approval', 'published', 'refused', 'failed')
                      ),
  current_step        TEXT NOT NULL DEFAULT 'queued',
  summary_json        JSONB,
  approved_by_user_id TEXT,
  approval_note       TEXT,
  approved_at         TIMESTAMPTZ,
  published_at        TIMESTAMPTZ,
  refused_reason      TEXT,
  error_message       TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, run_id)
);

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sales_reports_tenant_isolation ON public.sales_reports;
CREATE POLICY sales_reports_tenant_isolation
  ON public.sales_reports
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.sales_reports TO stockroom_connector;
REVOKE TRUNCATE ON public.sales_reports FROM PUBLIC, stockroom_connector;
