-- Step 16: Append-only structured audit log (Forced Row-Level Security).
-- Records WHO called WHICH tool, WHEN, and with WHAT outcome — NEVER secrets,
-- bearer tokens, or customer PII (emails, phones, addresses, or raw arguments).

CREATE TABLE IF NOT EXISTS public.audit_log (
  org_id       TEXT NOT NULL,
  audit_id     TEXT NOT NULL,
  actor_type   TEXT NOT NULL CHECK (actor_type IN ('user', 'service')),
  actor_id     TEXT NOT NULL,
  tool_name    TEXT NOT NULL,
  outcome      TEXT NOT NULL CHECK (
                 outcome IN ('ok', 'denied', 'confirmation_required', 'rate_limited', 'error')
               ),
  duration_ms  INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS idx_audit_log_org_created
  ON public.audit_log (org_id, created_at DESC);

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS audit_log_tenant_isolation ON public.audit_log;
CREATE POLICY audit_log_tenant_isolation
  ON public.audit_log
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Append-only for stockroom_connector: can SELECT and INSERT, never UPDATE/DELETE/TRUNCATE.
GRANT SELECT, INSERT ON public.audit_log TO stockroom_connector;
REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_log FROM PUBLIC, stockroom_connector;
