import { env, exports } from "cloudflare:workers";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { forTenant } from "../src/db";
import { WIDGET_HTML } from "../src/widgets/generated";

const BASE_URL = "http://127.0.0.1:8787";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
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
        client_name: "Step 09 Widget Test Client",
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

  const verifier = "widget-test-pkce-verifier-" + crypto.randomUUID();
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
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  return tokenJson.access_token;
}

async function mcpRequest(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const res = await exports.default.fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      Host: "127.0.0.1:8787",
      Authorization: `Bearer ${token}`,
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
  const contentType = res.headers.get("content-type") ?? "";
  const raw = await res.text();
  if (contentType.includes("text/event-stream")) {
    const dataLine = raw
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: "));
    return JSON.parse(dataLine!.slice(6)) as JsonRpcResponse;
  }
  return JSON.parse(raw) as JsonRpcResponse;
}

describe("Step 09 MCP Apps Widgets", () => {
  const runId = crypto.randomUUID().slice(0, 8);
  let orgA = "";
  let orgB = "";
  let tokenA = "";

  beforeAll(async () => {
    await runD1Sql(authMigrationSql);
    await runD1Sql(tenantsMigrationSql);

    const userA = await signUpAndGetOrg(
      "Widget Tester A",
      `widget-a-${runId}@example.com`,
      "StrongPass123!",
    );
    const userB = await signUpAndGetOrg(
      "Widget Tester B",
      `widget-b-${runId}@example.com`,
      "StrongPass123!",
    );
    orgA = userA.orgId;
    orgB = userB.orgId;
    tokenA = await issueAccessToken(userA.cookie);

    await forTenant(env, { orgId: orgA, dbBinding: "HYPERDRIVE" }, async (client) => {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, 'Alpha Mart', $3, 'Karachi')`,
        [orgA, `cust-a-${runId}`, `alpha-${runId}@example.com`],
      );
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, manager_name)
         VALUES ($1, $2, 'Pantry', 'Sara')`,
        [orgA, `cat-a-${runId}`],
      );
      await client.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
         VALUES ($1, $2, $3, 'Alpha Rice', $4, 19.50)`,
        [orgA, `prod-a-${runId}`, `SKU-A-${runId}`, `cat-a-${runId}`],
      );
    });

    await forTenant(env, { orgId: orgB, dbBinding: "HYPERDRIVE" }, async (client) => {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, 'Secret Beta Corp', $3, 'Lahore')`,
        [orgB, `cust-b-${runId}`, `beta-${runId}@example.com`],
      );
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, manager_name)
         VALUES ($1, $2, 'Spices', 'Omar')`,
        [orgB, `cat-b-${runId}`],
      );
      await client.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
         VALUES ($1, $2, $3, 'Secret Beta Saffron', $4, 99.00)`,
        [orgB, `prod-b-${runId}`, `SKU-B-${runId}`, `cat-b-${runId}`],
      );
    });
  });

  afterAll(async () => {
    for (const orgId of [orgA, orgB]) {
      if (!orgId) continue;
      await forTenant(env, { orgId, dbBinding: "HYPERDRIVE" }, async (client) => {
        await client.query(`DELETE FROM public.products WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.categories WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.customers WHERE org_id = $1`, [orgId]);
      });
    }
  });

  it("bundles all three widgets as self-contained CSP-safe HTML without client-specific APIs", () => {
    for (const id of ["orders-table", "sales-chart", "order-form"] as const) {
      const html = WIDGET_HTML[id];
      expect(html, `missing bundle for ${id}`).toBeTruthy();
      expect(html).toContain("<!doctype html>");
      expect(html).toContain("<script");
      expect(html).not.toMatch(/<script[^>]+src=["']https?:\/\//i);
      expect(html).not.toMatch(/<link[^>]+href=["']https?:\/\//i);
      expect(html).not.toContain("window.openai");
    }
  });

  it("exposes _meta.ui.resourceUri on tools/list and serves ui:// resources with MCP App MIME type", async () => {
    const toolsRes = await mcpRequest(tokenA, "tools/list");
    expect(toolsRes.error).toBeUndefined();
    const tools = (toolsRes.result?.tools ?? []) as Array<{
      name: string;
      _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string };
    }>;

    const expectedLinks: Record<string, string> = {
      list_orders: "ui://stockroom/orders-table.html",
      get_sales_summary: "ui://stockroom/sales-chart.html",
      open_order_form: "ui://stockroom/order-form.html",
    };

    for (const [toolName, expectedUri] of Object.entries(expectedLinks)) {
      const tool = tools.find((t) => t.name === toolName);
      expect(tool, `tool ${toolName} missing`).toBeDefined();
      expect(tool?._meta?.ui?.resourceUri).toBe(expectedUri);
      expect(tool?._meta?.["ui/resourceUri"]).toBe(expectedUri);

      const readRes = await mcpRequest(tokenA, "resources/read", {
        uri: expectedUri,
      });
      expect(readRes.error).toBeUndefined();
      const contents = (readRes.result?.contents ?? []) as Array<{
        uri: string;
        mimeType?: string;
        text?: string;
      }>;
      expect(contents.length).toBe(1);
      expect(contents[0]?.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(contents[0]?.text).toContain("<!doctype html>");
    }
  });

  it("keeps open_order_form strictly tenant-isolated and includes a plain-text fallback", async () => {
    const res = await mcpRequest(tokenA, "tools/call", {
      name: "open_order_form",
      arguments: {},
    });
    expect(res.error).toBeUndefined();
    const content = (res.result?.content ?? []) as Array<{ type: string; text: string }>;
    const text = content.find((c) => c.type === "text")?.text ?? "";
    expect(text).toContain("Alpha Mart");
    expect(text).toContain(`SKU-A-${runId}`);
    expect(text).not.toContain("Secret Beta Corp");
    expect(text).not.toContain(`SKU-B-${runId}`);

    const structured = res.result?.structuredContent as {
      organizationId: string;
      customers: Array<{ name: string }>;
      products: Array<{ sku: string }>;
    };
    expect(structured.organizationId).toBe(orgA);
    expect(structured.customers.map((c) => c.name)).toContain("Alpha Mart");
    expect(structured.customers.map((c) => c.name)).not.toContain("Secret Beta Corp");
    expect(structured.products.map((p) => p.sku)).toContain(`SKU-A-${runId}`);
    expect(structured.products.map((p) => p.sku)).not.toContain(`SKU-B-${runId}`);
  });
});
