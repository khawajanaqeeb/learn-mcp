import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { forTenant, type SqlClient } from "./db";
import {
  isAdminRole,
  type CompanyRole,
  type TenantDbBinding,
  type TenantEnvelope,
} from "./tenant";

export const APPROVAL_EVENT_TYPE = "manager-approval";
export const LARGE_REPORT_CONFIRM_EVENT_TYPE = "large-report-confirm";

export type ReportRowStatus =
  | "queued"
  | "running"
  | "input_required"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "cancelled"
  | "failed";

export type McpTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface SalesReportWorkflowParams {
  runId: string;
  reportYear: number;
  monthsSpan: number;
  envelope: TenantEnvelope;
}

export interface ManagerApprovalPayload {
  approverUserId: string;
  note?: string;
}

export interface LargeReportConfirmPayload {
  responderUserId: string;
  confirmed: boolean;
}

export interface SalesReportSummary {
  reportYear: number;
  monthsSpan: number;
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
  monthsSpan: number;
  status: ReportRowStatus;
  mcpStatus: McpTaskStatus;
  progressPct: number;
  currentStep: string;
  inputPrompt: string | null;
  summary: SalesReportSummary | null;
  approvedByUserId: string | null;
  approvalNote: string | null;
  approvedAt: string | null;
  publishedAt: string | null;
  cancelledAt: string | null;
  cancelledReason: string | null;
  refusedReason: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export function mapReportStatusToMcpTaskStatus(status: ReportRowStatus): McpTaskStatus {
  switch (status) {
    case "queued":
    case "running":
    case "awaiting_approval":
      return "working";
    case "input_required":
      return "input_required";
    case "published":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "refused":
    case "failed":
      return "failed";
  }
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
  monthsSpan = 12,
): Promise<void> {
  const needsConfirm = monthsSpan > 12;
  const initialStatus: ReportRowStatus = needsConfirm ? "input_required" : "queued";
  const initialStep = needsConfirm ? "awaiting-large-report-confirmation" : "queued";
  const initialPrompt = needsConfirm
    ? `This report spans ${monthsSpan} months (ending ${reportYear}-12-31), which is larger than a standard 12-month report. Confirm to continue or decline to cancel.`
    : null;

  await client.query(
    `INSERT INTO public.sales_reports (
       org_id, run_id, started_by_user_id, report_year, months_span,
       status, progress_pct, current_step, input_prompt
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (org_id, run_id) DO NOTHING`,
    [
      orgId,
      runId,
      startedByUserId,
      reportYear,
      monthsSpan,
      initialStatus,
      needsConfirm ? 20 : 10,
      initialStep,
      initialPrompt,
    ],
  );
}

/**
 * Step 1 helper: reads paid sales across `monthsSpan` months ending at the end
 * of `reportYear` and computes compact totals by month, product, and customer.
 * Pure read — 100% safe to retry.
 */
export async function computeYearlySalesSummary(
  client: SqlClient,
  orgId: string,
  reportYear: number,
  monthsSpan = 12,
): Promise<SalesReportSummary> {
  const endDate = `${reportYear}-12-31`;
  // Start date = first day of the month (monthsSpan - 1) months before December of reportYear
  const startMonthIndex = 11 - (monthsSpan - 1);
  const startDt = new Date(Date.UTC(reportYear, startMonthIndex, 1));
  const startDate = startDt.toISOString().slice(0, 10);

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
    monthsSpan,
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
       org_id, run_id, started_by_user_id, report_year, months_span,
       status, progress_pct, current_step, input_prompt, summary_json, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, 'awaiting_approval', 85, 'awaiting-manager-approval', NULL, $6::jsonb, now())
     ON CONFLICT (org_id, run_id) DO UPDATE SET
       summary_json = EXCLUDED.summary_json,
       input_prompt = NULL,
       status = CASE
         WHEN public.sales_reports.status IN ('published', 'refused', 'cancelled') THEN public.sales_reports.status
         ELSE 'awaiting_approval'
       END,
       progress_pct = CASE
         WHEN public.sales_reports.status IN ('published', 'refused', 'cancelled') THEN public.sales_reports.progress_pct
         ELSE 85
       END,
       current_step = CASE
         WHEN public.sales_reports.status IN ('published', 'refused', 'cancelled') THEN public.sales_reports.current_step
         ELSE 'awaiting-manager-approval'
       END,
       updated_at = now()`,
    [
      orgId,
      runId,
      startedByUserId,
      summary.reportYear,
      summary.monthsSpan,
      JSON.stringify(summary),
    ],
  );
}

/**
 * Marks a task cancelled in Neon AND attempts to terminate its backing
 * Cloudflare Workflow instance so no further steps execute.
 */
export async function cancelTaskRun(
  workerEnv: Env,
  params: {
    orgId: string;
    runId: string;
    reason: string;
  },
): Promise<{ cancelled: boolean; terminatedWorkflow: boolean }> {
  const { orgId, runId, reason } = params;
  const dbBinding = await resolveTenantDbBinding(workerEnv.AUTH_DB, orgId);

  let terminatedWorkflow = false;
  try {
    const instance = await workerEnv.SALES_REPORT_WORKFLOW.get(runId);
    await instance.terminate();
    terminatedWorkflow = true;
  } catch {
    // Instance may not exist in unit tests or may have already exited
  }

  await forTenant(workerEnv, { orgId, dbBinding }, (client) =>
    client.query(
      `UPDATE public.sales_reports
       SET status = 'cancelled',
           current_step = 'cancelled',
           input_prompt = NULL,
           cancelled_at = COALESCE(cancelled_at, now()),
           cancelled_reason = $3,
           updated_at = now()
       WHERE org_id = $1 AND run_id = $2
         AND status NOT IN ('published', 'refused')`,
      [orgId, runId, reason],
    ),
  );

  return { cancelled: true, terminatedWorkflow };
}

/**
 * Validates live D1 membership when a user answers `input_required` via
 * `tasks/update`. If the user was removed while waiting (or declined),
 * cancels the task and terminates the Workflow instead of continuing.
 */
export async function verifyAndHandleLargeReportInput(
  workerEnv: Env,
  params: {
    orgId: string;
    runId: string;
    startedByUserId: string;
    responderUserId: string;
    confirmed: boolean;
  },
): Promise<{ accepted: boolean; cancelledReason: string | null }> {
  const { orgId, runId, startedByUserId, responderUserId, confirmed } = params;

  if (responderUserId !== startedByUserId) {
    return {
      accepted: false,
      cancelledReason: "Only the user who started this task may answer its confirmation prompt.",
    };
  }

  // Re-check live membership in D1! If the user was removed while waiting, cancel the task!
  const membership = await workerEnv.AUTH_DB.prepare(
    "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
  )
    .bind(orgId, startedByUserId)
    .first<{ role: string }>();

  if (!membership) {
    const reason =
      "Task cancelled: the user who started this task is no longer an active member of this company.";
    await cancelTaskRun(workerEnv, { orgId, runId, reason });
    return { accepted: false, cancelledReason: reason };
  }

  if (!confirmed) {
    const reason = "Task cancelled by user at the large-report confirmation prompt.";
    await cancelTaskRun(workerEnv, { orgId, runId, reason });
    return { accepted: false, cancelledReason: reason };
  }

  // Send the confirmation event to resume the waiting Workflow instance
  try {
    const instance = await workerEnv.SALES_REPORT_WORKFLOW.get(runId);
    await instance.sendEvent({
      type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
      payload: {
        responderUserId,
        confirmed: true,
      } satisfies LargeReportConfirmPayload,
    });
  } catch {
    // Allow direct unit testing when no live Workflow instance is attached
  }

  const dbBinding = await resolveTenantDbBinding(workerEnv.AUTH_DB, orgId);
  await forTenant(workerEnv, { orgId, dbBinding }, (client) =>
    client.query(
      `UPDATE public.sales_reports
       SET status = 'running',
           progress_pct = GREATEST(progress_pct, 35),
           current_step = 'load-year-sales',
           input_prompt = NULL,
           updated_at = now()
       WHERE org_id = $1 AND run_id = $2 AND status = 'input_required'`,
      [orgId, runId],
    ),
  );

  return { accepted: true, cancelledReason: null };
}

/**
 * Step 4 helper: re-checks LIVE authority in D1 right before publishing.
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
           progress_pct = 100,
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
    months_span: number;
    status: ReportRowStatus;
    progress_pct: number;
    current_step: string;
    input_prompt: string | null;
    summary_json: SalesReportSummary | null;
    approved_by_user_id: string | null;
    approval_note: string | null;
    approved_at: string | null;
    published_at: string | null;
    cancelled_at: string | null;
    cancelled_reason: string | null;
    refused_reason: string | null;
    error_message: string | null;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT run_id, started_by_user_id, report_year, months_span,
            status, progress_pct, current_step, input_prompt, summary_json,
            approved_by_user_id, approval_note,
            approved_at::text AS approved_at,
            published_at::text AS published_at,
            cancelled_at::text AS cancelled_at,
            cancelled_reason,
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
    monthsSpan: r.months_span,
    status: r.status,
    mcpStatus: mapReportStatusToMcpTaskStatus(r.status),
    progressPct: r.progress_pct,
    currentStep: r.current_step,
    inputPrompt: r.input_prompt,
    summary: r.summary_json,
    approvedByUserId: r.approved_by_user_id,
    approvalNote: r.approval_note,
    approvedAt: r.approved_at,
    publishedAt: r.published_at,
    cancelledAt: r.cancelled_at,
    cancelledReason: r.cancelled_reason,
    refusedReason: r.refused_reason,
    errorMessage: r.error_message,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function listSalesReportsForOrg(
  client: SqlClient,
  orgId: string,
  userId: string,
  isAdmin: boolean,
  limit = 20,
): Promise<SalesReportRecord[]> {
  const res = await client.query<{
    run_id: string;
    started_by_user_id: string;
    report_year: number;
    months_span: number;
    status: ReportRowStatus;
    progress_pct: number;
    current_step: string;
    input_prompt: string | null;
    summary_json: SalesReportSummary | null;
    approved_by_user_id: string | null;
    approval_note: string | null;
    approved_at: string | null;
    published_at: string | null;
    cancelled_at: string | null;
    cancelled_reason: string | null;
    refused_reason: string | null;
    error_message: string | null;
    created_at: string;
    updated_at: string;
  }>(
    isAdmin
      ? `SELECT run_id, started_by_user_id, report_year, months_span,
                status, progress_pct, current_step, input_prompt, summary_json,
                approved_by_user_id, approval_note,
                approved_at::text AS approved_at,
                published_at::text AS published_at,
                cancelled_at::text AS cancelled_at,
                cancelled_reason, refused_reason, error_message,
                created_at::text AS created_at, updated_at::text AS updated_at
         FROM public.sales_reports
         WHERE org_id = $1
         ORDER BY created_at DESC
         LIMIT $2`
      : `SELECT run_id, started_by_user_id, report_year, months_span,
                status, progress_pct, current_step, input_prompt, summary_json,
                approved_by_user_id, approval_note,
                approved_at::text AS approved_at,
                published_at::text AS published_at,
                cancelled_at::text AS cancelled_at,
                cancelled_reason, refused_reason, error_message,
                created_at::text AS created_at, updated_at::text AS updated_at
         FROM public.sales_reports
         WHERE org_id = $1 AND started_by_user_id = $2
         ORDER BY created_at DESC
         LIMIT $3`,
    isAdmin ? [orgId, limit] : [orgId, userId, limit],
  );

  return res.rows.map((r) => ({
    runId: r.run_id,
    startedByUserId: r.started_by_user_id,
    reportYear: r.report_year,
    monthsSpan: r.months_span,
    status: r.status,
    mcpStatus: mapReportStatusToMcpTaskStatus(r.status),
    progressPct: r.progress_pct,
    currentStep: r.current_step,
    inputPrompt: r.input_prompt,
    summary: r.summary_json,
    approvedByUserId: r.approved_by_user_id,
    approvalNote: r.approval_note,
    approvedAt: r.approved_at,
    publishedAt: r.published_at,
    cancelledAt: r.cancelled_at,
    cancelledReason: r.cancelled_reason,
    refusedReason: r.refused_reason,
    errorMessage: r.error_message,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

/**
 * Durable Cloudflare Workflow backing Step 14 MCP Tasks AND Step 13 fallback tools.
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportWorkflowParams
> {
  override async run(
    event: WorkflowEvent<SalesReportWorkflowParams>,
    step: WorkflowStep,
  ) {
    const { runId, reportYear, monthsSpan = 12, envelope } = event.payload;
    const { orgId, userId } = envelope;

    // Optional Step 0: If the report spans > 12 months, pause in input_required
    // until the user confirms via tasks/update, then re-verify live D1 membership.
    if (monthsSpan > 12) {
      const confirmEvent = await step.waitForEvent<LargeReportConfirmPayload>(
        "wait-for-large-report-confirm",
        {
          type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
          timeout: "24 hours",
        },
      );

      const allowed = await step.do("verify-starter-after-confirm", async () => {
        const member = await this.env.AUTH_DB.prepare(
          "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
        )
          .bind(orgId, userId)
          .first<{ role: string }>();

        if (!member || !confirmEvent.payload.confirmed) {
          const reason = !member
            ? "Task cancelled: starter is no longer an active member of this company."
            : "Task cancelled by user.";
          const dbBinding = await resolveTenantDbBinding(this.env.AUTH_DB, orgId);
          await forTenant(this.env, { orgId, dbBinding }, (client) =>
            client.query(
              `UPDATE public.sales_reports
               SET status = 'cancelled', current_step = 'cancelled',
                   cancelled_at = COALESCE(cancelled_at, now()),
                   cancelled_reason = $3, updated_at = now()
               WHERE org_id = $1 AND run_id = $2`,
              [orgId, runId, reason],
            ),
          );
          return false;
        }
        return true;
      });

      if (!allowed) {
        return { runId, reportYear, cancelled: true };
      }
    }

    // Step 1: Read sales aggregates from Neon via tenant router (50% progress)
    const summary = await step.do(
      "load-year-sales",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
      async () => {
        const dbBinding = await resolveTenantDbBinding(this.env.AUTH_DB, orgId);
        return forTenant(this.env, { orgId, dbBinding }, async (client) => {
          await client.query(
            `UPDATE public.sales_reports
             SET status = 'running', progress_pct = 50, current_step = 'load-year-sales', updated_at = now()
             WHERE org_id = $1 AND run_id = $2 AND status IN ('queued', 'running', 'input_required')`,
            [orgId, runId],
          );
          return computeYearlySalesSummary(client, orgId, reportYear, monthsSpan);
        });
      },
    );

    // Step 2: Save the draft report idempotently (85% progress -> awaiting_approval)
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

    // Step 3: Wait durably for a company admin's approval (zero CPU while paused)
    const approvalEvent = await step.waitForEvent<ManagerApprovalPayload>(
      "wait-for-approval",
      {
        type: APPROVAL_EVENT_TYPE,
        timeout: "7 days",
      },
    );

    // Step 4: Re-check live authority in D1 and publish (100% progress)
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
