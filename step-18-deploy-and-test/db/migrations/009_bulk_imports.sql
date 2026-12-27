-- Step 12: Background bulk order imports with Cloudflare Queues.
-- Every row result is keyed by (org_id, import_id, row_number) so at-least-once
-- queue redeliveries are 100% idempotent and never create duplicate orders.

CREATE TABLE IF NOT EXISTS public.imports (
  org_id             TEXT NOT NULL,
  import_id          TEXT NOT NULL,
  started_by_user_id TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'refused')),
  refused_reason     TEXT,
  total_rows         INTEGER NOT NULL CHECK (total_rows >= 0),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.import_row_results (
  org_id       TEXT NOT NULL,
  import_id    TEXT NOT NULL,
  row_number   INTEGER NOT NULL CHECK (row_number >= 1),
  status       TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
  order_id     TEXT,
  error_reason TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.imports (org_id, import_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS import_row_results_status_idx
  ON public.import_row_results (org_id, import_id, status);

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS imports_tenant_isolation ON public.imports;
CREATE POLICY imports_tenant_isolation
  ON public.imports
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_row_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_row_results FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS import_row_results_tenant_isolation ON public.import_row_results;
CREATE POLICY import_row_results_tenant_isolation
  ON public.import_row_results
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.imports, public.import_row_results TO stockroom_connector;
REVOKE TRUNCATE ON public.imports, public.import_row_results FROM PUBLIC, stockroom_connector;
