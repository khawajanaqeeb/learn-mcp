import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { forTenant } from "../src/db";
import { createOrder } from "../src/sales-queries";
import {
  computeYearlySalesSummary,
  createSalesReportRecord,
  getSalesReportFromDb,
  saveDraftSalesReport,
  verifyAndPublishSalesReport,
} from "../src/workflows";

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
        client_name: "Step 13 Workflow Test Client",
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

  const verifier = "wf-test-pkce-verifier-" + crypto.randomUUID();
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

describe("Step 13 Durable Sales Report Workflow (idempotency, tenant isolation & live authority)", () => {
  const runId = crypto.randomUUID().slice(0, 8);
  let orgA = "";
  let adminUserA = "";
  let tokenAdminA = "";
  let memberTokenA = "";
  let demotedAdminUserId = "";
  let orgB = "";
  let tokenB = "";

  beforeAll(async () => {
    await runD1Sql(authMigrationSql);
    await runD1Sql(tenantsMigrationSql);

    const a = await signUpAndGetOrg(
      "Workflow Admin A",
      `wf-admin-a-${runId}@example.com`,
      "StrongPass123!",
    );
    const memberA = await signUpAndGetOrg(
      "Workflow Member A",
      `wf-member-a-${runId}@example.com`,
      "StrongPass123!",
    );
    const demoted = await signUpAndGetOrg(
      "Workflow Demoted Admin",
      `wf-demoted-${runId}@example.com`,
      "StrongPass123!",
    );
    const b = await signUpAndGetOrg(
      "Workflow Admin B",
      `wf-admin-b-${runId}@example.com`,
      "StrongPass123!",
    );

    orgA = a.orgId;
    adminUserA = a.userId;
    demotedAdminUserId = demoted.userId;
    orgB = b.orgId;

    // Place memberA in orgA as non-admin "member"
    await env.AUTH_DB.prepare(
      "UPDATE member SET organizationId = ?, role = 'member' WHERE userId = ?",
    )
      .bind(orgA, memberA.userId)
      .run();
    await env.AUTH_DB.prepare(
      "UPDATE session SET activeOrganizationId = ? WHERE userId = ?",
    )
      .bind(orgA, memberA.userId)
      .run();

    // Place demotedAdminUserId in orgA initially as "admin"
    await env.AUTH_DB.prepare(
      "UPDATE member SET organizationId = ?, role = 'admin' WHERE userId = ?",
    )
      .bind(orgA, demotedAdminUserId)
      .run();

    tokenAdminA = await issueAccessToken(a.cookie);
    memberTokenA = await issueAccessToken(memberA.cookie);
    tokenB = await issueAccessToken(b.cookie);

    // Seed 1 paid order for 2026 in orgA ($75.00)
    await forTenant(env, { orgId: orgA, dbBinding: "HYPERDRIVE" }, async (client) => {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, 'WF Buyer', $3, 'Karachi')`,
        [orgA, `cust-wf-${runId}`, `wfbuyer-${runId}@example.com`],
      );
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, manager_name)
         VALUES ($1, $2, 'Spices', 'Zain')`,
        [orgA, `cat-wf-${runId}`],
      );
      await client.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
         VALUES ($1, $2, $3, 'WF Saffron', $4, 25.00)`,
        [orgA, `prod-wf-${runId}`, `SKU-WF-${runId}`, `cat-wf-${runId}`],
      );
      await createOrder(client, orgA, {
        customerEmail: `wfbuyer-${runId}@example.com`,
        orderDate: "2026-06-15",
        status: "paid",
        items: [{ sku: `SKU-WF-${runId}`, quantity: 3 }],
      });
    });
  });

  afterAll(async () => {
    for (const orgId of [orgA, orgB]) {
      if (!orgId) continue;
      await forTenant(env, { orgId, dbBinding: "HYPERDRIVE" }, async (client) => {
        await client.query(`DELETE FROM public.sales_reports WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.order_items WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.orders WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.products WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.categories WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.customers WHERE org_id = $1`, [orgId]);
      });
    }
  });

  it("runs report steps idempotently, isolates companies, blocks non-admin approvals, and publishes when authority holds", async () => {
    const repId = `rep-ok-${runId}`;

    await forTenant(env, { orgId: orgA, dbBinding: "HYPERDRIVE" }, async (client) => {
      await createSalesReportRecord(client, orgA, repId, adminUserA, 2026);
      const summary = await computeYearlySalesSummary(client, orgA, 2026);
      expect(summary.totalPaidOrders).toBe(1);
      expect(summary.grandTotalPaidRevenue).toBe(75);

      // Run saveDraftSalesReport TWICE to prove step retry idempotency
      await saveDraftSalesReport(client, orgA, repId, adminUserA, summary);
      await saveDraftSalesReport(client, orgA, repId, adminUserA, summary);
    });

    // Company A sees awaiting_approval with $75.00 summary
    const statusA = await callTool(tokenAdminA, "get_report_status", { runId: repId });
    expect(statusA.result?.isError).not.toBe(true);
    const bodyA = statusA.result?.structuredContent as {
      status: string;
      summary: { grandTotalPaidRevenue: number };
    };
    expect(bodyA.status).toBe("awaiting_approval");
    expect(bodyA.summary.grandTotalPaidRevenue).toBe(75);

    // Company B is refused on BOTH get_report_status and approve_report
    const statusB = await callTool(tokenB, "get_report_status", { runId: repId });
    expect(statusB.result?.isError).toBe(true);
    const approveB = await callTool(tokenB, "approve_report", { runId: repId });
    expect(approveB.result?.isError).toBe(true);

    // Non-admin member in Company A is blocked from approve_report (403 Forbidden)
    const approveMember = await callTool(memberTokenA, "approve_report", { runId: repId });
    expect(approveMember.result?.isError).toBe(true);
    expect(approveMember.result?.content?.[0]?.text).toContain("403 Forbidden");

    // Publish succeeds when approver is still an admin and starter is still a member
    const outcome = await verifyAndPublishSalesReport(env, {
      orgId: orgA,
      runId: repId,
      startedByUserId: adminUserA,
      approverUserId: adminUserA,
      approvalNote: "Looks good for year-end close",
    });
    expect(outcome.published).toBe(true);
    expect(outcome.refusedReason).toBeNull();

    const finalReport = await forTenant(
      env,
      { orgId: orgA, dbBinding: "HYPERDRIVE" },
      (client) => getSalesReportFromDb(client, orgA, repId),
    );
    expect(finalReport?.status).toBe("published");
    expect(finalReport?.publishedAt).toBeTruthy();
    expect(finalReport?.approvalNote).toBe("Looks good for year-end close");
  });

  it("refuses to publish when the approver is demoted from admin to member between approval and publish", async () => {
    const repId = `rep-demoted-${runId}`;

    await forTenant(env, { orgId: orgA, dbBinding: "HYPERDRIVE" }, async (client) => {
      await createSalesReportRecord(client, orgA, repId, adminUserA, 2026);
      const summary = await computeYearlySalesSummary(client, orgA, 2026);
      await saveDraftSalesReport(client, orgA, repId, adminUserA, summary);
    });

    // Demote the approver from admin -> member in D1 BEFORE the publish step runs!
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?",
    )
      .bind(orgA, demotedAdminUserId)
      .run();

    const outcome = await verifyAndPublishSalesReport(env, {
      orgId: orgA,
      runId: repId,
      startedByUserId: adminUserA,
      approverUserId: demotedAdminUserId,
    });
    expect(outcome.published).toBe(false);
    expect(outcome.refusedReason).toContain("no longer an admin");

    const finalReport = await forTenant(
      env,
      { orgId: orgA, dbBinding: "HYPERDRIVE" },
      (client) => getSalesReportFromDb(client, orgA, repId),
    );
    expect(finalReport?.status).toBe("refused");
    expect(finalReport?.publishedAt).toBeNull();
  });
});
