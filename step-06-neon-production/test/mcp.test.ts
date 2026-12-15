import { env, exports } from "cloudflare:workers";
import { Client as NeonClient } from "@neondatabase/serverless";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import migrationSql from "../migrations/0001_better_auth.sql?raw";
import salesQueriesSource from "../src/sales-queries.ts?raw";
import { forTenant } from "../src/db";

const BASE_URL = "http://127.0.0.1:8787";
const BUSINESS_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
] as const;

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    tools?: Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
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
        client_name: "Step 06 Test Client",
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
  const verifier = "step06-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
  const challenge = await sha256Base64Url(verifier);
  const resource = `${BASE_URL}/mcp`;

  const authParams = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "openid profile email sales:read sales:write",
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
    location = (JSON.parse(consentBody) as { url?: string }).url ?? "";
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

async function openRawConnectorClient(): Promise<NeonClient> {
  const client = new NeonClient({
    connectionString: env.CONNECTOR_DATABASE_URL,
  });
  client.on("error", (err) => console.error("Test connector error:", err.message));
  await client.connect();
  return client;
}

async function seedTestOrgFromDemo(targetOrgId: string): Promise<void> {
  const demo = await forTenant(env, "demo-stockroom", async (pg) => {
    const [customers, categories, products, orders, items] = await Promise.all([
      pg.query<{ customer_id: string; name: string; email: string; city: string }>(
        "SELECT customer_id, name, email, city FROM public.customers WHERE org_id = $1",
        ["demo-stockroom"]
      ),
      pg.query<{ category_id: string; name: string; manager_name: string }>(
        "SELECT category_id, name, manager_name FROM public.categories WHERE org_id = $1",
        ["demo-stockroom"]
      ),
      pg.query<{
        product_id: string;
        sku: string;
        name: string;
        category_id: string;
        catalog_price: string;
      }>(
        "SELECT product_id, sku, name, category_id, catalog_price FROM public.products WHERE org_id = $1",
        ["demo-stockroom"]
      ),
      pg.query<{
        order_id: string;
        order_code: string;
        customer_id: string;
        order_date: string;
        status: string;
      }>(
        "SELECT order_id, order_code, customer_id, order_date::text AS order_date, status FROM public.orders WHERE org_id = $1",
        ["demo-stockroom"]
      ),
      pg.query<{
        order_id: string;
        product_id: string;
        quantity: number;
        unit_price: string;
      }>(
        "SELECT order_id, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $1",
        ["demo-stockroom"]
      ),
    ]);
    return {
      customers: customers.rows,
      categories: categories.rows,
      products: products.rows,
      orders: orders.rows,
      items: items.rows,
    };
  });

  await forTenant(env, targetOrgId, async (pg) => {
    for (const r of demo.customers) {
      await pg.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [targetOrgId, r.customer_id, r.name, r.email, r.city]
      );
    }
    for (const r of demo.categories) {
      await pg.query(
        `INSERT INTO public.categories (org_id, category_id, name, manager_name)
         VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, category_id) DO NOTHING`,
        [targetOrgId, r.category_id, r.name, r.manager_name]
      );
    }
    for (const r of demo.products) {
      await pg.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (org_id, product_id) DO NOTHING`,
        [
          targetOrgId,
          r.product_id,
          r.sku,
          r.name,
          r.category_id,
          r.catalog_price,
        ]
      );
    }
    for (const r of demo.orders) {
      await pg.query(
        `INSERT INTO public.orders (org_id, order_id, order_code, customer_id, order_date, status)
         VALUES ($1, $2, $3, $4, $5::date, $6) ON CONFLICT (org_id, order_id) DO NOTHING`,
        [
          targetOrgId,
          r.order_id,
          r.order_code,
          r.customer_id,
          r.order_date,
          r.status,
        ]
      );
    }
    for (const r of demo.items) {
      await pg.query(
        `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
        [targetOrgId, r.order_id, r.product_id, r.quantity, r.unit_price]
      );
    }
  });
}

describe("learn-mcp-step-06 Production Data Tools, Forced RLS & Data Matrix", () => {
  let tokenA = "";
  let tokenB = "";
  let orgA = "";
  let orgB = "";

  beforeAll(async () => {
    await applyAuthMigrations();
    const client = await registerDcrClient();

    const userA = await signUpAndGetOrg(
      "Company A Admin",
      "admin.a@companya.example",
      "Password123!"
    );
    const userB = await signUpAndGetOrg(
      "Company B Admin",
      "admin.b@companyb.example",
      "Password123!"
    );
    orgA = userA.orgId;
    orgB = userB.orgId;

    await seedTestOrgFromDemo(orgA);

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
    for (const orgId of [orgA, orgB]) {
      if (!orgId) continue;
      await forTenant(env, orgId, async (pg) => {
        await pg.query("DELETE FROM public.order_items WHERE org_id = $1", [orgId]);
        await pg.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
        await pg.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
        await pg.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
        await pg.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
      });
    }
  });

  it("verifies stockroom_connector has NOBYPASSRLS, cannot TRUNCATE, and fails closed outside forTenant", async () => {
    const rawClient = await openRawConnectorClient();
    try {
      // 1. rolbypassrls must be false (never created in Neon Console / neon_superuser)
      const roleRes = await rawClient.query<{
        rolname: string;
        rolbypassrls: boolean;
        rolsuper: boolean;
      }>(
        "SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'stockroom_connector'"
      );
      expect(roleRes.rows[0]?.rolbypassrls).toBe(false);
      expect(roleRes.rows[0]?.rolsuper).toBe(false);

      // 2. Query outside forTenant (no app.tenant_id set) fails closed with 0 rows
      for (const table of BUSINESS_TABLES) {
        const res = await rawClient.query<{ n: number }>(
          `SELECT COUNT(*)::int AS n FROM public.${table}`
        );
        expect(res.rows[0]?.n, `Table ${table} leaked rows without tenant_id`).toBe(
          0
        );
      }

      // 3. TRUNCATE is revoked on business tables (RLS doesn't cover TRUNCATE)
      await expect(
        rawClient.query("TRUNCATE TABLE public.orders")
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await rawClient.end().catch(() => {});
    }
  });

  it("supports cursor pagination in list_orders, compact get_sales_summary, and transactional create_order", async () => {
    // 1. list_orders cursor pagination (page 1 -> page 2 with no overlap)
    const page1 = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 5 } },
    });
    expect(page1.result?.isError).not.toBe(true);
    const p1Orders = page1.result?.structuredContent?.orders as Array<{
      orderId: string;
    }>;
    const cursor1 = page1.result?.structuredContent?.nextCursor as string | null;
    expect(p1Orders).toHaveLength(5);
    expect(cursor1).toBeTruthy();

    const page2 = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "list_orders",
        arguments: { limit: 5, cursor: cursor1! },
      },
    });
    const p2Orders = page2.result?.structuredContent?.orders as Array<{
      orderId: string;
    }>;
    expect(p2Orders).toHaveLength(5);
    const p1Ids = new Set(p1Orders.map((o) => o.orderId));
    for (const o of p2Orders) {
      expect(p1Ids.has(o.orderId)).toBe(false);
    }

    // 2. get_sales_summary
    const summary = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "get_sales_summary",
        arguments: { groupBy: "product", limit: 5 },
      },
    });
    expect(summary.result?.isError).not.toBe(true);
    expect(
      (summary.result?.structuredContent?.grandTotalPaidRevenue as number) > 0
    ).toBe(true);

    // 3. create_order (atomic insert, copies catalog_price -> unit_price)
    const created = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          customerEmail: "ali@karachifoods.pk",
          status: "pending",
          items: [
            { sku: "SKU-RICE-10", quantity: 2 },
            { sku: "SKU-OIL-5", quantity: 3 },
          ],
        },
      },
    });
    expect(created.result?.isError).not.toBe(true);
    const order = created.result?.structuredContent?.order as {
      orderCode: string;
      items: Array<{ sku: string; unitPrice: number }>;
      orderTotal: number;
    };
    expect(order.orderCode).toMatch(/^ORD-/);
    expect(order.items).toHaveLength(2);
    expect(order.orderTotal).toBe(2 * 26.5 + 3 * 14.5);

    // 4. Identical "not found" error whether customer is missing or belongs to another company
    const missingInA = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          customerEmail: "nobody@nowhere.example",
          items: [{ sku: "SKU-RICE-10", quantity: 1 }],
        },
      },
    });
    const crossTenantFromB = await callMcp(tokenB, {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          customerEmail: "ali@karachifoods.pk",
          items: [{ sku: "SKU-RICE-10", quantity: 1 }],
        },
      },
    });
    expect(missingInA.result?.isError).toBe(true);
    expect(crossTenantFromB.result?.isError).toBe(true);
    expect(missingInA.result?.content?.[0]?.text).toContain("Customer not found");
    expect(crossTenantFromB.result?.content?.[0]?.text).toContain(
      "Customer not found"
    );
  });

  it("Data Matrix: Company B sees 0 rows across all 5 tables & tools and is blocked by RLS WITH CHECK on cross-tenant writes", async () => {
    // 1. Direct table matrix as Company B (even WITHOUT a WHERE org_id clause!)
    await forTenant(env, orgB, async (pg) => {
      for (const table of BUSINESS_TABLES) {
        const res = await pg.query<{ n: number }>(
          `SELECT COUNT(*)::int AS n FROM public.${table}`
        );
        expect(
          res.rows[0]?.n,
          `Data Matrix failure: Company B saw rows in public.${table}`
        ).toBe(0);
      }

      // 2. Attempt cross-tenant INSERT (writing orgA row while app.tenant_id = orgB)
      // Must fail with RLS WITH CHECK violation (catches a planted WITH CHECK (true) bug!)
      await expect(
        pg.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ($1, 'cust-evil', 'Evil', 'evil@leak.example', 'Nowhere')`,
          [orgA]
        )
      ).rejects.toThrow(/row-level security policy/i);
    });

    // 3. Tool matrix as Company B
    const bOrders = await callMcp(tokenB, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 20 } },
    });
    expect(bOrders.result?.structuredContent?.totalReturned).toBe(0);

    const bSummary = await callMcp(tokenB, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "get_sales_summary",
        arguments: { groupBy: "customer", limit: 10 },
      },
    });
    expect(bSummary.result?.structuredContent?.grandTotalPaidRevenue).toBe(0);
  });

  it("Query Check: every business-table SQL query in src/sales-queries.ts explicitly filters by org_id", () => {
    // Because Forced RLS hides another company's rows even if a query forgets
    // `WHERE org_id = $1`, the Data Matrix alone cannot catch a missing org_id
    // predicate. This static query check catches that third bug directly.
    const queryBlocks = Array.from(
      salesQueriesSource.matchAll(/client\.query(?:<[\s\S]*?>)?\(\s*`([\s\S]*?)`/g)
    ).map((m) => m[1]);

    expect(queryBlocks.length).toBeGreaterThan(10);

    for (const sql of queryBlocks) {
      const touchesBusinessTable =
        /public\.(customers|categories|products|orders|order_items)\b/i.test(
          sql
        );
      if (!touchesBusinessTable) continue;
      expect(
        /\borg_id\b/i.test(sql),
        `Business SQL query is missing an explicit org_id filter:\n${sql}`
      ).toBe(true);
    }
  });
});
