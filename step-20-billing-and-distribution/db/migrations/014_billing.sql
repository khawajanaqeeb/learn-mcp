-- Step 20: Billing plans, server-recorded Stripe Checkout sessions, and
-- idempotent webhook event tracking (Forced Row-Level Security).

CREATE TABLE IF NOT EXISTS public.company_plans (
  org_id                  TEXT PRIMARY KEY,
  plan_id                 TEXT NOT NULL DEFAULT 'free' CHECK (plan_id IN ('free', 'pro', 'team')),
  status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'cancelled')),
  stripe_customer_id      TEXT,
  stripe_subscription_id  TEXT,
  last_event_created_at   BIGINT NOT NULL DEFAULT 0,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_plans FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS company_plans_tenant_isolation ON public.company_plans;
CREATE POLICY company_plans_tenant_isolation
  ON public.company_plans
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_plans TO stockroom_connector;
REVOKE TRUNCATE ON public.company_plans FROM PUBLIC, stockroom_connector;

-- Server-recorded Checkout sessions: maps session_id -> (org_id, target_plan_id).
-- Webhooks MUST look up the company from this table, NEVER from client metadata.
CREATE TABLE IF NOT EXISTS public.billing_checkout_sessions (
  org_id              TEXT NOT NULL,
  session_id          TEXT NOT NULL,
  target_plan_id      TEXT NOT NULL CHECK (target_plan_id IN ('pro', 'team')),
  created_by_user_id  TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'expired')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at        TIMESTAMPTZ,
  PRIMARY KEY (org_id, session_id),
  UNIQUE (session_id)
);

ALTER TABLE public.billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_checkout_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS billing_checkout_sessions_tenant_isolation ON public.billing_checkout_sessions;
CREATE POLICY billing_checkout_sessions_tenant_isolation
  ON public.billing_checkout_sessions
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.billing_checkout_sessions TO stockroom_connector;
REVOKE TRUNCATE ON public.billing_checkout_sessions FROM PUBLIC, stockroom_connector;

-- Processed Stripe webhook events: guarantees idempotency (each event_id applied at most once).
CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  org_id            TEXT NOT NULL,
  event_id          TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  event_created_at  BIGINT NOT NULL,
  processed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_webhook_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stripe_webhook_events_tenant_isolation ON public.stripe_webhook_events;
CREATE POLICY stripe_webhook_events_tenant_isolation
  ON public.stripe_webhook_events
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, DELETE ON public.stripe_webhook_events TO stockroom_connector;
REVOKE UPDATE, TRUNCATE ON public.stripe_webhook_events FROM PUBLIC, stockroom_connector;

-- Narrow SECURITY DEFINER lookup for unauthenticated Stripe webhooks:
-- returns ONLY the (org_id, target_plan_id) recorded for one checkout session ID,
-- then the caller enters `forTenant(env, orgId, ...)` under Forced RLS.
CREATE OR REPLACE FUNCTION public.lookup_org_for_checkout_session(p_session_id TEXT)
RETURNS TABLE(org_id TEXT, target_plan_id TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT bcs.org_id, bcs.target_plan_id
    FROM public.billing_checkout_sessions bcs
   WHERE bcs.session_id = p_session_id
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.lookup_org_for_subscription(p_subscription_id TEXT)
RETURNS TEXT
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT cp.org_id
    FROM public.company_plans cp
   WHERE cp.stripe_subscription_id = p_subscription_id
   LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.lookup_org_for_checkout_session(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_org_for_checkout_session(TEXT) TO stockroom_connector;

REVOKE ALL ON FUNCTION public.lookup_org_for_subscription(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_org_for_subscription(TEXT) TO stockroom_connector;
