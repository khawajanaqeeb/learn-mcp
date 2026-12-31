import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useWidgetApp } from "../shared/useWidgetApp";
import "../shared/theme.css";

interface PoItemRow {
  sku: string;
  productName: string;
  quantity: number;
  unitCostCents: number;
  lineTotalCents: number;
}

interface PoCardPayload {
  poCode: string;
  supplierName: string;
  supplierEmail?: string | null;
  status: "draft" | "ordered" | "received" | "cancelled";
  expectedDate?: string | null;
  notes?: string | null;
  totalCents: number;
  createdAt: string;
  receivedAt?: string | null;
  items: PoItemRow[];
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function statusBadgeClass(status: PoCardPayload["status"]): string {
  if (status === "received") return "sr-badge sr-badge-paid";
  if (status === "cancelled") return "sr-badge sr-badge-cancelled";
  return "sr-badge sr-badge-pending";
}

function PoCardWidget() {
  const {
    isConnected,
    connectionError,
    payload,
    setPayload,
    toolError,
    safeArea,
    callTool,
    updateModelContext,
  } = useWidgetApp<PoCardPayload>("stockroom-inv-po-card");

  const [busy, setBusy] = useState(false);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  const handleReceive = async () => {
    if (!payload) return;
    setBusy(true);
    setActionErr(null);
    setActionMsg(null);
    const { data, error } = await callTool<PoCardPayload>("receive_purchase_order", {
      poCode: payload.poCode,
    });
    setBusy(false);
    if (error) {
      setActionErr(error);
      return;
    }
    if (data) {
      setPayload(data);
      setActionMsg(`Purchase order ${data.poCode} marked received — warehouse stock updated!`);
      await updateModelContext(
        `User marked purchase order ${data.poCode} as received from the PO Card widget.`,
      );
    }
  };

  return (
    <div
      className="sr-shell"
      style={{
        paddingTop: 16 + safeArea.top,
        paddingRight: 16 + safeArea.right,
        paddingBottom: 16 + safeArea.bottom,
        paddingLeft: 16 + safeArea.left,
      }}
    >
      {connectionError && <div className="sr-error">Connection error: {connectionError}</div>}
      {toolError && <div className="sr-error">{toolError}</div>}

      {!payload ? (
        <div className="sr-empty">Loading purchase order details...</div>
      ) : (
        <div className="sr-card" style={{ display: "grid", gap: 12 }}>
          <div className="sr-header" style={{ marginBottom: 0 }}>
            <div>
              <h1 className="sr-title" style={{ fontFamily: "monospace" }}>
                {payload.poCode}
              </h1>
              <p className="sr-subtitle">
                Supplier: <strong>{payload.supplierName}</strong>
                {payload.supplierEmail ? ` · ${payload.supplierEmail}` : ""}
              </p>
            </div>
            <span className={statusBadgeClass(payload.status)}>{payload.status}</span>
          </div>

          {actionErr && <div className="sr-error">{actionErr}</div>}
          {actionMsg && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: 8,
                background: "var(--sr-paid-bg)",
                color: "var(--sr-paid-fg)",
                fontSize: 13,
              }}
            >
              {actionMsg}
            </div>
          )}

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
              gap: 8,
              fontSize: 12,
              color: "var(--sr-text-muted)",
            }}
          >
            <div>
              <div>Created</div>
              <strong style={{ color: "var(--sr-text)" }}>
                {payload.createdAt.slice(0, 10)}
              </strong>
            </div>
            <div>
              <div>Expected Delivery</div>
              <strong style={{ color: "var(--sr-text)" }}>
                {payload.expectedDate ? payload.expectedDate.slice(0, 10) : "—"}
              </strong>
            </div>
            <div>
              <div>Total Spend</div>
              <strong style={{ color: "var(--sr-text)", fontSize: 14 }}>
                {formatUsd(payload.totalCents)}
              </strong>
            </div>
          </div>

          {payload.notes && (
            <div
              style={{
                fontSize: 12,
                padding: "8px 10px",
                borderRadius: 8,
                background: "var(--sr-bg)",
                border: "1px solid var(--sr-border)",
              }}
            >
              <span style={{ color: "var(--sr-text-muted)" }}>Notes: </span>
              {payload.notes}
            </div>
          )}

          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr
                  style={{
                    borderBottom: "1px solid var(--sr-border)",
                    textAlign: "left",
                    color: "var(--sr-text-muted)",
                    fontSize: 12,
                  }}
                >
                  <th style={{ padding: "6px 8px" }}>SKU</th>
                  <th style={{ padding: "6px 8px" }}>Item</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>Qty</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>Unit Cost</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>Line Total</th>
                </tr>
              </thead>
              <tbody>
                {payload.items.map((item) => (
                  <tr key={item.sku} style={{ borderBottom: "1px solid var(--sr-border)" }}>
                    <td style={{ padding: "7px 8px", fontFamily: "monospace", fontWeight: 600 }}>
                      {item.sku}
                    </td>
                    <td style={{ padding: "7px 8px" }}>{item.productName}</td>
                    <td style={{ padding: "7px 8px", textAlign: "right" }}>{item.quantity}</td>
                    <td style={{ padding: "7px 8px", textAlign: "right" }}>
                      {formatUsd(item.unitCostCents)}
                    </td>
                    <td style={{ padding: "7px 8px", textAlign: "right", fontWeight: 600 }}>
                      {formatUsd(item.lineTotalCents)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {(payload.status === "draft" || payload.status === "ordered") && (
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                className="sr-btn sr-btn-primary"
                disabled={!isConnected || busy}
                onClick={handleReceive}
              >
                {busy ? "Receiving Stock..." : "Mark Received & Add to Stock"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PoCardWidget />);
