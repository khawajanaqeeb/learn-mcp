-- Step 14: Extend public.sales_reports with MCP Tasks lifecycle fields
-- (real per-step progress, input_required confirmation for >12-month reports,
-- and cancellation metadata). Forced RLS remains enforced on all rows.

ALTER TABLE public.sales_reports
  DROP CONSTRAINT IF EXISTS sales_reports_status_check;

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check
  CHECK (
    status IN (
      'queued',
      'running',
      'input_required',
      'awaiting_approval',
      'published',
      'refused',
      'cancelled',
      'failed'
    )
  );

ALTER TABLE public.sales_reports
  ADD COLUMN IF NOT EXISTS progress_pct INTEGER NOT NULL DEFAULT 0 CHECK (progress_pct >= 0 AND progress_pct <= 100),
  ADD COLUMN IF NOT EXISTS months_span INTEGER NOT NULL DEFAULT 12 CHECK (months_span >= 1 AND months_span <= 60),
  ADD COLUMN IF NOT EXISTS input_prompt TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_reason TEXT;
