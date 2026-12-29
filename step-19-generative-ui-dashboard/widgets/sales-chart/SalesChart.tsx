import { useState } from "react";
import { useWidgetApp } from "../shared/useWidgetApp";

type GroupBy = "month" | "product" | "customer";

interface SalesSummaryPayload {
  organizationId: string;
  groupBy: GroupBy;
  title: string;
  grandTotalPaidRevenue: number;
  rowCount: number;
  rows: Array<Record<string, unknown>>;
}

interface BarDatum {
  label: string;
  sublabel: string;
  value: number;
}

const GROUP_OPTIONS: Array<{ id: GroupBy; label: string }> = [
  { id: "month", label: "By Month" },
  { id: "product", label: "By Product" },
  { id: "customer", label: "By Customer" },
];

function formatMoney(amount: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(amount);
}

function toNumber(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function extractBars(payload: SalesSummaryPayload): BarDatum[] {
  return payload.rows.map((row, idx) => {
    if (payload.groupBy === "month") {
      const month = String(row.month ?? row.period ?? `Month ${idx + 1}`);
      const orders = toNumber(row.paid_orders ?? row.order_count);
      const revenue = toNumber(row.revenue ?? row.paid_revenue ?? row.total_revenue);
      return {
        label: month,
        sublabel: orders > 0 ? `${orders} paid order${orders === 1 ? "" : "s"}` : "",
        value: revenue,
      };
    }
    if (payload.groupBy === "product") {
      const name = String(row.name ?? row.product_name ?? row.sku ?? `Product ${idx + 1}`);
      const sku = row.sku ? String(row.sku) : "";
      const units = toNumber(row.units_sold);
      const revenue = toNumber(row.revenue ?? row.paid_revenue ?? row.total_revenue);
      const parts = [sku, units > 0 ? `${units} units` : ""].filter(Boolean);
      return {
        label: name,
        sublabel: parts.join(" · "),
        value: revenue,
      };
    }
    const name = String(row.name ?? row.customer_name ?? `Customer ${idx + 1}`);
    const city = row.city ? String(row.city) : "";
    const orders = toNumber(row.paid_orders ?? row.order_count);
    const revenue = toNumber(row.total_spent ?? row.revenue ?? row.paid_revenue);
    const parts = [city, orders > 0 ? `${orders} order${orders === 1 ? "" : "s"}` : ""].filter(Boolean);
    return {
      label: name,
      sublabel: parts.join(" · "),
      value: revenue,
    };
  });
}

export function SalesChart() {
  const {
    isConnected,
    connectionError,
    payload,
    setPayload,
    toolError,
    setToolError,
    safeArea,
    callTool,
  } = useWidgetApp<SalesSummaryPayload>("StockroomSalesChart");

  const [loading, setLoading] = useState(false);

  const activeGroup: GroupBy = payload?.groupBy ?? "month";

  const handleGroupChange = async (nextGroup: GroupBy) => {
    if (loading) return;
    setLoading(true);
    setToolError(null);
    const { data, error } = await callTool<SalesSummaryPayload>("get_sales_summary", {
      groupBy: nextGroup,
      limit: 12,
    });
    setLoading(false);
    if (error) {
      setToolError(error);
      return;
    }
    if (data) {
      setPayload(data);
    }
  };

  const bars = payload ? extractBars(payload) : [];
  const maxVal = bars.reduce((m, b) => Math.max(m, b.value), 0);
  const grandTotal = payload?.grandTotalPaidRevenue ?? 0;

  return (
    <main
      className="sr-shell"
      style={{
        paddingTop: 16 + safeArea.top,
        paddingBottom: 16 + safeArea.bottom,
        paddingLeft: 16 + safeArea.left,
        paddingRight: 16 + safeArea.right,
      }}
    >
      <header className="sr-header">
        <div>
          <h1 className="sr-title">{payload?.title ?? "Stockroom Sales Summary"}</h1>
          <p className="sr-subtitle">
            {payload
              ? `Grand Total Paid Revenue: ${formatMoney(grandTotal)} · ${bars.length} group${bars.length === 1 ? "" : "s"}`
              : isConnected
                ? "Waiting for sales summary…"
                : "Connecting to host…"}
          </p>
        </div>

        <div role="group" aria-label="Group sales chart by" style={{ display: "flex", gap: 6 }}>
          {GROUP_OPTIONS.map((opt) => {
            const selected = activeGroup === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={selected}
                className={`sr-btn ${selected ? "sr-btn-primary" : ""}`}
                disabled={loading || !isConnected}
                onClick={() => void handleGroupChange(opt.id)}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </header>

      {connectionError && (
        <div className="sr-error" role="alert">
          Connection error: {connectionError}
        </div>
      )}

      {toolError && (
        <div className="sr-error" role="alert" style={{ marginBottom: 12 }}>
          {toolError}
        </div>
      )}

      {payload && bars.length === 0 && !loading && (
        <div className="sr-empty">
          No paid sales data found for your company yet.
        </div>
      )}

      {bars.length > 0 && (
        <section className="sr-card" aria-label="Paid revenue bar chart">
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {bars.map((bar) => {
              const widthPct = maxVal > 0 ? Math.max(2, (bar.value / maxVal) * 100) : 0;
              const sharePct = grandTotal > 0 ? ((bar.value / grandTotal) * 100).toFixed(1) : "0.0";
              return (
                <div key={`${bar.label}-${bar.sublabel}`}>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "baseline",
                      gap: 8,
                      marginBottom: 4,
                    }}
                  >
                    <div>
                      <span style={{ fontWeight: 600 }}>{bar.label}</span>
                      {bar.sublabel && (
                        <span style={{ marginLeft: 6, fontSize: 12, color: "var(--sr-text-muted)" }}>
                          {bar.sublabel}
                        </span>
                      )}
                    </div>
                    <div style={{ whiteSpace: "nowrap", fontWeight: 600, fontSize: 13 }}>
                      {formatMoney(bar.value)}{" "}
                      <span style={{ fontWeight: 400, fontSize: 12, color: "var(--sr-text-muted)" }}>
                        ({sharePct}%)
                      </span>
                    </div>
                  </div>
                  <div
                    role="progressbar"
                    aria-label={`${bar.label}: ${formatMoney(bar.value)} (${sharePct}% of total)`}
                    aria-valuenow={Math.round(bar.value)}
                    aria-valuemin={0}
                    aria-valuemax={Math.max(1, Math.round(maxVal))}
                    style={{
                      width: "100%",
                      height: 12,
                      borderRadius: 999,
                      background: "var(--sr-surface-hover)",
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        width: `${widthPct}%`,
                        height: "100%",
                        borderRadius: 999,
                        background: "var(--sr-accent)",
                        transition: "width 0.25s ease",
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </main>
  );
}
