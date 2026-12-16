import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../../migrations/0002_tenants.sql?raw";
import { forTenant } from "../../src/db";
import { tenantKey } from "../../src/tenant";

const BASE_URL = "http://127.0.0.1:8787";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    tools?: Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;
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
        client_name: "Step 07 Tenancy Test Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }
  );
  const text = await res.text();
  expect([200, 201], `DCR failed: ${text}`).toContain(res.status);
  return {
    clientId: (JSON.parse(text) as { client_id: string }).client_id,
    redirectUri,
  };
}

async function obtainAccessToken(
  cookie: string,
  clientId: string,
  redirectUri: string,
  selectOrgId?: string
): Promise<string> {
  const verifier = "step07-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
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

  // Handle /select-org for multi-company users
  if (location.includes("/select-org")) {
    const selectUrl = new URL(location, BASE_URL);
    if (selectOrgId) {
      const setRes = await exports.default.fetch(
        `${BASE_URL}/api/auth/organization/set-active`,
        {
          method: "POST",
          headers: {
            Host: "127.0.0.1:8787",
            Origin: BASE_URL,
            Cookie: cookie,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ organizationId: selectOrgId }),
        }
      );
      expect(setRes.status).toBe(200);
    }
    const contRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/continue`,
      {
        method: "POST",
        headers: {
          Host: "127.0.0.1:8787",
          Origin: BASE_URL,
          Cookie: cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          postLogin: true,
          oauth_query: selectUrl.search.replace(/^\?/, ""),
        }),
      }
    );
    const contText = await contRes.text();
    expect(contRes.status, `continue failed: ${contText}`).toBe(200);
    location = (JSON.parse(contText) as { url?: string }).url ?? "";
  }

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

async function callMcpRaw(
  token: string,
  body: Record<string, unknown>
): Promise<{ status: number; json: JsonRpcResponse | Record<string, unknown> }> {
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
  if (contentType.includes("text/event-stream")) {
    const dataLine = raw
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: "));
    return {
      status: response.status,
      json: dataLine ? JSON.parse(dataLine.slice("data: ".length)) : {},
    };
  }
  return { status: response.status, json: JSON.parse(raw) };
}

async function callMcp(
  token: string,
  body: Record<string, unknown>
): Promise<JsonRpcResponse> {
  const { status, json } = await callMcpRaw(token, body);
  expect(status, `Unexpected status ${status}: ${JSON.stringify(json)}`).toBe(
    200
  );
  return json as JsonRpcResponse;
}

describe("Step 07 cross-tenant isolation (shared tier + dedicated enterprise tier)", () => {
  let clientInfo: { clientId: string; redirectUri: string };
  let sharedAdmin: { cookie: string; userId: string; orgId: string };
  let enterpriseAdmin: { cookie: string; userId: string; orgId: string };
  let colleague: { cookie: string; userId: string; orgId: string };
  let sharedToken = "";
  let enterpriseToken = "";

  beforeAll(async () => {
    await runD1Sql(authMigrationSql);
    await runD1Sql(tenantsMigrationSql);

    clientInfo = await registerDcrClient();

    // Company A: Shared tier (routes to shared Neon DB)
    sharedAdmin = await signUpAndGetOrg(
      "Shared Admin",
      "shared.admin@distributora.example",
      "Password123!"
    );

    // Company B: Dedicated Enterprise tier (routes to dedicated Neon DB)
    enterpriseAdmin = await signUpAndGetOrg(
      "Enterprise Admin",
      "ent.admin@retailerb.example",
      "Password123!"
    );
    await env.AUTH_DB.prepare(
      "INSERT INTO tenant_routing (org_id, tier, db_binding, updated_at) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE', ?)"
    )
      .bind(enterpriseAdmin.orgId, new Date().toISOString())
      .run();

    // Colleague who will be invited to Company A and later removed
    colleague = await signUpAndGetOrg(
      "Colleague User",
      "colleague@distributora.example",
      "Password123!"
    );

    // Seed 1 customer + 1 product into Company A (shared DB)
    await forTenant(
      env,
      { orgId: sharedAdmin.orgId, dbBinding: "HYPERDRIVE" },
      async (pg) => {
        await pg.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ($1, 'cust-a1', 'Shared Customer', 'buyer@sharedco.example', 'Karachi')`,
          [sharedAdmin.orgId]
        );
        await pg.query(
          `INSERT INTO public.categories (org_id, category_id, name, manager_name)
           VALUES ($1, 'cat-a1', 'Grains', 'Bilal')`,
          [sharedAdmin.orgId]
        );
        await pg.query(
          `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
           VALUES ($1, 'prod-a1', 'SKU-SHARED-1', 'Shared Rice 10kg', 'cat-a1', 25.00)`,
          [sharedAdmin.orgId]
        );
      }
    );

    sharedToken = await obtainAccessToken(
      sharedAdmin.cookie,
      clientInfo.clientId,
      clientInfo.redirectUri
    );
    enterpriseToken = await obtainAccessToken(
      enterpriseAdmin.cookie,
      clientInfo.clientId,
      clientInfo.redirectUri
    );
  });

  afterAll(async () => {
    if (sharedAdmin?.orgId) {
      await forTenant(
        env,
        { orgId: sharedAdmin.orgId, dbBinding: "HYPERDRIVE" },
        async (pg) => {
          await pg.query("DELETE FROM public.order_items WHERE org_id = $1", [sharedAdmin.orgId]);
          await pg.query("DELETE FROM public.orders WHERE org_id = $1", [sharedAdmin.orgId]);
          await pg.query("DELETE FROM public.products WHERE org_id = $1", [sharedAdmin.orgId]);
          await pg.query("DELETE FROM public.categories WHERE org_id = $1", [sharedAdmin.orgId]);
          await pg.query("DELETE FROM public.customers WHERE org_id = $1", [sharedAdmin.orgId]);
          await pg.query("DELETE FROM public.company_settings WHERE org_id = $1", [sharedAdmin.orgId]);
        }
      );
    }
    if (enterpriseAdmin?.orgId) {
      await forTenant(
        env,
        { orgId: enterpriseAdmin.orgId, dbBinding: "HYPERDRIVE_ENTERPRISE" },
        async (pg) => {
          await pg.query("DELETE FROM public.order_items WHERE org_id = $1", [enterpriseAdmin.orgId]);
          await pg.query("DELETE FROM public.orders WHERE org_id = $1", [enterpriseAdmin.orgId]);
          await pg.query("DELETE FROM public.products WHERE org_id = $1", [enterpriseAdmin.orgId]);
          await pg.query("DELETE FROM public.categories WHERE org_id = $1", [enterpriseAdmin.orgId]);
          await pg.query("DELETE FROM public.customers WHERE org_id = $1", [enterpriseAdmin.orgId]);
          await pg.query("DELETE FROM public.company_settings WHERE org_id = $1", [enterpriseAdmin.orgId]);
        }
      );
    }
  });

  it("ensures NO tool accepts org_id or user_id as an input parameter", async () => {
    const listed = await callMcp(sharedToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const tools = listed.result?.tools ?? [];
    expect(tools.length).toBeGreaterThanOrEqual(9);

    const forbidden = new Set(["org_id", "orgId", "user_id", "userId"]);
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      for (const p of props) {
        expect(
          forbidden.has(p),
          `Tool "${tool.name}" illegally accepts tenant/user input "${p}"`
        ).toBe(false);
      }
    }
  });

  it("isolates shared-tier Company A from dedicated-tier Company B across orders, settings, KV cache, and removed-WHERE queries", async () => {
    // Company A (shared) creates an order and updates settings to PKR
    const orderA = await callMcp(sharedToken, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          customerEmail: "buyer@sharedco.example",
          status: "paid",
          items: [{ sku: "SKU-SHARED-1", quantity: 4 }],
        },
      },
    });
    expect(orderA.result?.isError).not.toBe(true);

    const updatedA = await callMcp(sharedToken, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "update_company_settings",
        arguments: {
          currency: "PKR",
          fiscalYearStartMonth: 7,
          highValueThreshold: 1200,
        },
      },
    });
    expect(updatedA.result?.structuredContent?.tier).toBe("shared");
    expect(updatedA.result?.structuredContent?.currency).toBe("PKR");

    // Populate KV cache for Company A under org:<orgA>:settings
    const readA = await callMcp(sharedToken, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "get_company_settings", arguments: {} },
    });
    expect(readA.result?.structuredContent?.currency).toBe("PKR");
    const cachedA = await env.TENANT_CACHE.get(
      tenantKey({ orgId: sharedAdmin.orgId }, "settings")
    );
    expect(cachedA).toContain("PKR");

    // Company B (dedicated enterprise tier) must see 0 orders and default USD settings (never PKR!)
    const ordersB = await callMcp(enterpriseToken, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 20 } },
    });
    expect(ordersB.result?.structuredContent?.totalReturned).toBe(0);

    const settingsB = await callMcp(enterpriseToken, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "get_company_settings", arguments: {} },
    });
    expect(settingsB.result?.structuredContent?.tier).toBe("dedicated");
    expect(settingsB.result?.structuredContent?.currency).toBe("USD");

    // Company B cannot create an order for Company A's customer
    const crossOrder = await callMcp(enterpriseToken, {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          customerEmail: "buyer@sharedco.example",
          items: [{ sku: "SKU-SHARED-1", quantity: 1 }],
        },
      },
    });
    expect(crossOrder.result?.isError).toBe(true);
    expect(crossOrder.result?.content?.[0]?.text).toContain("Customer not found");

    // Query with WHERE org_id REMOVED on shared DB as Company B still returns 0 rows (Forced RLS)
    await forTenant(
      env,
      { orgId: enterpriseAdmin.orgId, dbBinding: "HYPERDRIVE" },
      async (pg) => {
        const res = await pg.query<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM public.orders"
        );
        expect(res.rows[0]?.n).toBe(0);
      }
    );
  });

  it("handles invite -> accept -> member role block -> remove_member immediate 403 -> demoted admin immediate 403", async () => {
    // 1. Admin invites colleague as "member"
    const invRes = await callMcp(sharedToken, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "invite_member",
        arguments: {
          email: "colleague@distributora.example",
          role: "member",
        },
      },
    });
    expect(invRes.result?.isError).not.toBe(true);
    const invitationId = invRes.result?.structuredContent
      ?.invitationId as string;
    expect(invitationId).toBeTruthy();

    // 2. Wrong user (Enterprise Admin) trying to accept colleague's invite gets 403
    const wrongAccept = await exports.default.fetch(
      `${BASE_URL}/api/accept-invite`,
      {
        method: "POST",
        headers: {
          Host: "127.0.0.1:8787",
          Origin: BASE_URL,
          Cookie: enterpriseAdmin.cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ invitationId }),
      }
    );
    expect(wrongAccept.status).toBe(403);

    // 3. Invited colleague accepts on /api/accept-invite (now belongs to 2 companies!)
    const rightAccept = await exports.default.fetch(
      `${BASE_URL}/api/accept-invite`,
      {
        method: "POST",
        headers: {
          Host: "127.0.0.1:8787",
          Origin: BASE_URL,
          Cookie: colleague.cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ invitationId }),
      }
    );
    expect(rightAccept.status).toBe(200);

    // 4. Colleague connects via OAuth and chooses Company A in /select-org
    const colleagueTokenForA = await obtainAccessToken(
      colleague.cookie,
      clientInfo.clientId,
      clientInfo.redirectUri,
      sharedAdmin.orgId
    );

    // 5. Colleague (role=member) can list_my_companies, but is blocked from update_company_settings
    const myCos = await callMcp(colleagueTokenForA, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "list_my_companies", arguments: {} },
    });
    const companies = myCos.result?.structuredContent?.companies as Array<{
      organizationId: string;
    }>;
    expect(companies.length).toBe(2);

    const memberUpdate = await callMcp(colleagueTokenForA, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "update_company_settings",
        arguments: {
          currency: "EUR",
          fiscalYearStartMonth: 1,
          highValueThreshold: 100,
        },
      },
    });
    expect(memberUpdate.result?.isError).toBe(true);
    expect(memberUpdate.result?.content?.[0]?.text).toContain("403 Forbidden");

    // 6. Admin removes colleague -> colleague's VERY NEXT CALL with the same unexpired token gets HTTP 403!
    const remRes = await callMcp(sharedToken, {
      jsonrpc: "2.0",
      id: 23,
      method: "tools/call",
      params: {
        name: "remove_member",
        arguments: { email: "colleague@distributora.example" },
      },
    });
    expect(remRes.result?.isError).not.toBe(true);

    const afterRemove = await callMcpRaw(colleagueTokenForA, {
      jsonrpc: "2.0",
      id: 24,
      method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 5 } },
    });
    expect(afterRemove.status).toBe(403);

    // 7. Demote Enterprise Admin to "member" in D1 -> their next admin tool call returns 403 immediately!
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?"
    )
      .bind(enterpriseAdmin.orgId, enterpriseAdmin.userId)
      .run();

    const demotedCall = await callMcp(enterpriseToken, {
      jsonrpc: "2.0",
      id: 25,
      method: "tools/call",
      params: {
        name: "update_company_settings",
        arguments: {
          currency: "GBP",
          fiscalYearStartMonth: 4,
          highValueThreshold: 2000,
        },
      },
    });
    expect(demotedCall.result?.isError).toBe(true);
    expect(demotedCall.result?.content?.[0]?.text).toContain("403 Forbidden");
  });
});
