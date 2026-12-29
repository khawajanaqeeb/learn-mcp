import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import evalPrompts from "../evals/prompts.json";
import { deliverEventToSubscriber } from "../src/event-handlers";
import {
  buildStructuredToolLog,
  resolveTraceId,
  sanitizeSpanAttributes,
  withSpan,
} from "../src/observability";
import { validateTokenClaims } from "../src/security";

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
        client_name: "Step 17 CI Integration Client",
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

  const verifier = "ci-pkce-verifier-" + crypto.randomUUID();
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

describe("Step 17: Unit Tests — Observability, Spans & Eval Dataset", () => {
  it("builds PII-free structured tool logs and strips sensitive span attributes", async () => {
    const entry = buildStructuredToolLog({
      tool: "list_orders",
      tenant: { orgId: "org-1", userId: "usr-1", requestId: "req-1234" },
      durationMs: 42.7,
      outcome: "ok",
    });
    expect(entry.kind).toBe("mcp.tool.call");
    expect(entry.tool).toBe("list_orders");
    expect(entry.durationMs).toBe(43);

    const sanitized = sanitizeSpanAttributes({
      dbBinding: "HYPERDRIVE",
      email: "secret@customer.pk",
      token: "Bearer abc",
      webhookSecret: "whsec_1234",
      rowCount: 5,
    });
    expect(sanitized).toEqual({ dbBinding: "HYPERDRIVE", rowCount: 5 });

    const validTrace = resolveTraceId(
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    );
    expect(validTrace).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(resolveTraceId(null)).toMatch(/^[0-9a-f]{32}$/);

    const value = await withSpan(
      "unit.test.span",
      { traceId: validTrace, orgId: "org-1" },
      async () => "done",
    );
    expect(value).toBe("done");
  });

  it("validates 30 unique eval prompts covering read-only and write/admin workflows", () => {
    expect(evalPrompts.length).toBe(30);
    const uniqueIds = new Set(evalPrompts.map((p) => p.id));
    expect(uniqueIds.size).toBe(30);
    expect(evalPrompts.some((p) => p.expectedWidget === "ui://stockroom/sales-chart.html")).toBe(true);
    expect(evalPrompts.some((p) => p.expectedWidget === "ui://stockroom/orders-table.html")).toBe(true);
  });
});

describe("Step 17: MCP Integration & Cross-Tenant Isolation Tests (Workers Runtime)", () => {
  let orgA = "";
  let userA = "";
  let tokenA = "";

  let orgB = "";
  let userB = "";
  let tokenB = "";

  beforeAll(async () => {
    await runD1Sql(authMigrationSql);
    await runD1Sql(tenantsMigrationSql);

    const a = await signUpAndGetOrg(
      "CI User A",
      `ci-a-${crypto.randomUUID().slice(0, 6)}@example.com`,
      "TestPass1234!",
    );
    orgA = a.orgId;
    userA = a.userId;
    tokenA = await issueAccessToken(a.cookie);

    const b = await signUpAndGetOrg(
      "CI User B",
      `ci-b-${crypto.randomUUID().slice(0, 6)}@example.com`,
      "TestPass1234!",
    );
    orgB = b.orgId;
    userB = b.userId;
    tokenB = await issueAccessToken(b.cookie);
  }, 30_000);

  it("serves full tools/list over MCP and enforces OAuth audience checks", async () => {
    const toolsRes = await callMcpRpc(tokenA, "tools/list", {});
    const toolNames = (toolsRes.result?.tools ?? []).map((t) => t.name);

    // Every expected tool from our 30 eval prompts must exist on the live server!
    for (const c of evalPrompts) {
      expect(
        toolNames,
        `Eval case ${c.id} expects tool "${c.expectedTool}" to be registered`,
      ).toContain(c.expectedTool);
    }

    // Wrong audience token refused
    const badAud = validateTokenClaims(
      {
        iss: BASE_URL,
        aud: "https://other-service.example.com",
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      BASE_URL,
      `${BASE_URL}/mcp`,
    );
    expect(badAud.ok).toBe(false);
    expect(badAud.status).toBe(401);
  });

  it("isolates Durable Object drafts, D1 company rosters, and event deliveries across tenants", async () => {
    // Company A creates a draft order in its UserState Durable Object
    const addRes = await callMcpRpc(tokenA, "tools/call", {
      name: "add_to_draft",
      arguments: {
        customerEmail: "ali@karachifoods.pk",
        items: [{ sku: "SKU-RICE-10", quantity: 3 }],
      },
    });
    expect(addRes.result?.isError).not.toBe(true);

    // Company B calls view_draft -> MUST see no draft
    const viewB = await callMcpRpc(tokenB, "tools/call", {
      name: "view_draft",
      arguments: {},
    });
    expect(viewB.result?.structuredContent?.hasDraft).toBe(false);

    // Company A's member roster NEVER includes Company B's user
    const membersA = await callMcpRpc(tokenA, "tools/call", {
      name: "list_company_members",
      arguments: {},
    });
    const listA = (membersA.result?.structuredContent?.members ?? []) as Array<{
      userId: string;
    }>;
    expect(listA.some((m) => m.userId === userA)).toBe(true);
    expect(listA.some((m) => m.userId === userB)).toBe(false);

    // Company A event MUST NOT deliver to Company B subscriber
    const crossDelivery = await deliverEventToSubscriber(env, orgB, userB, {
      eventId: "evt_ci_cross_1",
      eventType: "order.created",
      occurredAt: new Date().toISOString(),
      tenant: { orgId: orgA, tier: "shared" },
      payload: {
        orderId: "ord-a",
        orderCode: "ORD-2026-A",
        orderTotal: 100,
        customerName: "Company A Customer",
        status: "paid",
        orderDate: "2026-12-26",
      },
    });
    expect(crossDelivery.delivered).toBe(false);
  });
});
