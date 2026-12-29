import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { forTenant } from "../src/db";
import { getUserStateStub, WRITE_RATE_LIMIT_MAX } from "../src/user-state";

const BASE_URL = "http://127.0.0.1:8787";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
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
        client_name: "Step 11 DO Test Client",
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

  const verifier = "do-test-pkce-verifier-" + crypto.randomUUID();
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

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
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
      method: "tools/call",
      params: { name, arguments: args },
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

describe("Step 11 UserState Durable Object (draft orders + exact per-user rate limit)", () => {
  const runId = crypto.randomUUID().slice(0, 8);
  let draftOrgId = "";
  let draftToken = "";
  let rateLimitToken = "";

  beforeAll(async () => {
    await runD1Sql(authMigrationSql);
    await runD1Sql(tenantsMigrationSql);

    // Separate test users so draft tests and rate-limit tests never share one UserState object
    const draftUser = await signUpAndGetOrg(
      "Draft Tester",
      `draft-${runId}@example.com`,
      "StrongPass123!",
    );
    const rateUser = await signUpAndGetOrg(
      "Rate Limit Tester",
      `rate-${runId}@example.com`,
      "StrongPass123!",
    );

    draftOrgId = draftUser.orgId;
    draftToken = await issueAccessToken(draftUser.cookie);
    rateLimitToken = await issueAccessToken(rateUser.cookie);

    await forTenant(env, { orgId: draftOrgId, dbBinding: "HYPERDRIVE" }, async (client) => {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, 'Draft Buyer', $3, 'Karachi')`,
        [draftOrgId, `cust-do-${runId}`, `buyer-${runId}@example.com`],
      );
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, manager_name)
         VALUES ($1, $2, 'Grains', 'Zain')`,
        [draftOrgId, `cat-do-${runId}`],
      );
      await client.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
         VALUES ($1, $2, $3, 'Basmati 10kg', $4, 24.00)`,
        [draftOrgId, `prod-do-${runId}`, `SKU-DO-${runId}`, `cat-do-${runId}`],
      );
    });
  });

  afterAll(async () => {
    if (!draftOrgId) return;
    await forTenant(env, { orgId: draftOrgId, dbBinding: "HYPERDRIVE" }, async (client) => {
      await client.query(`DELETE FROM public.order_items WHERE org_id = $1`, [draftOrgId]);
      await client.query(`DELETE FROM public.orders WHERE org_id = $1`, [draftOrgId]);
      await client.query(`DELETE FROM public.products WHERE org_id = $1`, [draftOrgId]);
      await client.query(`DELETE FROM public.categories WHERE org_id = $1`, [draftOrgId]);
      await client.query(`DELETE FROM public.customers WHERE org_id = $1`, [draftOrgId]);
    });
  });

  it("isolates two users with the exact same userId in different companies into separate Durable Objects", async () => {
    const sharedUserId = `same-user-${runId}`;
    const stubA = getUserStateStub(env, { orgId: `org-a-${runId}`, userId: sharedUserId });
    const stubB = getUserStateStub(env, { orgId: `org-b-${runId}`, userId: sharedUserId });

    await stubA.addToDraft({
      customerEmail: "secret-a@example.com",
      items: [{ sku: "SKU-SECRET-A", quantity: 5 }],
    });

    const draftA = await stubA.getDraft();
    const draftB = await stubB.getDraft();

    expect(draftA?.customerEmail).toBe("secret-a@example.com");
    expect(draftA?.items).toEqual([{ sku: "SKU-SECRET-A", quantity: 5 }]);
    expect(draftB).toBeNull();

    await stubA.clearDraft();
  });

  it("builds a draft across multiple tool calls, submits it to Neon, and clears the draft after save", async () => {
    const add1 = await callTool(draftToken, "add_to_draft", {
      customerEmail: `buyer-${runId}@example.com`,
      items: [{ sku: `SKU-DO-${runId}`, quantity: 2 }],
    });
    expect(add1.result?.isError).not.toBe(true);

    // Second call merges quantity for the same SKU (2 + 3 = 5)
    const add2 = await callTool(draftToken, "add_to_draft", {
      status: "paid",
      items: [{ sku: `SKU-DO-${runId}`, quantity: 3 }],
    });
    expect(add2.result?.isError).not.toBe(true);

    const view = await callTool(draftToken, "view_draft", {});
    const viewed = view.result?.structuredContent as {
      hasDraft: boolean;
      draft: { customerEmail: string; status: string; items: Array<{ sku: string; quantity: number }> };
    };
    expect(viewed.hasDraft).toBe(true);
    expect(viewed.draft.customerEmail).toBe(`buyer-${runId}@example.com`);
    expect(viewed.draft.status).toBe("paid");
    expect(viewed.draft.items).toEqual([{ sku: `SKU-DO-${runId}`, quantity: 5 }]);

    // Submit writes to Neon (5 * $24.00 = $120.00) and clears the draft
    const submitted = await callTool(draftToken, "submit_draft", {});
    expect(submitted.result?.isError).not.toBe(true);
    const created = submitted.result?.structuredContent as {
      order: { orderCode: string; orderTotal: number };
    };
    expect(created.order.orderCode).toBeTruthy();
    expect(created.order.orderTotal).toBe(120);

    // Draft must be empty after successful submit
    const viewAfter = await callTool(draftToken, "view_draft", {});
    const viewedAfter = viewAfter.result?.structuredContent as { hasDraft: boolean; draft: null };
    expect(viewedAfter.hasDraft).toBe(false);
    expect(viewedAfter.draft).toBeNull();
  });

  it("enforces the exact 20/min write rate limit under 25 truly simultaneous Promise.all calls", async () => {
    const stub = getUserStateStub(env, {
      orgId: `org-rate-${runId}`,
      userId: `user-rate-${runId}`,
    });

    const decisions = await Promise.all(
      Array.from({ length: WRITE_RATE_LIMIT_MAX + 5 }, () => stub.checkWriteRateLimit()),
    );

    const allowedCount = decisions.filter((d) => d.allowed).length;
    const blocked = decisions.filter((d) => !d.allowed);

    expect(allowedCount).toBe(WRITE_RATE_LIMIT_MAX);
    expect(blocked.length).toBe(5);
    for (const b of blocked) {
      expect(b.retryAfterSeconds).toBeGreaterThan(0);
    }

    // Also verify the MCP tool layer returns a clear, recoverable error after 20 write calls
    const mcpResults = await Promise.all(
      Array.from({ length: WRITE_RATE_LIMIT_MAX + 2 }, () =>
        callTool(rateLimitToken, "clear_draft", {}),
      ),
    );
    const rateErrors = mcpResults.filter((r) => r.result?.isError === true);
    expect(rateErrors.length).toBe(2);
    const errText = rateErrors[0]?.result?.content?.[0]?.text ?? "";
    expect(errText).toContain("Rate limit exceeded");
    expect(errText).toContain("second(s)");
  });
});
