import { useState } from "react";
import { useWidgetApp } from "../shared/useWidgetApp";

interface OrderRow {
  orderId: string;
  orderCode: string;
  orderDate: string;
  status: string;
  customerName: string;
  customerEmail: string;
  itemCount: number;
  orderTotal: number;
}

interface ListOrdersPayload {
  organizationId: string;
  orders: OrderRow[];
  nextCursor: string | null;
  totalReturned: number;
}

const STATUS_OPTIONS = ["all", "paid", "pending", "cancelled"] as const;
type StatusFilter = (typeof STATUS_OPTIONS)[number];

function formatMoney(amount: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(amount);
}

function StatusBadge({ status }: { status: string }) {
  const normalized = status.toLowerCase();
  const cls =
    normalized === "paid"
      ? "sr-badge sr-badge-paid"
      : normalized === "pending"
        ? "sr-badge sr-badge-pending"
        : "sr-badge sr-badge-cancelled";
  const symbol = normalized === "paid" ? "✓" : normalized === "pending" ? "◷" : "✕";

  return (
    <span className={cls} aria-label={`Status: ${status}`}>
      <span aria-hidden="true">{symbol}</span>
      <span>{status}</span>
    </span>
  );
}

export function OrdersTable() {
  const {
    isConnected,
    connectionError,
    payload,
    setPayload,
    toolError,
    setToolError,
    safeArea,
    callTool,
    sendMessage,
  } = useWidgetApp<ListOrdersPayload>("StockroomOrdersTable");

  const [activeStatus, setActiveStatus] = useState<StatusFilter>("all");
  const [loading, setLoading] = useState(false);

  const handleFilterChange = async (nextStatus: StatusFilter) => {
    setActiveStatus(nextStatus);
    setLoading(true);
    setToolError(null);
    const args: Record<string, unknown> = { limit: 10 };
    if (nextStatus !== "all") {
      args.status = nextStatus;
    }
    const { data, error } = await callTool<ListOrdersPayload>("list_orders", args);
    setLoading(false);
    if (error) {
      setToolError(error);
      return;
    }
    if (data) {
      setPayload(data);
    }
  };

  const handleLoadMore = async () => {
    if (!payload?.nextCursor || loading) return;
    setLoading(true);
    setToolError(null);
    const args: Record<string, unknown> = {
      limit: 10,
      cursor: payload.nextCursor,
    };
    if (activeStatus !== "all") {
      args.status = activeStatus;
    }
    const { data, error } = await callTool<ListOrdersPayload>("list_orders", args);
    setLoading(false);
    if (error) {
      setToolError(error);
      return;
    }
    if (data) {
      setPayload((prev) =>
        prev
          ? {
              ...data,
              orders: [...prev.orders, ...data.orders],
              totalReturned: prev.orders.length + data.orders.length,
            }
          : data,
      );
    }
  };

  const pageTotal = (payload?.orders ?? []).reduce((sum, o) => sum + o.orderTotal, 0);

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
          <h1 className="sr-title">Stockroom Orders</h1>
          <p className="sr-subtitle">
            {payload
              ? `Showing ${payload.orders.length} order${payload.orders.length === 1 ? "" : "s"} · Visible total ${formatMoney(pageTotal)}`
              : isConnected
                ? "Waiting for order data…"
                : "Connecting to host…"}
          </p>
        </div>

        <button
          type="button"
          className="sr-btn sr-btn-primary"
          onClick={() => void sendMessage("Open the order entry form so I can create a new order.")}
          disabled={!isConnected}
        >
          + New Order
        </button>
      </header>

      <div
        role="group"
        aria-label="Filter orders by status"
        style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 }}
      >
        {STATUS_OPTIONS.map((status) => {
          const isSelected = activeStatus === status;
          return (
            <button
              key={status}
              type="button"
              aria-pressed={isSelected}
              className={`sr-btn ${isSelected ? "sr-btn-primary" : ""}`}
              style={{ textTransform: "capitalize" }}
              disabled={loading || !isConnected}
              onClick={() => void handleFilterChange(status)}
            >
              {status}
            </button>
          );
        })}
      </div>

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

      {payload && payload.orders.length === 0 && !loading && (
        <div className="sr-empty">
          No orders matched this filter for your company.
        </div>
      )}

      {payload && payload.orders.length > 0 && (
        <div
          className="sr-card"
          style={{ padding: 0, overflowX: "auto" }}
        >
          <table
            style={{
              width: "100%",
              borderCollapse: "collapse",
              fontSize: 13,
            }}
          >
            <thead>
              <tr
                style={{
                  borderBottom: "1px solid var(--sr-border)",
                  textAlign: "left",
                  color: "var(--sr-text-muted)",
                  fontSize: 12,
                }}
              >
                <th scope="col" style={{ padding: "10px 12px" }}>Order</th>
                <th scope="col" style={{ padding: "10px 12px" }}>Customer</th>
                <th scope="col" style={{ padding: "10px 12px" }}>Date</th>
                <th scope="col" style={{ padding: "10px 12px" }}>Status</th>
                <th scope="col" style={{ padding: "10px 12px", textAlign: "right" }}>Items</th>
                <th scope="col" style={{ padding: "10px 12px", textAlign: "right" }}>Total</th>
              </tr>
            </thead>
            <tbody>
              {payload.orders.map((order) => (
                <tr
                  key={order.orderId}
                  style={{ borderBottom: "1px solid var(--sr-border)" }}
                >
                  <td style={{ padding: "10px 12px", fontWeight: 600, whiteSpace: "nowrap" }}>
                    {order.orderCode}
                  </td>
                  <td style={{ padding: "10px 12px" }}>
                    <div>{order.customerName}</div>
                    <div style={{ fontSize: 11, color: "var(--sr-text-muted)" }}>
                      {order.customerEmail}
                    </div>
                  </td>
                  <td style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>
                    {order.orderDate}
                  </td>
                  <td style={{ padding: "10px 12px" }}>
                    <StatusBadge status={order.status} />
                  </td>
                  <td style={{ padding: "10px 12px", textAlign: "right" }}>
                    {order.itemCount}
                  </td>
                  <td style={{ padding: "10px 12px", textAlign: "right", fontWeight: 600, whiteSpace: "nowrap" }}>
                    {formatMoney(order.orderTotal)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {payload?.nextCursor && (
        <div style={{ display: "flex", justifyContent: "center", marginTop: 12 }}>
          <button
            type="button"
            className="sr-btn"
            disabled={loading}
            onClick={() => void handleLoadMore()}
          >
            {loading ? "Loading more orders…" : "Load next page"}
          </button>
        </div>
      )}
    </main>
  );
}
