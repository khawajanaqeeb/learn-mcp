import { useState } from "react";
import { useWidgetApp } from "../shared/useWidgetApp";

interface PlanUsagePayload {
  organizationId: string;
  planId: "free" | "pro" | "team";
  planName: string;
  status: string;
  priceUsdMonthly?: number;
  monthKey: string;
  resetsAt: string;
  hideUpgradeLinks: boolean;
  usage: {
    toolCalls: { used: number; limit: number };
    reportRuns: { used: number; limit: number };
    bulkImports: { used: number; limit: number };
  };
}

function UsageBar({ label, used, limit }: { label: string; used: number; limit: number }) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return (
    <div style={{ marginBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
        <span>{label}</span>
        <strong>
          {used} / {limit} ({pct}%)
        </strong>
      </div>
      <div
        style={{
          height: 8,
          borderRadius: 999,
          background: "var(--border, rgba(128,128,128,0.25))",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            width: `${pct}%`,
            height: "100%",
            background: pct >= 90 ? "#dc2626" : "var(--accent, #2563eb)",
          }}
        />
      </div>
    </div>
  );
}

export function PlanUsage() {
  const {
    app,
    isConnected,
    connectionError,
    payload,
    toolError,
    setToolError,
    safeArea,
    callTool,
  } = useWidgetApp<PlanUsagePayload>("StockroomPlanUsage");

  const [upgrading, setUpgrading] = useState(false);
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);

  async function handleStartUpgrade(targetPlan: "pro" | "team") {
    setUpgrading(true);
    setToolError(null);
    const { data, error } = await callTool<{ checkoutUrl?: string }>(
      "upgrade_plan",
      { plan: targetPlan },
    );
    setUpgrading(false);
    if (error) {
      setToolError(error);
      return;
    }
    if (data?.checkoutUrl) {
      setCheckoutUrl(data.checkoutUrl);
      if (app && typeof app.openLink === "function") {
        await app.openLink({ url: data.checkoutUrl });
      }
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
          {isConnected ? "Loading company plan & usage…" : "Connecting to host…"}
        </div>
      </div>
    );
  }

  return (
    <div className="widget-shell" style={paddingStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 16 }}>
            {payload.planName} Plan
            {!payload.hideUpgradeLinks && payload.priceUsdMonthly !== undefined
              ? ` · $${payload.priceUsdMonthly}/mo`
              : ""}
          </h2>
          <div className="muted" style={{ fontSize: 12 }}>
            Status: {payload.status} · Period: {payload.monthKey} · Resets {payload.resetsAt.slice(0, 10)}
          </div>
        </div>
        <span className="badge">{payload.planId.toUpperCase()}</span>
      </div>

      {toolError && (
        <div className="banner banner-error" style={{ marginBottom: 10 }}>
          {toolError}
        </div>
      )}

      <div className="card" style={{ padding: 12, marginBottom: 12 }}>
        <UsageBar
          label="Monthly Tool Calls"
          used={payload.usage.toolCalls.used}
          limit={payload.usage.toolCalls.limit}
        />
        <UsageBar
          label="Annual Sales Reports"
          used={payload.usage.reportRuns.used}
          limit={payload.usage.reportRuns.limit}
        />
        <UsageBar
          label="Bulk CSV Imports"
          used={payload.usage.bulkImports.used}
          limit={payload.usage.bulkImports.limit}
        />
      </div>

      {!payload.hideUpgradeLinks && payload.planId !== "team" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {payload.planId === "free" && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={upgrading}
                onClick={() => handleStartUpgrade("pro")}
              >
                {upgrading ? "Opening Stripe Checkout…" : "Upgrade to Pro ($29/mo) →"}
              </button>
            )}
            <button
              type="button"
              className="btn"
              disabled={upgrading}
              onClick={() => handleStartUpgrade("team")}
            >
              {upgrading ? "Opening Stripe Checkout…" : "Upgrade to Team ($99/mo) →"}
            </button>
          </div>
          <div className="muted" style={{ fontSize: 11 }}>
            Payment opens securely on Stripe Checkout outside the chat (no card details are ever entered here).
          </div>
          {checkoutUrl && (
            <div className="muted" style={{ fontSize: 11, wordBreak: "break-all" }}>
              Checkout link: {checkoutUrl}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
