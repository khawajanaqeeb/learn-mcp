import { useState } from "react";
import { useWidgetApp } from "../shared/useWidgetApp";

type DashboardPeriod = "all" | "year" | "quarter" | "month";

interface KpiDashboardPayload {
  organizationId: string;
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

const PERIOD_OPTIONS: Array<{ id: DashboardPeriod; label: string }> = [
  { id: "month", label: "This Month" },
  { id: "quarter", label: "Last 90 Days" },
  { id: "year", label: "This Year" },
  { id: "all", label: "All Time" },
];

function formatMoney(amount: number, currency = "USD"): string {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `$${amount.toFixed(2)}`;
  }
}

export function KpiDashboard() {
  const {
    isConnected,
    connectionError,
    payload,
    setPayload,
    toolError,
    setToolError,
    safeArea,
    callTool,
    updateModelContext,
  } = useWidgetApp<KpiDashboardPayload>("StockroomKpiDashboard");

  const [loading, setLoading] = useState(false);

  async function handlePeriodChange(period: DashboardPeriod) {
    setLoading(true);
    setToolError(null);
    const { data, error } = await callTool<KpiDashboardPayload>(
      "get_sales_dashboard",
      { period },
    );
    setLoading(false);
    if (error) {
      setToolError(error);
      return;
    }
    if (data) {
      setPayload(data);
      await updateModelContext(
        `The user switched the Stockroom KPI Dashboard filter to "${data.periodLabel}" (paidRevenue=${data.kpis.paidRevenue.toFixed(2)} ${data.currency}, paidOrders=${data.kpis.paidOrders}, pendingOrders=${data.kpis.pendingOrders}).`,
      );
    }
  }

  const paddingStyle = {
    paddingTop: Math.max(14, safeArea.top),
    paddingRight: Math.max(14, safeArea.right),
    paddingBottom: Math.max(14, safeArea.bottom),
    paddingLeft: Math.max(14, safeArea.left),
  };

  if (connectionError) {
    return (
      <div className="widget-shell" style={paddingStyle}>
        <div className="banner banner-error">Connection error: {connectionError}</div>
      </div>
    );
  }

  if (!payload) {
    return (
      <div className="widget-shell" style={paddingStyle}>
        <div className="muted">
          {isConnected ? "Loading Stockroom KPI dashboard…" : "Connecting to host…"}
        </div>
      </div>
    );
  }

  const currency = payload.currency || "USD";

  return (
    <div className="widget-shell" style={paddingStyle}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          marginBottom: 12,
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 16 }}>Stockroom Sales Overview</h2>
          <div className="muted" style={{ fontSize: 12 }}>
            Period: {payload.periodLabel} · Live Neon + Durable Object data
          </div>
        </div>

        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {PERIOD_OPTIONS.map((opt) => {
            const active = payload.period === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                disabled={loading}
                onClick={() => handlePeriodChange(opt.id)}
                className={active ? "btn btn-primary" : "btn"}
                style={{ fontSize: 12, padding: "5px 10px" }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {toolError && (
        <div className="banner banner-error" style={{ marginBottom: 10 }}>
          {toolError}
        </div>
      )}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
          gap: 10,
          marginBottom: 12,
        }}
      >
        <div className="card" style={{ padding: 12 }}>
          <div className="muted" style={{ fontSize: 11 }}>Paid Revenue</div>
          <div style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>
            {formatMoney(payload.kpis.paidRevenue, currency)}
          </div>
        </div>
        <div className="card" style={{ padding: 12 }}>
          <div className="muted" style={{ fontSize: 11 }}>Paid Orders</div>
          <div style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>
            {payload.kpis.paidOrders}
          </div>
        </div>
        <div className="card" style={{ padding: 12 }}>
          <div className="muted" style={{ fontSize: 11 }}>Pending Orders</div>
          <div style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>
            {payload.kpis.pendingOrders}
          </div>
          <div className="muted" style={{ fontSize: 11 }}>
            {formatMoney(payload.kpis.pendingValue, currency)} open
          </div>
        </div>
        <div className="card" style={{ padding: 12 }}>
          <div className="muted" style={{ fontSize: 11 }}>Avg. Order Value</div>
          <div style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>
            {formatMoney(payload.kpis.averageOrderValue, currency)}
          </div>
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
          gap: 10,
          marginBottom: 12,
        }}
      >
        <div className="card" style={{ padding: 12 }}>
          <div className="muted" style={{ fontSize: 11 }}>Top Product</div>
          {payload.topProduct ? (
            <>
              <div style={{ fontWeight: 600, marginTop: 4 }}>
                {payload.topProduct.name}
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                {payload.topProduct.sku} · {formatMoney(payload.topProduct.revenue, currency)}
              </div>
            </>
          ) : (
            <div className="muted" style={{ marginTop: 4 }}>No paid product sales yet</div>
          )}
        </div>

        <div className="card" style={{ padding: 12 }}>
          <div className="muted" style={{ fontSize: 11 }}>Top Customer</div>
          {payload.topCustomer ? (
            <>
              <div style={{ fontWeight: 600, marginTop: 4 }}>
                {payload.topCustomer.name}
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                {payload.topCustomer.orders} order(s) · {formatMoney(payload.topCustomer.revenue, currency)}
              </div>
            </>
          ) : (
            <div className="muted" style={{ marginTop: 4 }}>No paid customer orders yet</div>
          )}
        </div>
      </div>

      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          fontSize: 12,
          alignItems: "center",
        }}
      >
        <span className="badge">
          Draft Order (DO): {payload.operations.activeDraftItemCount} item(s)
        </span>
        <span className="badge">
          Latest Import: {payload.operations.latestImportStatus ?? "none"}
        </span>
        <span className="badge">
          Latest Report Task: {payload.operations.latestReportStatus ?? "none"}
        </span>
        {payload.adminInsights && (
          <span className="badge">
            Admin · High-Value Orders (&ge; {formatMoney(payload.adminInsights.highValueThreshold, currency)}):{" "}
            {payload.adminInsights.ordersAboveThreshold}
          </span>
        )}
      </div>
    </div>
  );
}
