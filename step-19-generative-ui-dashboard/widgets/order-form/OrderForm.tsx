import { useEffect, useState, type FormEvent } from "react";
import { useWidgetApp } from "../shared/useWidgetApp";

interface CustomerOption {
  name: string;
  email: string;
  city: string;
}

interface ProductOption {
  sku: string;
  name: string;
  catalogPrice: number;
}

interface OrderFormPayload {
  organizationId: string;
  customers: CustomerOption[];
  products: ProductOption[];
  defaultDate: string;
}

interface CreatedOrderPayload {
  organizationId: string;
  order: {
    orderId: string;
    orderCode: string;
    orderDate: string;
    status: string;
    customerName: string;
    customerEmail: string;
    items: Array<{
      sku: string;
      productName: string;
      quantity: number;
      unitPrice: number;
      lineTotal: number;
    }>;
    orderTotal: number;
  };
}

interface LineItemDraft {
  id: number;
  sku: string;
  quantity: number;
}

function formatMoney(amount: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(amount);
}

export function OrderForm() {
  const {
    isConnected,
    connectionError,
    payload,
    toolError,
    setToolError,
    safeArea,
    callTool,
    sendMessage,
  } = useWidgetApp<OrderFormPayload>("StockroomOrderForm");

  const [customerEmail, setCustomerEmail] = useState("");
  const [status, setStatus] = useState<"pending" | "paid">("pending");
  const [orderDate, setOrderDate] = useState("");
  const [lines, setLines] = useState<LineItemDraft[]>([{ id: 1, sku: "", quantity: 1 }]);
  const [nextLineId, setNextLineId] = useState(2);
  const [submitting, setSubmitting] = useState(false);
  const [createdOrder, setCreatedOrder] = useState<CreatedOrderPayload["order"] | null>(null);

  useEffect(() => {
    if (!payload) return;
    if (!customerEmail && payload.customers.length > 0) {
      setCustomerEmail(payload.customers[0].email);
    }
    if (!orderDate && payload.defaultDate) {
      setOrderDate(payload.defaultDate);
    }
    setLines((prev) =>
      prev.map((line) =>
        !line.sku && payload.products.length > 0
          ? { ...line, sku: payload.products[0].sku }
          : line,
      ),
    );
  }, [payload, customerEmail, orderDate]);

  const productMap = new Map((payload?.products ?? []).map((p) => [p.sku, p]));

  const estimatedTotal = lines.reduce((sum, line) => {
    const product = productMap.get(line.sku);
    return sum + (product ? product.catalogPrice * line.quantity : 0);
  }, 0);

  const addLine = () => {
    const used = new Set(lines.map((l) => l.sku));
    const unused = payload?.products.find((p) => !used.has(p.sku)) ?? payload?.products[0];
    setLines((prev) => [...prev, { id: nextLineId, sku: unused?.sku ?? "", quantity: 1 }]);
    setNextLineId((n) => n + 1);
  };

  const removeLine = (id: number) => {
    setLines((prev) => (prev.length > 1 ? prev.filter((l) => l.id !== id) : prev));
  };

  const updateLine = (id: number, patch: Partial<LineItemDraft>) => {
    setLines((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setToolError(null);
    if (!customerEmail) {
      setToolError("Please select a customer.");
      return;
    }
    const items = lines
      .filter((l) => l.sku && l.quantity >= 1)
      .map((l) => ({ sku: l.sku, quantity: Math.floor(l.quantity) }));
    if (items.length === 0) {
      setToolError("Add at least one product line item.");
      return;
    }

    setSubmitting(true);
    const { data, error } = await callTool<CreatedOrderPayload>("create_order", {
      customerEmail,
      status,
      orderDate: orderDate || undefined,
      items,
    });
    setSubmitting(false);

    if (error) {
      setToolError(error);
      return;
    }
    if (data?.order) {
      setCreatedOrder(data.order);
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
          <h1 className="sr-title">Create Stockroom Order</h1>
          <p className="sr-subtitle">
            {payload
              ? "Submits directly to create_order under your signed-in company."
              : isConnected
                ? "Loading your company's customers and products…"
                : "Connecting to host…"}
          </p>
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

      {createdOrder && (
        <section className="sr-card" aria-live="polite" style={{ marginBottom: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong>Order {createdOrder.orderCode} created!</strong>
            <span className={`sr-badge sr-badge-${createdOrder.status}`}>
              {createdOrder.status}
            </span>
          </div>
          <p className="sr-subtitle" style={{ marginTop: 6 }}>
            {createdOrder.customerName} ({createdOrder.customerEmail}) · {createdOrder.orderDate}
          </p>
          <ul style={{ margin: "10px 0", paddingLeft: 18, fontSize: 13 }}>
            {createdOrder.items.map((item) => (
              <li key={item.sku}>
                {item.quantity} × {item.productName} ({item.sku}) @ {formatMoney(item.unitPrice)} ={" "}
                <strong>{formatMoney(item.lineTotal)}</strong>
              </li>
            ))}
          </ul>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 12 }}>
            <strong>Total: {formatMoney(createdOrder.orderTotal)}</strong>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="sr-btn"
                onClick={() => setCreatedOrder(null)}
              >
                Create Another
              </button>
              <button
                type="button"
                className="sr-btn sr-btn-primary"
                onClick={() => void sendMessage("Show me our latest orders in the orders table.")}
              >
                View Orders Table
              </button>
            </div>
          </div>
        </section>
      )}

      {payload && !createdOrder && (
        <form onSubmit={(e) => void handleSubmit(e)} className="sr-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {payload.customers.length === 0 || payload.products.length === 0 ? (
            <div className="sr-empty">
              Your company needs at least one customer and one product before creating an order.
            </div>
          ) : (
            <>
              <div>
                <label htmlFor="customer-select" style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  Customer
                </label>
                <select
                  id="customer-select"
                  className="sr-select"
                  value={customerEmail}
                  onChange={(e) => setCustomerEmail(e.target.value)}
                  required
                >
                  {payload.customers.map((c) => (
                    <option key={c.email} value={c.email}>
                      {c.name} — {c.city} ({c.email})
                    </option>
                  ))}
                </select>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div>
                  <label htmlFor="order-date" style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    Order Date
                  </label>
                  <input
                    id="order-date"
                    type="date"
                    className="sr-input"
                    value={orderDate}
                    onChange={(e) => setOrderDate(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="order-status" style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    Initial Status
                  </label>
                  <select
                    id="order-status"
                    className="sr-select"
                    value={status}
                    onChange={(e) => setStatus(e.target.value as "pending" | "paid")}
                  >
                    <option value="pending">Pending</option>
                    <option value="paid">Paid</option>
                  </select>
                </div>
              </div>

              <div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>Line Items</span>
                  <button type="button" className="sr-btn" onClick={addLine}>
                    + Add Item
                  </button>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {lines.map((line, index) => (
                    <div
                      key={line.id}
                      style={{ display: "grid", gridTemplateColumns: "1fr 84px auto", gap: 8, alignItems: "center" }}
                    >
                      <select
                        aria-label={`Product for line ${index + 1}`}
                        className="sr-select"
                        value={line.sku}
                        onChange={(e) => updateLine(line.id, { sku: e.target.value })}
                      >
                        {payload.products.map((p) => (
                          <option key={p.sku} value={p.sku}>
                            {p.name} ({p.sku}) — {formatMoney(p.catalogPrice)}
                          </option>
                        ))}
                      </select>
                      <input
                        aria-label={`Quantity for line ${index + 1}`}
                        type="number"
                        min={1}
                        max={10000}
                        className="sr-input"
                        value={line.quantity}
                        onChange={(e) =>
                          updateLine(line.id, { quantity: Math.max(1, Number(e.target.value) || 1) })
                        }
                      />
                      <button
                        type="button"
                        className="sr-btn"
                        aria-label={`Remove line ${index + 1}`}
                        disabled={lines.length <= 1}
                        onClick={() => removeLine(line.id)}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  paddingTop: 10,
                  borderTop: "1px solid var(--sr-border)",
                }}
              >
                <div>
                  <span style={{ fontSize: 12, color: "var(--sr-text-muted)" }}>Estimated Total</span>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>{formatMoney(estimatedTotal)}</div>
                </div>
                <button
                  type="submit"
                  className="sr-btn sr-btn-primary"
                  disabled={submitting || !isConnected}
                >
                  {submitting ? "Submitting…" : "Submit Order"}
                </button>
              </div>
            </>
          )}
        </form>
      )}
    </main>
  );
}
