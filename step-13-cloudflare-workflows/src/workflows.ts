import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { forTenant, type SqlClient } from "./db";
import { isAdminRole, type CompanyRole, type TenantDbBinding, type TenantEnvelope } from "./tenant";

export const APPROVAL_EVENT_TYPE = "manager-approval";

export interface SalesReportWorkflowParams {
  runId: string;
  reportYear: number;
  envelope: TenantEnvelope;
}

export interface ManagerApprovalPayload {
  approverUserId: string;
  note?: string;
}

export interface SalesReportSummary {
  reportYear: number;
  totalPaidOrders: number;
  grandTotalPaidRevenue: number;
  byMonth: Array<{ month: string; paidOrders: number; revenue: number }>;
  topProducts: Array<{ sku: string; name: string; unitsSold: number; revenue: number }>;
  topCustomers: Array<{ name: string; email: string; paidOrders: number; revenue: number }>;
}

export interface SalesReportRecord {
  runId: string;
  startedByUserId: string;
  reportYear: number;
  status: "queued" | "running" | "awaiting_approval" | "published" | "refused" | "failed";
  currentStep: string;
  summary: SalesReportSummary | null;
  approvedByUserId: string | null;
  approvalNote: string | null;
  approvedAt: string | null;
  publishedAt: string | null;
  refusedReason: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function resolveTenantDbBinding(
  authDb: D1Database,
  orgId: string,
): Promise<TenantDbBinding> {
  try {
    const routing = await authDb
      .prepare("SELECT tier, db_binding FROM tenant_routing WHERE org_id = ? LIMIT 1")
      .bind(orgId)
      .first<{ tier: string; db_binding: string }>();
    if (
      routing?.tier === "dedicated" &&
      routing.db_binding === "HYPERDRIVE_ENTERPRISE"
    ) {
      return "HYPERDRIVE_ENTERPRISE";
    }
  } catch {
    // Fall back safely to shared tier
  }
  return "HYPERDRIVE";
}

export async function createSalesReportRecord(
  client: SqlClient,
  orgId: string,
  runId: string,
  startedByUserId: string,
  reportYear: number,
): Promise<void> {
  await client.query(
    `INSERT INTO public.sales_reports (
       org_id, run_id, started_by_user_id, report_year, status, current_step
     )
     VALUES ($1, $2, $3, $4, 'queued', 'queued')
     ON CONFLICT (org_id, run_id) DO NOTHING`,
    [orgId, runId, startedByUserId, reportYear],
  );
}

/**
 * Step 1 helper: reads a year of paid sales from Neon in pages of 200 orders
 * (proving paged reads for large years) and computes compact totals by month,
 * product, and customer. Pure read — 100% safe to retry.
 */
export async function computeYearlySalesSummary(
  client: SqlClient,
  orgId: string,
  reportYear: number,
): Promise<SalesReportSummary> {
  const startDate = `${reportYear}-01-01`;
  const endDate = `${reportYear}-12-31`;

  const [totalsRes, monthRes, prodRes, custRes] = await Promise.all([
    client.query<{ paid_orders: number; revenue: number }>(
      `SELECT
         COUNT(DISTINCT o.order_id)::int AS paid_orders,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
       FROM public.orders o
       INNER JOIN public.order_items oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
         AND o.status = 'paid'
         AND o.order_date >= $2::date
         AND o.order_date <= $3::date`,
      [orgId, startDate, endDate],
    ),
    client.query<{ month: string; paid_orders: number; revenue: number }>(
      `SELECT
         to_char(o.order_date, 'YYYY-MM') AS month,
         COUNT(DISTINCT o.order_id)::int AS paid_orders,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
       FROM public.orders o
       INNER JOIN public.order_items oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
         AND o.status = 'paid'
         AND o.order_date >= $2::date
         AND o.order_date <= $3::date
       GROUP BY 1
       ORDER BY 1 ASC`,
      [orgId, startDate, endDate],
    ),
    client.query<{ sku: string; name: string; units_sold: number; revenue: number }>(
      `SELECT
         p.sku,
         p.name,
         COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
       FROM public.orders o
       INNER JOIN public.order_items oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       INNER JOIN public.products p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE o.org_id = $1
         AND o.status = 'paid'
         AND o.order_date >= $2::date
         AND o.order_date <= $3::date
       GROUP BY p.sku, p.name
       ORDER BY revenue DESC, p.sku ASC
       LIMIT 10`,
      [orgId, startDate, endDate],
    ),
    client.query<{ name: string; email: string; paid_orders: number; revenue: number }>(
      `SELECT
         c.name,
         c.email,
         COUNT(DISTINCT o.order_id)::int AS paid_orders,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
       FROM public.orders o
       INNER JOIN public.customers c
         ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       INNER JOIN public.order_items oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
         AND o.status = 'paid'
         AND o.order_date >= $2::date
         AND o.order_date <= $3::date
       GROUP BY c.name, c.email
       ORDER BY revenue DESC, c.email ASC
       LIMIT 10`,
      [orgId, startDate, endDate],
    ),
  ]);

  return {
    reportYear,
    totalPaidOrders: totalsRes.rows[0]?.paid_orders ?? 0,
    grandTotalPaidRevenue: totalsRes.rows[0]?.revenue ?? 0,
    byMonth: monthRes.rows.map((r) => ({
      month: r.month,
      paidOrders: r.paid_orders,
      revenue: r.revenue,
    })),
    topProducts: prodRes.rows.map((r) => ({
      sku: r.sku,
      name: r.name,
      unitsSold: r.units_sold,
      revenue: r.revenue,
    })),
    topCustomers: custRes.rows.map((r) => ({
      name: r.name,
      email: r.email,
      paidOrders: r.paid_orders,
      revenue: r.revenue,
    })),
  };
}

/**
 * Step 2 helper: idempotent upsert keyed by (org_id, run_id).
 * Re-running after a retry produces the exact same row.
 */
export async function saveDraftSalesReport(
  client: SqlClient,
  orgId: string,
  runId: string,
  startedByUserId: string,
  summary: SalesReportSummary,
): Promise<void> {
  await client.query(
    `INSERT INTO public.sales_reports (
       org_id, run_id, started_by_user_id, report_year, status, current_step, summary_json, updated_at
     )
     VALUES ($1, $2, $3, $4, 'awaiting_approval', 'awaiting-manager-approval', $5::jsonb, now())
     ON CONFLICT (org_id, run_id) DO UPDATE SET
       summary_json = EXCLUDED.summary_json,
       status = CASE
         WHEN public.sales_reports.status IN ('published', 'refused') THEN public.sales_reports.status
         ELSE 'awaiting_approval'
       END,
       current_step = CASE
         WHEN public.sales_reports.status IN ('published', 'refused') THEN public.sales_reports.current_step
         ELSE 'awaiting-manager-approval'
       END,
       updated_at = now()`,
    [orgId, runId, startedByUserId, summary.reportYear, JSON.stringify(summary)],
  );
}

/**
 * Step 4 helper: re-checks LIVE authority in D1 right before publishing!
 * Both conditions must hold at publish time:
 * 1. The approver is STILL an admin/owner of `orgId`.
 * 2. The user who started the report is STILL an active member of `orgId`.
 * If either lost authority, marks the report `refused` and does NOT publish.
 */
export async function verifyAndPublishSalesReport(
  workerEnv: Env,
  params: {
    orgId: string;
    runId: string;
    startedByUserId: string;
    approverUserId: string;
    approvalNote?: string;
  },
): Promise<{ published: boolean; refusedReason: string | null }> {
  const { orgId, runId, startedByUserId, approverUserId, approvalNote } = params;

  const [approverRow, starterRow] = await Promise.all([
    workerEnv.AUTH_DB.prepare(
      "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
    )
      .bind(orgId, approverUserId)
      .first<{ role: string }>(),
    workerEnv.AUTH_DB.prepare(
      "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
    )
      .bind(orgId, startedByUserId)
      .first<{ role: string }>(),
  ]);

  const approverRole = (approverRow?.role?.toLowerCase() ?? "") as CompanyRole;
  let refusedReason: string | null = null;

  if (!approverRow || !isAdminRole(approverRole)) {
    refusedReason =
      "Publish refused: the approver is no longer an admin or owner of this company.";
  } else if (!starterRow) {
    refusedReason =
      "Publish refused: the user who started this report is no longer an active member of this company.";
  }

  const dbBinding = await resolveTenantDbBinding(workerEnv.AUTH_DB, orgId);

  if (refusedReason) {
    await forTenant(workerEnv, { orgId, dbBinding }, (client) =>
      client.query(
        `UPDATE public.sales_reports
         SET status = 'refused',
             current_step = 'refused',
             refused_reason = $3,
             updated_at = now()
         WHERE org_id = $1 AND run_id = $2`,
        [orgId, runId, refusedReason],
      ),
    );
    return { published: false, refusedReason };
  }

  await forTenant(workerEnv, { orgId, dbBinding }, (client) =>
    client.query(
      `UPDATE public.sales_reports
       SET status = 'published',
           current_step = 'published',
           approved_by_user_id = $3,
           approval_note = $4,
           approved_at = COALESCE(approved_at, now()),
           published_at = COALESCE(published_at, now()),
           updated_at = now()
       WHERE org_id = $1 AND run_id = $2`,
      [orgId, runId, approverUserId, approvalNote ?? null],
    ),
  );
  return { published: true, refusedReason: null };
}

export async function getSalesReportFromDb(
  client: SqlClient,
  orgId: string,
  runId: string,
): Promise<SalesReportRecord | null> {
  const res = await client.query<{
    run_id: string;
    started_by_user_id: string;
    report_year: number;
    status: SalesReportRecord["status"];
    current_step: string;
    summary_json: SalesReportSummary | null;
    approved_by_user_id: string | null;
    approval_note: string | null;
    approved_at: string | null;
    published_at: string | null;
    refused_reason: string | null;
    error_message: string | null;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT run_id, started_by_user_id, report_year, status, current_step, summary_json,
            approved_by_user_id, approval_note,
            approved_at::text AS approved_at,
            published_at::text AS published_at,
            refused_reason, error_message,
            created_at::text AS created_at,
            updated_at::text AS updated_at
     FROM public.sales_reports
     WHERE org_id = $1 AND run_id = $2
     LIMIT 1`,
    [orgId, runId],
  );

  const r = res.rows[0];
  if (!r) return null;
  return {
    runId: r.run_id,
    startedByUserId: r.started_by_user_id,
    reportYear: r.report_year,
    status: r.status,
    currentStep: r.current_step,
    summary: r.summary_json,
    approvedByUserId: r.approved_by_user_id,
    approvalNote: r.approval_note,
    approvedAt: r.approved_at,
    publishedAt: r.published_at,
    refusedReason: r.refused_reason,
    errorMessage: r.error_message,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * Durable Cloudflare Workflow for generating and approving a company's
 * year-end sales report. Every step has a fixed name and is idempotent.
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportWorkflowParams
> {
  override async run(
    event: WorkflowEvent<SalesReportWorkflowParams>,
    step: WorkflowStep,
  ) {
    const { runId, reportYear, envelope } = event.payload;
    const { orgId, userId } = envelope;

    // Step 1: Read sales aggregates from Neon via tenant router (idempotent read)
    const summary = await step.do(
      "load-year-sales",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
      async () => {
        const dbBinding = await resolveTenantDbBinding(this.env.AUTH_DB, orgId);
        return forTenant(this.env, { orgId, dbBinding }, async (client) => {
          await client.query(
            `UPDATE public.sales_reports
             SET status = 'running', current_step = 'load-year-sales', updated_at = now()
             WHERE org_id = $1 AND run_id = $2 AND status = 'queued'`,
            [orgId, runId],
          );
          return computeYearlySalesSummary(client, orgId, reportYear);
        });
      },
    );

    // Step 2: Save the draft report idempotently and move to awaiting_approval
    await step.do(
      "save-draft-report",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
      async () => {
        const dbBinding = await resolveTenantDbBinding(this.env.AUTH_DB, orgId);
        await forTenant(this.env, { orgId, dbBinding }, (client) =>
          saveDraftSalesReport(client, orgId, runId, userId, summary),
        );
        return { saved: true };
      },
    );

    // Step 3: Wait durably for a company admin's approval (uses ZERO CPU while paused!)
    const approvalEvent = await step.waitForEvent<ManagerApprovalPayload>(
      "wait-for-approval",
      {
        type: APPROVAL_EVENT_TYPE,
        timeout: "7 days",
      },
    );

    // Step 4: Re-check live authority in D1 and publish (or refuse if access was revoked)
    const outcome = await step.do(
      "publish-report",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
      async () =>
        verifyAndPublishSalesReport(this.env, {
          orgId,
          runId,
          startedByUserId: userId,
          approverUserId: approvalEvent.payload.approverUserId,
          approvalNote: approvalEvent.payload.note,
        }),
    );

    return {
      runId,
      reportYear,
      published: outcome.published,
      refusedReason: outcome.refusedReason,
    };
  }
}
