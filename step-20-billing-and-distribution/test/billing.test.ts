import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import {
  getCompanyPlanFromDb,
  signStripeWebhookPayload,
  verifyCompanyPlanForBackgroundWork,
} from "../src/billing";
import { getCompanyUsageStub } from "../src/company-usage";
import { forTenant } from "../src/db";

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
        client_name: "Step 20 Billing Test Client",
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

  const verifier = "bill-pkce-verifier-" + crypto.randomUUID();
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

async function callMcpTool(
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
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
      method: "tools/call",
      params: { name, arguments: args },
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

async function postSignedWebhook(payloadObj: Record<string, unknown>) {
  const rawBody = JSON.stringify(payloadObj);
  const sig = await signStripeWebhookPayload(env.STRIPE_WEBHOOK_SECRET, rawBody);
  const res = await exports.default.fetch(`${BASE_URL}/webhooks/stripe`, {
    method: "POST",
    headers: {
      Host: "127.0.0.1:8787",
      "Content-Type": "application/json",
      "Stripe-Signature": sig,
    },
    body: rawBody,
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

describe("Step 20: Billing Attack Tests (All 6 Required Scenarios)", () => {
  let orgA = "";
  let userA = "";
  let tokenA = "";

  let orgB = "";
  let tokenB = "";

  let recordedSessionA = "";
  const subIdA = `sub_test_${crypto.randomUUID().slice(0, 10)}`;

  beforeAll(async () => {
    await runD1Sql(authMigrationSql);
    await runD1Sql(tenantsMigrationSql);

    const a = await signUpAndGetOrg(
      "Billing Admin A",
      `bill-a-${crypto.randomUUID().slice(0, 6)}@example.com`,
      "TestPass1234!",
    );
    orgA = a.orgId;
    userA = a.userId;
    tokenA = await issueAccessToken(a.cookie);

    const b = await signUpAndGetOrg(
      "Billing Admin B",
      `bill-b-${crypto.randomUUID().slice(0, 6)}@example.com`,
      "TestPass1234!",
    );
    orgB = b.orgId;
    tokenB = await issueAccessToken(b.cookie);
  }, 60_000);

  afterAll(async () => {
    for (const orgId of [orgA, orgB]) {
      if (!orgId) continue;
      await forTenant(env, orgId, async (client) => {
        await client.query("DELETE FROM public.stripe_webhook_events WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.billing_checkout_sessions WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.company_plans WHERE org_id = $1", [orgId]);
      });
    }
  });

  it("1. refuses a non-admin member trying to upgrade the company plan (403 Forbidden)", async () => {
    // Demote User A to member
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?",
    )
      .bind(orgA, userA)
      .run();

    const denied = await callMcpTool(tokenA, "upgrade_plan", { plan: "pro" });
    expect(denied.result?.isError).toBe(true);
    expect(denied.result?.content?.[0]?.text).toContain("403 Forbidden");

    // Restore admin role and verify admin gets URL-mode elicitation + Checkout session
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'admin' WHERE organizationId = ? AND userId = ?",
    )
      .bind(orgA, userA)
      .run();

    const ok = await callMcpTool(tokenA, "upgrade_plan", { plan: "pro" });
    expect(ok.result?.isError).not.toBe(true);
    const sc = ok.result?.structuredContent as {
      status: string;
      sessionId: string;
      checkoutUrl: string;
      elicitation: { mode: string; url: string };
    };
    expect(sc.status).toBe("input_required");
    expect(sc.elicitation.mode).toBe("url");
    expect(sc.checkoutUrl).toContain("checkout.stripe.com");
    recordedSessionA = sc.sessionId;
  });

  it("2, 3 & 4. ignores spoofed metadata (cannot change Company B), deduplicates repeated events, and ignores older out-of-order events", async () => {
    // Reject bad signature first
    const badSigRes = await exports.default.fetch(`${BASE_URL}/webhooks/stripe`, {
      method: "POST",
      headers: {
        Host: "127.0.0.1:8787",
        "Content-Type": "application/json",
        "Stripe-Signature": "t=123,v1=deadbeef",
      },
      body: JSON.stringify({ id: "evt_bad_sig", type: "checkout.session.completed" }),
    });
    expect(badSigRes.status).toBe(400);

    const nowSec = Math.floor(Date.now() / 1000);
    const eventId1 = `evt_upgrade_${crypto.randomUUID().slice(0, 8)}`;

    // Attack 2: Webhook for Company A's session with spoofed metadata.org_id = orgB!
    const first = await postSignedWebhook({
      id: eventId1,
      type: "checkout.session.completed",
      created: nowSec,
      data: {
        object: {
          id: recordedSessionA,
          customer: "cus_test_a",
          subscription: subIdA,
          metadata: { org_id: orgB, plan: "team" }, // SPOOFED! Must be ignored!
        },
      },
    });
    expect(first.status).toBe(200);
    expect(first.body.action).toBe("upgraded");
    expect(first.body.orgId).toBe(orgA);
    expect(first.body.planId).toBe("pro");

    // Verify Company B is STILL on 'free'
    const planB = await forTenant(env, orgB, (c) => getCompanyPlanFromDb(c, orgB));
    expect(planB.planId).toBe("free");

    // Attack 3: Same event delivered TWICE -> ignored idempotently
    const dup = await postSignedWebhook({
      id: eventId1,
      type: "checkout.session.completed",
      created: nowSec,
      data: {
        object: {
          id: recordedSessionA,
          customer: "cus_test_a",
          subscription: subIdA,
        },
      },
    });
    expect(dup.status).toBe(200);
    expect(dup.body.action).toBe("duplicate_ignored");

    // Attack 4: Older out-of-order cancellation event (created = nowSec - 100) MUST NOT undo the newer upgrade!
    const stale = await postSignedWebhook({
      id: `evt_stale_${crypto.randomUUID().slice(0, 8)}`,
      type: "customer.subscription.deleted",
      created: nowSec - 100,
      data: {
        object: { id: subIdA },
      },
    });
    expect(stale.status).toBe(200);
    expect(stale.body.action).toBe("stale_event_ignored");

    const planAAfterStale = await forTenant(env, orgA, (c) =>
      getCompanyPlanFromDb(c, orgA),
    );
    expect(planAAfterStale.planId).toBe("pro");
    expect(planAAfterStale.status).toBe("active");
  });

  it("5. serializes 20 concurrent calls in CompanyUsage Durable Object so none exceed the limit", async () => {
    const stubA = getCompanyUsageStub(env, orgA);
    const testMonth = "2099-01";
    await stubA.resetUsage(testMonth);

    // Fire 20 simultaneous calls against a limit of 5
    const results = await Promise.all(
      Array.from({ length: 20 }, () => stubA.consumeUsage("toolCalls", 5, testMonth)),
    );
    const allowedCount = results.filter((r) => r.allowed).length;
    const refusedCount = results.filter((r) => !r.allowed).length;

    expect(allowedCount).toBe(5);
    expect(refusedCount).toBe(15);

    // Company B's usage DO is completely isolated (0 used)
    const usageB = await getCompanyUsageStub(env, orgB).getUsage(testMonth);
    expect(usageB.toolCalls).toBe(0);
  });

  it("6. stops queued background work immediately when a company's subscription is cancelled", async () => {
    const nowSec = Math.floor(Date.now() / 1000) + 10;

    // Newer cancellation webhook arrives
    const cancelRes = await postSignedWebhook({
      id: `evt_cancel_${crypto.randomUUID().slice(0, 8)}`,
      type: "customer.subscription.deleted",
      created: nowSec,
      data: {
        object: { id: subIdA },
      },
    });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.action).toBe("cancelled");
    expect(cancelRes.body.planId).toBe("free");

    // Background queue/workflow run-time check now refuses to continue
    const bgCheck = await verifyCompanyPlanForBackgroundWork(env, orgA);
    expect(bgCheck.allowed).toBe(false);
    expect(bgCheck.reason).toContain("cancelled");

    // get_my_plan reflects the downgraded free/cancelled state cleanly
    const myPlan = await callMcpTool(tokenA, "get_my_plan", {});
    expect(myPlan.result?.isError).not.toBe(true);
    expect(myPlan.result?.structuredContent?.planId).toBe("free");
    expect(myPlan.result?.structuredContent?.status).toBe("cancelled");
  });
});
