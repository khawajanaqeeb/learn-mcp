import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { useWidgetApp } from "../shared/useWidgetApp";
import "../shared/theme.css";

interface SupplierOption {
  id: string;
  name: string;
  contactEmail: string | null;
  leadTimeDays: number;
}

interface ProductOption {
  sku: string;
  name: string;
  unitCostCents: number;
  stockOnHand: number;
  reorderPoint: number;
  supplierId: string | null;
}

interface ReorderFormPayload {
  companyName?: string;
  suppliers: SupplierOption[];
  products: ProductOption[];
  defaultSupplierId?: string | null;
  prefilledItems?: Array<{ sku: string; quantity: number }>;
}

interface CreatedPoResult {
  poCode: string;
  supplierName: string;
  status: string;
  totalCents: number;
}

interface DraftLine {
  sku: string;
  quantity: number;
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function ReorderFormWidget() {
  const {
    isConnected,
    connectionError,
    payload,
    toolError,
    safeArea,
    callTool,
    sendMessage,
  } = useWidgetApp<ReorderFormPayload>("stockroom-inv-reorder-form");

  const [supplierId, setSupplierId] = useState("");
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitErr, setSubmitErr] = useState<string | null>(null);
  const [createdPo, setCreatedPo] = useState<CreatedPoResult | null>(null);

  useEffect(() => {
    if (!payload) return;
    const defaultSup = payload.defaultSupplierId || payload.suppliers[0]?.id || "";
    setSupplierId((prev) => prev || defaultSup);

    if (lines.length === 0) {
      if (payload.prefilledItems && payload.prefilledItems.length > 0) {
        setLines(payload.prefilledItems);
      } else if (payload.products.length > 0) {
        const low = payload.products.find((p) => p.stockOnHand <= p.reorderPoint);
        const first = low ?? payload.products[0];
        setLines([
          {
            sku: first.sku,
            quantity: Math.max(10, first.reorderPoint * 2 - first.stockOnHand),
          },
        ]);
      }
    }
  }, [payload]);

  const productBySku = useMemo(() => {
    const map = new Map<string, ProductOption>();
    for (const p of payload?.products ?? []) {
      map.set(p.sku, p);
    }
    return map;
  }, [payload?.products]);

  const estimatedTotalCents = useMemo(() => {
    return lines.reduce((sum, line) => {
      const product = productBySku.get(line.sku);
      return sum + (product ? product.unitCostCents * line.quantity : 0);
    }, 0);
  }, [lines, productBySku]);

  const addLine = () => {
    const products = payload?.products ?? [];
    if (products.length === 0) return;
    const unused = products.find((p) => !lines.some((l) => l.sku === p.sku));
    const pick = unused ?? products[0];
    setLines((prev) => [...prev, { sku: pick.sku, quantity: 10 }]);
  };

  const updateLine = (index: number, patch: Partial<DraftLine>) => {
    setLines((prev) => prev.map((line, i) => (i === index ? { ...line, ...patch } : line)));
  };

  const removeLine = (index: number) => {
    setLines((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supplierId) {
      setSubmitErr("Please select a supplier.");
      return;
    }
    const validLines = lines.filter((l) => l.sku && l.quantity > 0);
    if (validLines.length === 0) {
      setSubmitErr("Add at least one SKU with quantity > 0.");
      return;
    }

    setSubmitting(true);
    setSubmitErr(null);
    const { data, error } = await callTool<CreatedPoResult>("create_purchase_order", {
      supplierId,
      notes: notes.trim() || undefined,
      items: validLines,
    });
    setSubmitting(false);

    if (error) {
      setSubmitErr(error);
      return;
    }
    if (data) {
      setCreatedPo(data);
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
      <div className="sr-header">
        <div>
          <h1 className="sr-title">New Purchase Order</h1>
          <p className="sr-subtitle">
            {payload?.companyName ? `${payload.companyName} · ` : ""}
            Create a supplier restock order directly in Stockroom Inventory
          </p>
        </div>
      </div>

      {connectionError && <div className="sr-error">Connection error: {connectionError}</div>}
      {toolError && <div className="sr-error">{toolError}</div>}

      {createdPo ? (
        <div className="sr-card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h2 className="sr-title" style={{ fontSize: 15 }}>
              Purchase Order Created: {createdPo.poCode}
            </h2>
            <span className="sr-badge sr-badge-pending">{createdPo.status}</span>
          </div>
          <p className="sr-subtitle" style={{ marginTop: 6 }}>
            Supplier: <strong>{createdPo.supplierName}</strong> · Total:{" "}
            <strong>{formatUsd(createdPo.totalCents)}</strong>
          </p>
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            <button
              type="button"
              className="sr-btn sr-btn-primary"
              onClick={() => sendMessage(`Show purchase order ${createdPo.poCode}.`)}
            >
              View PO Card
            </button>
            <button
              type="button"
              className="sr-btn"
              onClick={() => {
                setCreatedPo(null);
                setNotes("");
              }}
            >
              Create Another PO
            </button>
          </div>
        </div>
      ) : !payload ? (
        <div className="sr-empty">Loading suppliers and products...</div>
      ) : (
        <form onSubmit={handleSubmit} className="sr-card" style={{ display: "grid", gap: 12 }}>
          {submitErr && <div className="sr-error">{submitErr}</div>}

          <div>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              Supplier
            </label>
            <select
              className="sr-select"
              value={supplierId}
              onChange={(e) => setSupplierId(e.target.value)}
              required
            >
              <option value="">Select a supplier...</option>
              {payload.suppliers.map((sup) => (
                <option key={sup.id} value={sup.id}>
                  {sup.name} ({sup.leadTimeDays}d lead time)
                </option>
              ))}
            </select>
          </div>

          <div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 6,
              }}
            >
              <label style={{ fontSize: 12, fontWeight: 600 }}>Line Items</label>
              <button type="button" className="sr-btn" onClick={addLine} style={{ padding: "4px 9px", fontSize: 12 }}>
                + Add SKU
              </button>
            </div>
            <div style={{ display: "grid", gap: 8 }}>
              {lines.map((line, idx) => {
                const product = productBySku.get(line.sku);
                return (
                  <div
                    key={`${line.sku}-${idx}`}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1fr 90px 80px auto",
                      gap: 8,
                      alignItems: "center",
                    }}
                  >
                    <select
                      className="sr-select"
                      value={line.sku}
                      onChange={(e) => updateLine(idx, { sku: e.target.value })}
                    >
                      {payload.products.map((p) => (
                        <option key={p.sku} value={p.sku}>
                          {p.sku} — {p.name} (Stock: {p.stockOnHand})
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      min={1}
                      max={10000}
                      className="sr-input"
                      value={line.quantity}
                      onChange={(e) =>
                        updateLine(idx, { quantity: Math.max(1, Number(e.target.value) || 1) })
                      }
                      aria-label="Quantity"
                    />
                    <div style={{ textAlign: "right", fontSize: 12, color: "var(--sr-text-muted)" }}>
                      {product ? formatUsd(product.unitCostCents * line.quantity) : "—"}
                    </div>
                    <button
                      type="button"
                      className="sr-btn"
                      onClick={() => removeLine(idx)}
                      disabled={lines.length <= 1}
                      style={{ padding: "4px 8px", fontSize: 12 }}
                    >
                      Remove
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          <div>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              Delivery Notes (optional)
            </label>
            <input
              type="text"
              className="sr-input"
              placeholder="e.g., Deliver to Loading Bay 2 before 4 PM"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxLength={300}
            />
          </div>

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              paddingTop: 8,
              borderTop: "1px solid var(--sr-border)",
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 600 }}>
              Estimated Total: {formatUsd(estimatedTotalCents)}
            </div>
            <button
              type="submit"
              className="sr-btn sr-btn-primary"
              disabled={!isConnected || submitting}
            >
              {submitting ? "Creating PO..." : "Create Purchase Order"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderFormWidget />);
