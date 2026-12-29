import type { SqlClient } from "./db";
import { getCompanySettingsFromDb } from "./sales-queries";

export const DASHBOARD_PERIODS = ["month", "quarter", "year", "all"] as const;
export type DashboardPeriod = (typeof DASHBOARD_PERIODS)[number];

/**
 * Approved composable widget library for Stockroom Generative UI.
 * Any layout request outside this exact enum is rejected by Zod (never open HTML).
 */
export const APPROVED_WIDGET_TYPES = [
  "kpi-dashboard",
  "sales-chart",
  "orders-table",
  "order-form",
  "task-status",
] as const;
export type ApprovedWidgetType = (typeof APPROVED_WIDGET_TYPES)[number];

export const WIDGET_LIBRARY_CATALOG: Record<
  ApprovedWidgetType,
  { resourceUri: string; toolName: string; bestFor: string }
> = {
  "kpi-dashboard": {
    resourceUri: "ui://stockroom/kpi-dashboard.html",
    toolName: "get_sales_dashboard",
    bestFor:
      "Executive KPI cards (paid revenue, order counts, AOV, top product/customer, live draft & import badges) with interactive period switcher.",
  },
  "sales-chart": {
    resourceUri: "ui://stockroom/sales-chart.html",
    toolName: "get_sales_summary",
    bestFor:
      "Horizontal bar chart comparing paid revenue grouped by month, product, or customer.",
  },
  "orders-table": {
    resourceUri: "ui://stockroom/orders-table.html",
    toolName: "list_orders",
    bestFor:
      "Searchable, filterable, paginated table of individual sales orders (by status, date, customer, or SKU).",
  },
  "order-form": {
    resourceUri: "ui://stockroom/order-form.html",
    toolName: "open_order_form",
    bestFor:
      "Fixed interactive order-entry form preloaded with the company's customers and products.",
  },
  "task-status": {
    resourceUri: "ui://stockroom/task-status.html",
    toolName: "generate_sales_report",
    bestFor:
      "Live progress card for long-running annual sales report tasks and manager approvals.",
  },
};

export interface SalesDashboardData {
  period: DashboardPeriod;
  periodLabel: string;
  currency: string;
  kpis: {
    paidRevenue: number;
    paidOrders: number;
    pendingOrders: number;
    pendingValue: number;
    averageOrderValue: number;
  };
  topProduct: { sku: string; name: string; revenue: number } | null;
  topCustomer: { name: string; revenue: number; orders: number } | null;
  operations: {
    activeDraftItemCount: number;
    latestImportStatus: string | null;
    latestReportStatus: string | null;
  };
  adminInsights?: {
    highValueThreshold: number;
    ordersAboveThreshold: number;
  };
}

function resolvePeriodFilter(period: DashboardPeriod): {
  label: string;
  startDate: string | null;
} {
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");

  if (period === "month") {
    return { label: `${yyyy}-${mm} (This Month)`, startDate: `${yyyy}-${mm}-01` };
  }
  if (period === "quarter") {
    const d = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    return {
      label: "Last 90 Days (Quarter)",
      startDate: d.toISOString().slice(0, 10),
    };
  }
  if (period === "year") {
    return { label: `${yyyy} (This Year)`, startDate: `${yyyy}-01-01` };
  }
  return { label: "All Time", startDate: null };
}

/**
 * Computes pre-aggregated KPI dashboard metrics entirely in Neon Postgres
 * (under Forced RLS) so the widget receives compact totals rather than raw rows.
 *
 * Role-based governance: `adminInsights` is computed and included ONLY when
 * `includeAdminInsights` is true (verified live against D1 `member.role`).
 */
export async function getSalesDashboardData(
  client: SqlClient,
  orgId: string,
  period: DashboardPeriod,
  includeAdminInsights: boolean,
  activeDraftItemCount: number,
): Promise<SalesDashboardData> {
  const { label: periodLabel, startDate } = resolvePeriodFilter(period);
  const settings = await getCompanySettingsFromDb(client, orgId);

  const dateCondition = startDate ? "AND o.order_date >= $2::date" : "";
  const params: unknown[] = startDate ? [orgId, startDate] : [orgId];

  const [kpiRes, topProdRes, topCustRes, importRes, reportRes] =
    await Promise.all([
      client.query<{
        paid_revenue: string;
        paid_orders: number;
        pending_orders: number;
        pending_value: string;
      }>(
        `SELECT
           COALESCE(ROUND(SUM(CASE WHEN o.status = 'paid' THEN oi.quantity * oi.unit_price ELSE 0 END), 2), 0)::text AS paid_revenue,
           COUNT(DISTINCT CASE WHEN o.status = 'paid' THEN o.order_id END)::int AS paid_orders,
           COUNT(DISTINCT CASE WHEN o.status = 'pending' THEN o.order_id END)::int AS pending_orders,
           COALESCE(ROUND(SUM(CASE WHEN o.status = 'pending' THEN oi.quantity * oi.unit_price ELSE 0 END), 2), 0)::text AS pending_value
         FROM public.orders o
         LEFT JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 ${dateCondition}`,
        params,
      ),
      client.query<{ sku: string; name: string; revenue: string }>(
        `SELECT
           p.sku,
           p.name,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
         FROM public.orders o
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         INNER JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE o.org_id = $1 AND o.status = 'paid' ${dateCondition}
         GROUP BY p.sku, p.name
         ORDER BY SUM(oi.quantity * oi.unit_price) DESC
         LIMIT 1`,
        params,
      ),
      client.query<{ name: string; revenue: string; orders: number }>(
        `SELECT
           c.name,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue,
           COUNT(DISTINCT o.order_id)::int AS orders
         FROM public.orders o
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         INNER JOIN public.customers c
           ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         WHERE o.org_id = $1 AND o.status = 'paid' ${dateCondition}
         GROUP BY c.name
         ORDER BY SUM(oi.quantity * oi.unit_price) DESC
         LIMIT 1`,
        params,
      ),
      client.query<{ status: string }>(
        `SELECT status
           FROM public.imports
          WHERE org_id = $1
          ORDER BY created_at DESC
          LIMIT 1`,
        [orgId],
      ),
      client.query<{ status: string }>(
        `SELECT status
           FROM public.sales_reports
          WHERE org_id = $1
          ORDER BY created_at DESC
          LIMIT 1`,
        [orgId],
      ),
    ]);

  const k = kpiRes.rows[0];
  const paidRevenue = Number(k?.paid_revenue ?? 0);
  const paidOrders = Number(k?.paid_orders ?? 0);
  const pendingOrders = Number(k?.pending_orders ?? 0);
  const pendingValue = Number(k?.pending_value ?? 0);
  const averageOrderValue =
    paidOrders > 0 ? Math.round((paidRevenue / paidOrders) * 100) / 100 : 0;

  let adminInsights: SalesDashboardData["adminInsights"] | undefined;
  if (includeAdminInsights) {
    const highValRes = await client.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM (
           SELECT o.order_id, COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS order_total
             FROM public.orders o
             LEFT JOIN public.order_items oi
               ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE o.org_id = $1 ${dateCondition}
            GROUP BY o.order_id
         ) sub
        WHERE sub.order_total >= $${params.length + 1}`,
      [...params, settings.highValueThreshold],
    );
    adminInsights = {
      highValueThreshold: settings.highValueThreshold,
      ordersAboveThreshold: Number(highValRes.rows[0]?.count ?? 0),
    };
  }

  return {
    period,
    periodLabel,
    currency: settings.currency,
    kpis: {
      paidRevenue,
      paidOrders,
      pendingOrders,
      pendingValue,
      averageOrderValue,
    },
    topProduct: topProdRes.rows[0]
      ? {
          sku: topProdRes.rows[0].sku,
          name: topProdRes.rows[0].name,
          revenue: Number(topProdRes.rows[0].revenue),
        }
      : null,
    topCustomer: topCustRes.rows[0]
      ? {
          name: topCustRes.rows[0].name,
          revenue: Number(topCustRes.rows[0].revenue),
          orders: Number(topCustRes.rows[0].orders),
        }
      : null,
    operations: {
      activeDraftItemCount,
      latestImportStatus: importRes.rows[0]?.status ?? null,
      latestReportStatus: reportRes.rows[0]?.status ?? null,
    },
    ...(adminInsights ? { adminInsights } : {}),
  };
}
