import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import migrationSql from "../migrations/0001_better_auth.sql?raw";
import { withDbClient } from "../src/db";

const BASE_URL = "http://127.0.0.1:8787";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    tools?: Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean };
    }>;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

async function applyAuthMigrations() {
  const statements = migrationSql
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
  password: string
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
    }
  );
  const text = await res.text();
  expect(res.status, `sign-up failed: ${text}`).toBe(200);
  const data = JSON.parse(text) as { user: { id: string } };
  const row = await env.AUTH_DB.prepare(
    "SELECT organizationId FROM member WHERE userId = ? LIMIT 1"
  )
    .bind(data.user.id)
    .first<{ organizationId: string }>();
  expect(row?.organizationId).toBeTruthy();
  return {
    cookie: extractCookies(res),
    userId: data.user.id,
    orgId: row!.organizationId,
  };
}

async function registerDcrClient(): Promise<{
  clientId: string;
  redirectUri: string;
}> {
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const res = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: {
        Host: "127.0.0.1:8787",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_name: "Step 05 Test Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }
  );
  const text = await res.text();
  expect([200, 201], `DCR failed: ${text}`).toContain(res.status);
  const data = JSON.parse(text) as { client_id: string };
  return { clientId: data.client_id, redirectUri };
}

async function obtainAccessToken(
  cookie: string,
  clientId: string,
  redirectUri: string
): Promise<string> {
  const verifier = "step05-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
  const challenge = await sha256Base64Url(verifier);
  const resource = `${BASE_URL}/mcp`;

  const authParams = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "openid profile email sales:read",
    state: crypto.randomUUID(),
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  });

  const authRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/authorize?${authParams.toString()}`,
    {
      method: "GET",
      headers: { Host: "127.0.0.1:8787", Cookie: cookie },
      redirect: "manual",
    }
  );
  expect(authRes.status).toBe(302);
  let location = authRes.headers.get("location") ?? "";

  if (location.includes("/consent")) {
    const consentUrl = new URL(location, BASE_URL);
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
        body: JSON.stringify({
          accept: true,
          oauth_query: consentUrl.search.replace(/^\?/, ""),
        }),
      }
    );
    const consentBody = await consentRes.text();
    expect(consentRes.status, `consent failed: ${consentBody}`).toBe(200);
    const consentJson = JSON.parse(consentBody) as { url?: string };
    location = consentJson.url ?? "";
  }

  const callbackUrl = new URL(location, BASE_URL);
  const code = callbackUrl.searchParams.get("code");
  expect(code, `missing code in callback: ${location}`).toBeTruthy();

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
        code: code!,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource,
      }).toString(),
    }
  );
  const tokenText = await tokenRes.text();
  expect(tokenRes.status, `token exchange failed: ${tokenText}`).toBe(200);
  return (JSON.parse(tokenText) as { access_token: string }).access_token;
}

async function callMcp(
  token: string,
  body: Record<string, unknown>
): Promise<JsonRpcResponse> {
  const response = await exports.default.fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      Host: "127.0.0.1:8787",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });

  const contentType = response.headers.get("content-type") ?? "";
  const raw = await response.text();
  expect(response.status, `Unexpected status ${response.status}: ${raw}`).toBe(
    200
  );

  if (contentType.includes("text/event-stream")) {
    const dataLine = raw
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: "));
    if (!dataLine) throw new Error(`No SSE data line in: ${raw}`);
    return JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse;
  }

  return JSON.parse(raw) as JsonRpcResponse;
}

describe("learn-mcp-step-05 Neon Postgres 3NF sales tools (real DB)", () => {
  let tokenA = "";
  let tokenB = "";
  let orgA = "";

  beforeAll(async () => {
    await applyAuthMigrations();
    const client = await registerDcrClient();

    const userA = await signUpAndGetOrg(
      "Ali Sales",
      "ali.sales@stockroom.example",
      "Password123!"
    );
    const userB = await signUpAndGetOrg(
      "Zara Other",
      "zara.other@otherco.example",
      "Password123!"
    );
    orgA = userA.orgId;

    // Seed ONLY Company A from 'demo-stockroom' in real Neon dev DB
    await withDbClient(env, async (pg) => {
      await pg.query("BEGIN");
      try {
        await pg.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           SELECT $1, customer_id, name, email, city FROM public.customers WHERE org_id = 'demo-stockroom'
           ON CONFLICT (org_id, customer_id) DO NOTHING`,
          [orgA]
        );
        await pg.query(
          `INSERT INTO public.categories (org_id, category_id, name, manager_name)
           SELECT $1, category_id, name, manager_name FROM public.categories WHERE org_id = 'demo-stockroom'
           ON CONFLICT (org_id, category_id) DO NOTHING`,
          [orgA]
        );
        await pg.query(
          `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
           SELECT $1, product_id, sku, name, category_id, catalog_price FROM public.products WHERE org_id = 'demo-stockroom'
           ON CONFLICT (org_id, product_id) DO NOTHING`,
          [orgA]
        );
        await pg.query(
          `INSERT INTO public.orders (org_id, order_id, order_code, customer_id, order_date, status)
           SELECT $1, order_id, order_code, customer_id, order_date, status FROM public.orders WHERE org_id = 'demo-stockroom'
           ON CONFLICT (org_id, order_id) DO NOTHING`,
          [orgA]
        );
        await pg.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           SELECT $1, order_id, product_id, quantity, unit_price FROM public.order_items WHERE org_id = 'demo-stockroom'
           ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
          [orgA]
        );
        await pg.query("COMMIT");
      } catch (err) {
        await pg.query("ROLLBACK");
        throw err;
      }
    });

    tokenA = await obtainAccessToken(
      userA.cookie,
      client.clientId,
      client.redirectUri
    );
    tokenB = await obtainAccessToken(
      userB.cookie,
      client.clientId,
      client.redirectUri
    );
  });

  afterAll(async () => {
    if (!orgA) return;
    await withDbClient(env, async (pg) => {
      await pg.query("DELETE FROM public.order_items WHERE org_id = $1", [orgA]);
      await pg.query("DELETE FROM public.orders WHERE org_id = $1", [orgA]);
      await pg.query("DELETE FROM public.products WHERE org_id = $1", [orgA]);
      await pg.query("DELETE FROM public.categories WHERE org_id = $1", [orgA]);
      await pg.query("DELETE FROM public.customers WHERE org_id = $1", [orgA]);
    });
  });

  it("blocks unauthenticated /mcp calls with 401 and exposes the 3 read-only sales tools", async () => {
    const unauth = await exports.default.fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        Host: "127.0.0.1:8787",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    expect(unauth.status).toBe(401);

    const listed = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const tools = listed.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(Array.from(byName.keys())).toEqual(
      expect.arrayContaining([
        "describe_schema",
        "answer_business_question",
        "compare_designs",
        "list_company_members",
      ])
    );
    expect(byName.get("describe_schema")?.annotations?.readOnlyHint).toBe(true);
    expect(
      byName.get("answer_business_question")?.annotations?.readOnlyHint
    ).toBe(true);
    expect(byName.get("compare_designs")?.annotations?.readOnlyHint).toBe(true);
  });

  it("describe_schema returns all 5 normalized tables with org_id in every primary key", async () => {
    const res = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "describe_schema", arguments: {} },
    });
    expect(res.result?.isError).not.toBe(true);
    const tables = res.result?.structuredContent?.tables as Array<{
      table: string;
      primaryKey: string[];
    }>;
    expect(tables.map((t) => t.table)).toEqual([
      "customers",
      "categories",
      "products",
      "orders",
      "order_items",
    ]);
    for (const t of tables) {
      expect(t.primaryKey).toContain("org_id");
    }
  });

  it("answer_business_question returns accurate sales for Company A and 0 rows for Company B", async () => {
    const topA = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "answer_business_question",
        arguments: { question: "top_products", limit: 5 },
      },
    });
    expect(topA.result?.isError).not.toBe(true);
    const rowsA = topA.result?.structuredContent?.rows as Array<{
      sku: string;
      revenue: number;
    }>;
    expect(rowsA.length).toBeGreaterThan(0);
    expect(rowsA[0]?.sku).toBe("SKU-RICE-10");
    expect(rowsA[0]?.revenue).toBeGreaterThan(2000);

    // Company B has no seeded rows — must NEVER see Company A's sales!
    const topB = await callMcp(tokenB, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "answer_business_question",
        arguments: { question: "top_products", limit: 5 },
      },
    });
    expect(topB.result?.structuredContent?.rowCount).toBe(0);
  });

  it("compare_designs exposes the customer_cities update anomaly and 1NF revenue undercount", async () => {
    const cities = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: {
        name: "compare_designs",
        arguments: { topic: "customer_cities" },
      },
    });
    const flatCities = cities.result?.structuredContent?.flatResult as Array<{
      customer_name: string;
      distinct_city_count: number;
    }>;
    const karachiFlat = flatCities.find(
      (r) => r.customer_name === "Karachi Foods"
    );
    expect(karachiFlat?.distinct_city_count).toBe(2);

    const rev = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: {
        name: "compare_designs",
        arguments: { topic: "total_paid_revenue" },
      },
    });
    const flatRev = (
      rev.result?.structuredContent?.flatResult as Array<{
        naive_flat_revenue: number;
        unparseable_multi_item_rows: number;
      }>
    )[0];
    const normRev = (
      rev.result?.structuredContent?.normalizedResult as Array<{
        accurate_3nf_revenue: number;
      }>
    )[0];
    expect(flatRev.unparseable_multi_item_rows).toBe(2);
    expect(normRev.accurate_3nf_revenue).toBeGreaterThan(
      flatRev.naive_flat_revenue
    );
  });
});
