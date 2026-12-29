import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import dashboardPrompts from "../evals/dashboard-prompts.json";
import { forTenant } from "../src/db";
import { WIDGET_HTML } from "../src/widgets/generated";

const BASE_URL = "http://127.0.0.1:8787";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    tools?: Array<{ name: string }>;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

async function runD1Sql(sql: string) {
  const statements = sql
    .split(/;\s*\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    await env.AUTH_DB.prepare(stmt).run();
  }
}

function extractCookies(response: Response): string {
  const getSetCookie = (
    response.headers as unknown as { getSetCookie?: () => string[] }
  ).getSetCookie;
  const rawList = getSetCookie
    ? getSetCookie.call(response.headers)
    : [response.headers.get("set-cookie") ?? ""].filter(Boolean);
  return rawList.map((c) => c.split(";")[0]).join("; ");
}

async function sha256Base64Url(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const arr = Array.from(new Uint8Array(digest));
  const b64 = btoa(String.fromCharCode(...arr));
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signUpAndGetOrg(
  name: string,
  email: string,
  password: string,
): Promise<{ cookie: string; userId: string; orgId: string }> {
  const res = await exports.default.fetch(
    `${BASE_URL}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: {
        Host: "127.0.0.1:8787",
        Origin: BASE_URL,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name, email, password }),
    },
  );
  const text = await res.text();
  expect(res.status, `sign-up failed: ${text}`).toBe(200);
  const data = JSON.parse(text) as { user: { id: string } };
  const row = await env.AUTH_DB.prepare(
    "SELECT organizationId FROM member WHERE userId = ? LIMIT 1",
  )
    .bind(data.user.id)
    .first<{ organizationId: string }>();
  return {
    cookie: extractCookies(res),
    userId: data.user.id,
    orgId: row!.organizationId,
  };
}

async function issueAccessToken(cookie: string): Promise<string> {
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const regRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: { Host: "127.0.0.1:8787", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Step 19 Dashboard Test Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    },
  );
  expect([200, 201]).toContain(regRes.status);
  const { client_id: clientId } = (await regRes.json()) as {
    client_id: string;
  };

  const verifier = "dash-pkce-verifier-" + crypto.randomUUID();
  const challenge = await sha256Base64Url(verifier);
  const state = "st-" + crypto.randomUUID();

  const authParams = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "openid profile email",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE_URL}/mcp`,
  });

  const authRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/authorize?${authParams.toString()}`,
    { headers: { Host: "127.0.0.1:8787", Cookie: cookie }, redirect: "manual" },
  );
  const loc = authRes.headers.get("location") ?? "";
  let code = "";

  if (loc.startsWith(redirectUri)) {
    code = new URL(loc).searchParams.get("code") ?? "";
  } else {
    const consentQuery = new URL(loc, BASE_URL).search.slice(1);
    const consentRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          Host: "127.0.0.1:8787",
          Origin: BASE_URL,
          Cookie: cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
      },
    );
    const consentBody = (await consentRes.json()) as { url?: string };
    code = new URL(consentBody.url!).searchParams.get("code") ?? "";
  }

  expect(code).toBeTruthy();

  const tokenRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: {
        Host: "127.0.0.1:8787",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${BASE_URL}/mcp`,
      }),
    },
  );
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  expect(tokenRes.status).toBe(200);
  return tokenJson.access_token;
}

async function callMcpRpc(
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const res = await exports.default.fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      Host: "127.0.0.1:8787",
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  if (text.trim().startsWith("{")) {
    return JSON.parse(text) as JsonRpcResponse;
  }
  const dataLine = text
    .split(/\r?\n/)
    .find((line) => line.startsWith("data: "));
  expect(dataLine, `Unexpected SSE response: ${text}`).toBeTruthy();
  return JSON.parse(dataLine!.slice("data: ".length)) as JsonRpcResponse;
}

describe("Step 19: Intent-Driven Generative UI Sales Dashboard", () => {
  let orgA = "";
  let userA = "";
  let tokenA = "";

  let orgB = "";
  let tokenB = "";

  beforeAll(async () => {
    await runD1Sql(authMigrationSql);
    await runD1Sql(tenantsMigrationSql);

    const a = await signUpAndGetOrg(
      "Dash Admin A",
      `dash-a-${crypto.randomUUID().slice(0, 6)}@example.com`,
      "TestPass1234!",
    );
    orgA = a.orgId;
    userA = a.userId;
    tokenA = await issueAccessToken(a.cookie);

    const b = await signUpAndGetOrg(
      "Dash Admin B",
      `dash-b-${crypto.randomUUID().slice(0, 6)}@example.com`,
      "TestPass1234!",
    );
    orgB = b.orgId;
    tokenB = await issueAccessToken(b.cookie);

    // Seed Company A with an XSS-like product name + 1 paid order + 1 pending order
    await forTenant(env, orgA, async (client) => {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, 'cust-dash-1', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi')
         ON CONFLICT DO NOTHING`,
        [orgA],
      );
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, manager_name)
         VALUES ($1, 'cat-dash-1', 'Grains', 'Tariq')
         ON CONFLICT DO NOTHING`,
        [orgA],
      );
      await client.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
         VALUES ($1, 'prod-dash-1', 'SKU-DASH-1', '<script>alert(1)</script> Rice', 'cat-dash-1', 150.00)
         ON CONFLICT DO NOTHING`,
        [orgA],
      );
      await client.query(
        `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, high_value_threshold)
         VALUES ($1, 'USD', 1, 200.00)
         ON CONFLICT (org_id) DO UPDATE SET high_value_threshold = 200.00`,
        [orgA],
      );
    });

    const today = new Date().toISOString().slice(0, 10);
    await callMcpRpc(tokenA, "tools/call", {
      name: "create_order",
      arguments: {
        customerEmail: "ali@karachifoods.pk",
        orderDate: today,
        status: "paid",
        items: [{ sku: "SKU-DASH-1", quantity: 2 }], // $300 >= $200 threshold
      },
    });
    await callMcpRpc(tokenA, "tools/call", {
      name: "add_to_draft",
      arguments: {
        customerEmail: "ali@karachifoods.pk",
        items: [{ sku: "SKU-DASH-1", quantity: 1 }],
      },
    });
  }, 60_000);

  afterAll(async () => {
    for (const orgId of [orgA, orgB]) {
      if (!orgId) continue;
      await forTenant(env, orgId, async (client) => {
        await client.query("DELETE FROM public.event_outbox WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.order_items WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.company_settings WHERE org_id = $1", [orgId]);
      });
    }
  });

  it("bundles all 5 composable widgets and matches all 20 dashboard eval prompts to registered tools", async () => {
    expect(WIDGET_HTML["kpi-dashboard"]?.length).toBeGreaterThan(10_000);
    expect(WIDGET_HTML["sales-chart"]?.length).toBeGreaterThan(10_000);
    expect(WIDGET_HTML["orders-table"]?.length).toBeGreaterThan(10_000);
    expect(WIDGET_HTML["order-form"]?.length).toBeGreaterThan(10_000);
    expect(WIDGET_HTML["task-status"]?.length).toBeGreaterThan(10_000);

    expect(dashboardPrompts.length).toBe(20);
    const toolsRes = await callMcpRpc(tokenA, "tools/list", {});
    const toolNames = (toolsRes.result?.tools ?? []).map((t) => t.name);
    for (const p of dashboardPrompts) {
      expect(toolNames, `Prompt ${p.id} expects ${p.expectedTool}`).toContain(
        p.expectedTool,
      );
    }
  });

  it("aggregates KPIs + DO draft on the server, enforces role-filtered adminInsights, and isolates tenants", async () => {
    // 1. Company A (admin) sees $300 paid revenue, 1 draft item in DO, AND adminInsights
    const dashAdmin = await callMcpRpc(tokenA, "tools/call", {
      name: "get_sales_dashboard",
      arguments: { period: "quarter" },
    });
    expect(dashAdmin.result?.isError).not.toBe(true);
    const scAdmin = dashAdmin.result?.structuredContent as {
      kpis: { paidRevenue: number; paidOrders: number };
      operations: { activeDraftItemCount: number };
      adminInsights?: { highValueThreshold: number; ordersAboveThreshold: number };
    };
    expect(scAdmin.kpis.paidRevenue).toBe(300);
    expect(scAdmin.kpis.paidOrders).toBe(1);
    expect(scAdmin.operations.activeDraftItemCount).toBe(1);
    expect(scAdmin.adminInsights?.ordersAboveThreshold).toBe(1);

    // 2. Demote User A to 'member' in D1 -> server MUST omit adminInsights completely!
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?",
    )
      .bind(orgA, userA)
      .run();

    const dashMember = await callMcpRpc(tokenA, "tools/call", {
      name: "get_sales_dashboard",
      arguments: { period: "quarter" },
    });
    const scMember = dashMember.result?.structuredContent as {
      adminInsights?: unknown;
    };
    expect(scMember.adminInsights).toBeUndefined();

    // Restore admin role
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'admin' WHERE organizationId = ? AND userId = ?",
    )
      .bind(orgA, userA)
      .run();

    // 3. Company B MUST see $0 revenue and 0 orders (strict Forced RLS isolation)
    const dashB = await callMcpRpc(tokenB, "tools/call", {
      name: "get_sales_dashboard",
      arguments: { period: "all" },
    });
    const scB = dashB.result?.structuredContent as {
      kpis: { paidRevenue: number; paidOrders: number };
      operations: { activeDraftItemCount: number };
    };
    expect(scB.kpis.paidRevenue).toBe(0);
    expect(scB.kpis.paidOrders).toBe(0);
    expect(scB.operations.activeDraftItemCount).toBe(0);
  });

  it("compose_sales_view accepts approved widget IDs and rejects unapproved widgets or raw HTML", async () => {
    const valid = await callMcpRpc(tokenA, "tools/call", {
      name: "compose_sales_view",
      arguments: {
        intent: "How did we do last quarter?",
        widgets: ["kpi-dashboard", "sales-chart"],
      },
    });
    expect(valid.result?.isError).not.toBe(true);
    const layout = valid.result?.structuredContent?.approvedLayout as Array<{
      widgetId: string;
    }>;
    expect(layout.map((w) => w.widgetId)).toEqual(["kpi-dashboard", "sales-chart"]);

    // Unapproved widget / raw HTML rejected by Zod
    const invalid = await callMcpRpc(tokenA, "tools/call", {
      name: "compose_sales_view",
      arguments: {
        intent: "Inject custom html",
        widgets: ["<div><script>alert(1)</script></div>"],
      },
    });
    expect(invalid.error || invalid.result?.isError).toBeTruthy();
  });
});
