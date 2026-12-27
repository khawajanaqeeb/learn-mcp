import { useState } from "react";
import { useWidgetApp } from "../shared/useWidgetApp";

interface ReportSummary {
  reportYear: number;
  monthsSpan: number;
  totalPaidOrders: number;
  grandTotalPaidRevenue: number;
  byMonth: Array<{ month: string; paidOrders: number; revenue: number }>;
  topProducts: Array<{ sku: string; name: string; unitsSold: number; revenue: number }>;
}

interface TaskStatusPayload {
  organizationId: string;
  runId: string;
  taskId?: string;
  reportYear: number;
  monthsSpan?: number;
  status: string;
  mcpStatus?: string;
  progressPct?: number;
  currentStep?: string;
  inputPrompt?: string | null;
  summary?: ReportSummary | null;
  approvalNote?: string | null;
  publishedAt?: string | null;
  cancelledReason?: string | null;
  refusedReason?: string | null;
  errorMessage?: string | null;
}

function formatMoney(amount: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(amount);
}

function statusBadgeClass(status: string): string {
  if (status === "published" || status === "completed") return "sr-badge sr-badge-paid";
  if (status === "cancelled" || status === "refused" || status === "failed") {
    return "sr-badge sr-badge-cancelled";
  }
  return "sr-badge sr-badge-pending";
}

export function TaskStatus() {
  const {
    isConnected,
    connectionError,
    payload,
    setPayload,
    toolError,
    setToolError,
    safeArea,
    callTool,
  } = useWidgetApp<TaskStatusPayload>("StockroomTaskStatus");

  const [busy, setBusy] = useState(false);

  const runId = payload?.runId ?? payload?.taskId ?? "";
  const status = payload?.status ?? "queued";
  const progressPct = Math.max(0, Math.min(100, payload?.progressPct ?? (status === "published" ? 100 : 10)));
  const isTerminal = status === "published" || status === "cancelled" || status === "refused" || status === "failed";

  const handleRefresh = async () => {
    if (!runId || busy) return;
    setBusy(true);
    setToolError(null);
    const { data, error } = await callTool<TaskStatusPayload>("get_report_status", { runId });
    setBusy(false);
    if (error) {
      setToolError(error);
      return;
    }
    if (data) setPayload(data);
  };

  const handleApprove = async () => {
    if (!runId || busy) return;
    setBusy(true);
    setToolError(null);
    const { error } = await callTool("approve_report", {
      runId,
      note: "Approved from TaskStatus widget",
    });
    if (error) {
      setBusy(false);
      setToolError(error);
      return;
    }
    await new Promise((r) => setTimeout(r, 1500));
    const { data } = await callTool<TaskStatusPayload>("get_report_status", { runId });
    setBusy(false);
    if (data) setPayload(data);
  };

  const handleCancel = async () => {
    if (!runId || busy) return;
    setBusy(true);
    setToolError(null);
    const { data, error } = await callTool<TaskStatusPayload>("cancel_sales_report", {
      runId,
      reason: "Cancelled by user from TaskStatus widget",
    });
    setBusy(false);
    if (error) {
      setToolError(error);
      return;
    }
    if (data) {
      setPayload((prev) =>
        prev
          ? {
              ...prev,
              status: "cancelled",
              mcpStatus: "cancelled",
              currentStep: "cancelled",
              cancelledReason: "Cancelled by user from TaskStatus widget",
            }
          : data,
      );
    }
  };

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
          <h1 className="sr-title">
            Sales Report Task {payload ? `(${payload.reportYear})` : ""}
          </h1>
          <p className="sr-subtitle">
            {runId
              ? `Task ID: ${runId} · Step: ${payload?.currentStep ?? status}`
              : isConnected
                ? "Waiting for task status…"
                : "Connecting to host…"}
          </p>
        </div>
        {payload && (
          <span className={statusBadgeClass(status)} aria-label={`Task status: ${status}`}>
            {status.replace(/_/g, " ")}
          </span>
        )}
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

      {payload && (
        <section className="sr-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 6 }}>
              <span>Progress ({payload.mcpStatus ?? status})</span>
              <strong>{progressPct}%</strong>
            </div>
            <div
              role="progressbar"
              aria-label="Report task progress"
              aria-valuenow={progressPct}
              aria-valuemin={0}
              aria-valuemax={100}
              style={{
                width: "100%",
                height: 10,
                borderRadius: 999,
                background: "var(--sr-surface-hover)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  width: `${progressPct}%`,
                  height: "100%",
                  borderRadius: 999,
                  background: "var(--sr-accent)",
                  transition: "width 0.3s ease",
                }}
              />
            </div>
          </div>

          {payload.inputPrompt && (
            <div className="sr-card" style={{ borderColor: "var(--sr-accent)" }}>
              <strong>Confirmation required:</strong>
              <p style={{ margin: "6px 0 0", fontSize: 13 }}>{payload.inputPrompt}</p>
            </div>
          )}

          {payload.cancelledReason && (
            <div className="sr-error" role="status">
              Cancelled: {payload.cancelledReason}
            </div>
          )}

          {payload.refusedReason && (
            <div className="sr-error" role="alert">
              Refused: {payload.refusedReason}
            </div>
          )}

          {payload.summary && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <div className="sr-card">
                  <div className="sr-subtitle">Paid Orders</div>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>
                    {payload.summary.totalPaidOrders}
                  </div>
                </div>
                <div className="sr-card">
                  <div className="sr-subtitle">Grand Total Paid Revenue</div>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>
                    {formatMoney(payload.summary.grandTotalPaidRevenue)}
                  </div>
                </div>
              </div>

              {payload.summary.topProducts.length > 0 && (
                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    Top Products
                  </div>
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
                    {payload.summary.topProducts.slice(0, 5).map((p) => (
                      <li key={p.sku}>
                        {p.name} ({p.sku}) — {p.unitsSold} units ·{" "}
                        <strong>{formatMoney(p.revenue)}</strong>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, paddingTop: 4 }}>
            <button
              type="button"
              className="sr-btn"
              disabled={busy || !isConnected}
              onClick={() => void handleRefresh()}
            >
              {busy ? "Updating…" : "Refresh Status"}
            </button>

            {status === "awaiting_approval" && (
              <button
                type="button"
                className="sr-btn sr-btn-primary"
                disabled={busy || !isConnected}
                onClick={() => void handleApprove()}
              >
                Approve & Publish
              </button>
            )}

            {!isTerminal && (
              <button
                type="button"
                className="sr-btn"
                disabled={busy || !isConnected}
                onClick={() => void handleCancel()}
              >
                Cancel Task
              </button>
            )}
          </div>
        </section>
      )}
    </main>
  );
}
