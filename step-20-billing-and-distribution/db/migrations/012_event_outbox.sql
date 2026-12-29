-- Step 15: Transactional Outbox for MCP Events (`order.created`, `sales.threshold_reached`).
-- Every event is inserted inside the SAME Postgres transaction as the business write
-- (for example `create_order`), so a rolled-back order never emits an event and a failed
-- queue send after commit never loses the event record.
-- Protected by Forced Row-Level Security keyed by (org_id, event_id).

CREATE TABLE IF NOT EXISTS public.event_outbox (
  org_id              TEXT NOT NULL,
  event_id            TEXT NOT NULL,
  event_type          TEXT NOT NULL CHECK (
                        event_type IN ('order.created', 'sales.threshold_reached')
                      ),
  payload_json        JSONB NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (
                        status IN ('pending', 'queued', 'delivered', 'failed')
                      ),
  created_by_user_id  TEXT NOT NULL,
  delivery_attempts   INTEGER NOT NULL DEFAULT 0,
  delivered_count     INTEGER NOT NULL DEFAULT 0,
  last_error          TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at        TIMESTAMPTZ,
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_event_outbox_org_created
  ON public.event_outbox (org_id, created_at DESC);

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS event_outbox_tenant_isolation ON public.event_outbox;
CREATE POLICY event_outbox_tenant_isolation
  ON public.event_outbox
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.event_outbox TO stockroom_connector;
REVOKE TRUNCATE ON public.event_outbox FROM PUBLIC, stockroom_connector;
