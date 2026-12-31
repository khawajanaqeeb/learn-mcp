import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useWidgetApp } from "../shared/useWidgetApp";
import "../shared/theme.css";

interface LowStockRow {
  sku: string;
  name: string;
  category: string;
  stockOnHand: number;
  reorderPoint: number;
  supplierName: string | null;
}

interface OpenPoRow {
  poCode: string;
  supplierName: string;
  status: string;
  totalCents: number;
  expectedDate: string | null;
}

interface InventoryKpiPayload {
  companyName: string;
  categoryFilter: string | null;
  categories: string[];
  kpis: {
    totalSkus: number;
    totalUnits: number;
    totalStockValueCents: number;
    lowStockCount: number;
    openPoCount: number;
    pendingPoValueCents: number;
  };
  lowStockItems: LowStockRow[];
  openPurchaseOrders: OpenPoRow[];
  activeDraft: {
    itemCount: number;
    totalUnits: number;
    estimatedCents: number;
  };
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function InventoryKpiWidget() {
  const {
    isConnected,
    connectionError,
    payload,
    setPayload,
    toolError,
    safeArea,
    callTool,
    sendMessage,
    updateModelContext,
  } = useWidgetApp<InventoryKpiPayload>("stockroom-inv-kpi-dashboard");

  const [loadingCategory, setLoadingCategory] = useState<string | null>(null);
  const [filterErr, setFilterErr] = useState<string | null>(null);

  const handleSelectCategory = async (category: string | null) => {
    setLoadingCategory(category ?? "__all__");
    setFilterErr(null);
    const { data, error } = await callTool<InventoryKpiPayload>("get_inventory_kpis", {
      category: category ?? undefined,
    });
    setLoadingCategory(null);
    if (error) {
      setFilterErr(error);
      return;
    }
    if (data) {
      setPayload(data);
      await updateModelContext(
        `User filtered the Inventory KPI Dashboard to category="${category ?? "All"}". Low-stock count in this view: ${data.kpis.lowStockCount}.`,
      );
    }
  };

  const activeCategory = payload?.categoryFilter ?? null;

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
      <div className="sr-header">
        <div>
          <h1 className="sr-title">Stockroom Inventory — KPI Dashboard</h1>
          <p className="sr-subtitle">
            {payload?.companyName ? `${payload.companyName} · ` : ""}
            {activeCategory ? `Category: ${activeCategory}` : "All warehouse categories"}
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="sr-btn"
            disabled={!isConnected}
            onClick={() => sendMessage("Show me all low-stock items in the stock table.")}
          >
            Open Stock Table
          </button>
          <button
            type="button"
            className="sr-btn sr-btn-primary"
            disabled={!isConnected}
            onClick={() =>
              sendMessage("Run a weekly reorder review for our low-stock items using our playbook.")
            }
          >
            Run Reorder Review
          </button>
        </div>
      </div>

      {connectionError && <div className="sr-error">Connection error: {connectionError}</div>}
      {toolError && <div className="sr-error">{toolError}</div>}
      {filterErr && (
        <div className="sr-error" style={{ marginBottom: 10 }}>
          {filterErr}
        </div>
      )}

      {!payload ? (
        <div className="sr-empty">Loading inventory KPIs...</div>
      ) : (
        <div style={{ display: "grid", gap: 14 }}>
          {payload.categories.length > 0 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className={`sr-btn ${activeCategory === null ? "sr-btn-primary" : ""}`}
                style={{ padding: "5px 10px", fontSize: 12 }}
                disabled={!isConnected || loadingCategory !== null}
                onClick={() => handleSelectCategory(null)}
              >
                All Categories
              </button>
              {payload.categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={`sr-btn ${activeCategory === cat ? "sr-btn-primary" : ""}`}
                  style={{ padding: "5px 10px", fontSize: 12 }}
                  disabled={!isConnected || loadingCategory !== null}
                  onClick={() => handleSelectCategory(cat)}
                >
                  {loadingCategory === cat ? "Loading..." : cat}
                </button>
              ))}
            </div>
          )}

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
              gap: 10,
            }}
          >
            <div className="sr-card">
              <div style={{ fontSize: 11, color: "var(--sr-text-muted)", textTransform: "uppercase" }}>
                Total Stock Value
              </div>
              <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>
                {formatUsd(payload.kpis.totalStockValueCents)}
              </div>
              <div style={{ fontSize: 12, color: "var(--sr-text-muted)" }}>
                {payload.kpis.totalUnits} units across {payload.kpis.totalSkus} SKUs
              </div>
            </div>

            <div className="sr-card">
              <div style={{ fontSize: 11, color: "var(--sr-text-muted)", textTransform: "uppercase" }}>
                Low-Stock Alerts
              </div>
              <div
                style={{
                  fontSize: 20,
                  fontWeight: 700,
                  marginTop: 4,
                  color:
                    payload.kpis.lowStockCount > 0
                      ? "var(--sr-cancelled-fg)"
                      : "var(--sr-paid-fg)",
                }}
              >
                {payload.kpis.lowStockCount} SKUs
              </div>
              <div style={{ fontSize: 12, color: "var(--sr-text-muted)" }}>
                At or below reorder point
              </div>
            </div>

            <div className="sr-card">
              <div style={{ fontSize: 11, color: "var(--sr-text-muted)", textTransform: "uppercase" }}>
                Open Purchase Orders
              </div>
              <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>
                {payload.kpis.openPoCount}
              </div>
              <div style={{ fontSize: 12, color: "var(--sr-text-muted)" }}>
                {formatUsd(payload.kpis.pendingPoValueCents)} on order
              </div>
            </div>

            <div className="sr-card">
              <div style={{ fontSize: 11, color: "var(--sr-text-muted)", textTransform: "uppercase" }}>
                Your Active PO Draft
              </div>
              <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>
                {payload.activeDraft.itemCount} SKUs
              </div>
              <div style={{ fontSize: 12, color: "var(--sr-text-muted)" }}>
                {payload.activeDraft.totalUnits} units ·{" "}
                {formatUsd(payload.activeDraft.estimatedCents)}
              </div>
            </div>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
              gap: 12,
            }}
          >
            <div className="sr-card">
              <h2 className="sr-title" style={{ fontSize: 14, marginBottom: 8 }}>
                Low-Stock Watchlist
              </h2>
              {payload.lowStockItems.length === 0 ? (
                <div style={{ fontSize: 13, color: "var(--sr-text-muted)" }}>
                  All SKUs are above their reorder points.
                </div>
              ) : (
                <div style={{ display: "grid", gap: 6 }}>
                  {payload.lowStockItems.map((item) => (
                    <div
                      key={item.sku}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        fontSize: 13,
                        paddingBottom: 6,
                        borderBottom: "1px solid var(--sr-border)",
                      }}
                    >
                      <div>
                        <strong style={{ fontFamily: "monospace" }}>{item.sku}</strong> —{" "}
                        {item.name}
                        <div style={{ fontSize: 11, color: "var(--sr-text-muted)" }}>
                          {item.supplierName ?? "No supplier"}
                        </div>
                      </div>
                      <span className="sr-badge sr-badge-cancelled">
                        {item.stockOnHand} / {item.reorderPoint}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="sr-card">
              <h2 className="sr-title" style={{ fontSize: 14, marginBottom: 8 }}>
                Open Purchase Orders
              </h2>
              {payload.openPurchaseOrders.length === 0 ? (
                <div style={{ fontSize: 13, color: "var(--sr-text-muted)" }}>
                  No open purchase orders right now.
                </div>
              ) : (
                <div style={{ display: "grid", gap: 6 }}>
                  {payload.openPurchaseOrders.map((po) => (
                    <div
                      key={po.poCode}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        fontSize: 13,
                        paddingBottom: 6,
                        borderBottom: "1px solid var(--sr-border)",
                      }}
                    >
                      <div>
                        <strong style={{ fontFamily: "monospace" }}>{po.poCode}</strong> ·{" "}
                        {po.supplierName}
                        <div style={{ fontSize: 11, color: "var(--sr-text-muted)" }}>
                          ETA: {po.expectedDate ? po.expectedDate.slice(0, 10) : "TBD"}
                        </div>
                      </div>
                      <div style={{ textAlign: "right" }}>
                        <div style={{ fontWeight: 600 }}>{formatUsd(po.totalCents)}</div>
                        <span className="sr-badge sr-badge-pending">{po.status}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<InventoryKpiWidget />);
