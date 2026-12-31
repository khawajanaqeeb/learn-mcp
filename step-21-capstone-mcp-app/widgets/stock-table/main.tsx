import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { useWidgetApp } from "../shared/useWidgetApp";
import "../shared/theme.css";

interface InventoryProductRow {
  id: string;
  sku: string;
  name: string;
  category: string;
  unitCostCents: number;
  stockOnHand: number;
  reorderPoint: number;
  isLowStock: boolean;
  supplierId: string | null;
  supplierName: string | null;
  leadTimeDays: number | null;
}

interface StockTablePayload {
  companyName?: string;
  lowStockOnly?: boolean;
  category?: string | null;
  search?: string | null;
  totalCount?: number;
  items: InventoryProductRow[];
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function StockTableWidget() {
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
  } = useWidgetApp<StockTablePayload>("stockroom-inv-stock-table");

  const [search, setSearch] = useState("");
  const [lowOnly, setLowOnly] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<string>("all");
  const [busySku, setBusySku] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const items = payload?.items ?? [];

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      if (item.category) set.add(item.category);
    }
    return Array.from(set).sort();
  }, [items]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (lowOnly && !item.isLowStock) return false;
      if (selectedCategory !== "all" && item.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        item.sku.toLowerCase().includes(q) ||
        item.name.toLowerCase().includes(q) ||
        (item.supplierName ?? "").toLowerCase().includes(q)
      );
    });
  }, [items, lowOnly, selectedCategory, search]);

  const handleToggleLowOnly = async (next: boolean) => {
    setLowOnly(next);
    await updateModelContext(
      `User toggled Stock Table filter: lowStockOnly=${next}, category=${selectedCategory}`,
    );
  };

  const handleCategoryChange = async (next: string) => {
    setSelectedCategory(next);
    await updateModelContext(
      `User filtered Stock Table to category="${next}" (lowStockOnly=${lowOnly})`,
    );
  };

  const handleRefresh = async () => {
    setIsRefreshing(true);
    setActionErr(null);
    const { data, error } = await callTool<StockTablePayload>("list_inventory", {
      lowStockOnly: lowOnly,
      category: selectedCategory === "all" ? undefined : selectedCategory,
      limit: 50,
    });
    setIsRefreshing(false);
    if (error) {
      setActionErr(error);
      return;
    }
    if (data) {
      setPayload(data);
    }
  };

  const handleAddToDraft = async (item: InventoryProductRow) => {
    const suggestedQty = Math.max(10, item.reorderPoint * 2 - item.stockOnHand);
    setBusySku(item.sku);
    setActionMsg(null);
    setActionErr(null);
    const { error } = await callTool("add_to_po_draft", {
      sku: item.sku,
      quantity: suggestedQty,
    });
    setBusySku(null);
    if (error) {
      setActionErr(`Could not add ${item.sku} to draft: ${error}`);
      return;
    }
    setActionMsg(`Added ${suggestedQty} x ${item.sku} (${item.name}) to your PO draft.`);
    await updateModelContext(
      `User added ${suggestedQty} units of ${item.sku} to their PO draft from the Stock Table widget.`,
    );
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
      <div className="sr-header">
        <div>
          <h1 className="sr-title">Stockroom Inventory — Stock Levels</h1>
          <p className="sr-subtitle">
            {payload?.companyName ? `${payload.companyName} · ` : ""}
            Showing {filtered.length} of {items.length} SKUs
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="sr-btn"
            onClick={handleRefresh}
            disabled={!isConnected || isRefreshing}
          >
            {isRefreshing ? "Refreshing..." : "Refresh"}
          </button>
          <button
            type="button"
            className="sr-btn sr-btn-primary"
            onClick={() => sendMessage("Show my current PO draft so I can review and submit it.")}
            disabled={!isConnected}
          >
            View PO Draft
          </button>
        </div>
      </div>

      {connectionError && <div className="sr-error">Connection error: {connectionError}</div>}
      {toolError && <div className="sr-error">{toolError}</div>}
      {actionErr && (
        <div className="sr-error" style={{ marginBottom: 10 }}>
          {actionErr}
        </div>
      )}
      {actionMsg && (
        <div
          className="sr-card"
          style={{
            marginBottom: 10,
            borderColor: "var(--sr-paid-fg)",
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
          gridTemplateColumns: "1fr auto auto",
          gap: 8,
          marginBottom: 12,
          alignItems: "center",
        }}
      >
        <input
          type="search"
          className="sr-input"
          placeholder="Search SKU, product, or supplier..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="Search inventory"
        />
        <select
          className="sr-select"
          value={selectedCategory}
          onChange={(e) => handleCategoryChange(e.target.value)}
          aria-label="Filter by category"
          style={{ width: "auto", minWidth: 130 }}
        >
          <option value="all">All categories</option>
          {categories.map((cat) => (
            <option key={cat} value={cat}>
              {cat}
            </option>
          ))}
        </select>
        <label
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            fontSize: 13,
            whiteSpace: "nowrap",
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            checked={lowOnly}
            onChange={(e) => handleToggleLowOnly(e.target.checked)}
          />
          Low stock only
        </label>
      </div>

      {!payload ? (
        <div className="sr-empty">Loading warehouse stock levels...</div>
      ) : filtered.length === 0 ? (
        <div className="sr-empty">No SKUs match the current filters.</div>
      ) : (
        <div className="sr-card" style={{ padding: 0, overflowX: "auto" }}>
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
                <th style={{ padding: "9px 10px" }}>SKU</th>
                <th style={{ padding: "9px 10px" }}>Product</th>
                <th style={{ padding: "9px 10px" }}>Supplier</th>
                <th style={{ padding: "9px 10px", textAlign: "right" }}>On Hand</th>
                <th style={{ padding: "9px 10px", textAlign: "right" }}>Reorder Pt</th>
                <th style={{ padding: "9px 10px", textAlign: "right" }}>Unit Cost</th>
                <th style={{ padding: "9px 10px" }}>Status</th>
                <th style={{ padding: "9px 10px", textAlign: "right" }}>Action</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item) => (
                <tr key={item.id} style={{ borderBottom: "1px solid var(--sr-border)" }}>
                  <td style={{ padding: "9px 10px", fontFamily: "monospace", fontWeight: 600 }}>
                    {item.sku}
                  </td>
                  <td style={{ padding: "9px 10px" }}>
                    <div style={{ fontWeight: 500 }}>{item.name}</div>
                    <div style={{ fontSize: 11, color: "var(--sr-text-muted)" }}>
                      {item.category}
                    </div>
                  </td>
                  <td style={{ padding: "9px 10px", color: "var(--sr-text-muted)" }}>
                    {item.supplierName ?? "—"}
                    {item.leadTimeDays ? ` (${item.leadTimeDays}d)` : ""}
                  </td>
                  <td style={{ padding: "9px 10px", textAlign: "right", fontWeight: 600 }}>
                    {item.stockOnHand}
                  </td>
                  <td
                    style={{
                      padding: "9px 10px",
                      textAlign: "right",
                      color: "var(--sr-text-muted)",
                    }}
                  >
                    {item.reorderPoint}
                  </td>
                  <td style={{ padding: "9px 10px", textAlign: "right" }}>
                    {formatUsd(item.unitCostCents)}
                  </td>
                  <td style={{ padding: "9px 10px" }}>
                    {item.isLowStock ? (
                      <span className="sr-badge sr-badge-cancelled">Low Stock</span>
                    ) : (
                      <span className="sr-badge sr-badge-paid">Healthy</span>
                    )}
                  </td>
                  <td style={{ padding: "9px 10px", textAlign: "right" }}>
                    <button
                      type="button"
                      className="sr-btn"
                      style={{ padding: "4px 9px", fontSize: 12 }}
                      disabled={!isConnected || busySku === item.sku}
                      onClick={() => handleAddToDraft(item)}
                    >
                      {busySku === item.sku ? "Adding..." : "+ Draft PO"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StockTableWidget />);
