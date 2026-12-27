import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { forTenant } from "../src/db";
import { WIDGET_HTML } from "../src/widgets/generated";
import {
  createSalesReportRecord,
  getSalesReportFromDb,
  verifyAndHandleLargeReportInput,
} from "../src/workflows";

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
        client_name: "Step 14 Tasks Test Client",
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

  const verifier = "tasks-test-pkce-verifier-" + crypto.randomUUID();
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

describe("Step 14 MCP Tasks Extension (isolation, cancel, input_required authority & TaskStatus widget)", () => {
  const runId = crypto.randomUUID().slice(0, 8);
  let orgA = "";
  let userA = "";
  let tokenA = "";
  let orgB = "";
  let tokenB = "";
  let revOrg = "";
  let revUser = "";

  beforeAll(async () => {
    await runD1Sql(authMigrationSql);
    await runD1Sql(tenantsMigrationSql);

    const a = await signUpAndGetOrg(
      "Tasks User A",
      `tasks-a-${runId}@example.com`,
      "StrongPass123!",
    );
    const b = await signUpAndGetOrg(
      "Tasks User B",
      `tasks-b-${runId}@example.com`,
      "StrongPass123!",
    );
    const rev = await signUpAndGetOrg(
      "Tasks Revoked User",
      `tasks-rev-${runId}@example.com`,
      "StrongPass123!",
    );

    orgA = a.orgId;
    userA = a.userId;
    tokenA = await issueAccessToken(a.cookie);
    orgB = b.orgId;
    tokenB = await issueAccessToken(b.cookie);
    revOrg = rev.orgId;
    revUser = rev.userId;
  });

  afterAll(async () => {
    for (const orgId of [orgA, orgB, revOrg]) {
      if (!orgId) continue;
      await forTenant(env, { orgId, dbBinding: "HYPERDRIVE" }, async (client) => {
        await client.query(`DELETE FROM public.sales_reports WHERE org_id = $1`, [orgId]);
      });
    }
  });

  it("bundles TaskStatus widget safely and links generate_sales_report to ui://stockroom/task-status.html", async () => {
    const html = WIDGET_HTML["task-status"];
    expect(html).toBeTruthy();
    expect(html).toContain("<!doctype html>");
    expect(html).not.toMatch(/<script[^>]+src=["']https?:\/\//i);
    expect(html).not.toContain("window.openai");

    const toolsRes = await mcpRequest(tokenA, "tools/list");
    const tools = (toolsRes.result?.tools ?? []) as Array<{
      name: string;
      _meta?: { ui?: { resourceUri?: string } };
    }>;
    const genTool = tools.find((t) => t.name === "generate_sales_report");
    expect(genTool?._meta?.ui?.resourceUri).toBe("ui://stockroom/task-status.html");
  });

  it("refuses foreign-company task IDs on tasks/get and tasks/cancel, and cancels tasks cleanly", async () => {
    const taskId = `rep-task-${runId}`;
    await forTenant(env, { orgId: orgA, dbBinding: "HYPERDRIVE" }, (client) =>
      createSalesReportRecord(client, orgA, taskId, userA, 2026, 12),
    );

    // Company A can read its task via tasks/get
    const getA = await mcpRequest(tokenA, "tasks/get", { taskId });
    expect(getA.error).toBeUndefined();
    expect(getA.result?.taskId).toBe(taskId);
    expect(getA.result?.status).toBe("working");

    // Company B gets identical "not found" error on tasks/get and tasks/cancel (leaks nothing!)
    const getB = await mcpRequest(tokenB, "tasks/get", { taskId });
    expect(getB.error).toBeDefined();
    expect(getB.error?.message).toContain("not found");

    const cancelB = await mcpRequest(tokenB, "tasks/cancel", { taskId });
    expect(cancelB.error).toBeDefined();
    expect(cancelB.error?.message).toContain("not found");

    // Company A cancels its own task via tasks/cancel -> marks cancelled
    const cancelA = await mcpRequest(tokenA, "tasks/cancel", { taskId });
    expect(cancelA.error).toBeUndefined();
    expect(cancelA.result?.status).toBe("cancelled");

    const afterCancel = await forTenant(
      env,
      { orgId: orgA, dbBinding: "HYPERDRIVE" },
      (client) => getSalesReportFromDb(client, orgA, taskId),
    );
    expect(afterCancel?.status).toBe("cancelled");
    expect(afterCancel?.cancelledAt).toBeTruthy();
  });

  it("cancels an input_required task instead of continuing if the starter is removed while waiting", async () => {
    const taskId = `rep-large-${runId}`;
    // 18 months (> 12) starts in status = 'input_required'
    await forTenant(env, { orgId: revOrg, dbBinding: "HYPERDRIVE" }, (client) =>
      createSalesReportRecord(client, revOrg, taskId, revUser, 2026, 18),
    );

    const before = await forTenant(
      env,
      { orgId: revOrg, dbBinding: "HYPERDRIVE" },
      (client) => getSalesReportFromDb(client, revOrg, taskId),
    );
    expect(before?.status).toBe("input_required");
    expect(before?.mcpStatus).toBe("input_required");

    // Remove the user from the company in D1 WHILE the task waits in input_required!
    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE organizationId = ? AND userId = ?",
    )
      .bind(revOrg, revUser)
      .run();

    // When confirmation arrives, live D1 authority check cancels the task!
    const outcome = await verifyAndHandleLargeReportInput(env, {
      orgId: revOrg,
      runId: taskId,
      startedByUserId: revUser,
      responderUserId: revUser,
      confirmed: true,
    });
    expect(outcome.accepted).toBe(false);
    expect(outcome.cancelledReason).toContain("no longer an active member");

    const after = await forTenant(
      env,
      { orgId: revOrg, dbBinding: "HYPERDRIVE" },
      (client) => getSalesReportFromDb(client, revOrg, taskId),
    );
    expect(after?.status).toBe("cancelled");
    expect(after?.mcpStatus).toBe("cancelled");
  });
});
