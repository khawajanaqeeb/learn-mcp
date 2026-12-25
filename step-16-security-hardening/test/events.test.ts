import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { forTenant } from "../src/db";
import {
  deliverEventToSubscriber,
  deliverQueuedEvent,
} from "../src/event-handlers";
import {
  deliverWebhookEvent,
  validateWebhookUrl,
  verifyWebhookSignature,
  type EventQueueMessage,
  type StockroomEventEnvelope,
} from "../src/events";
import { getUserStateStub } from "../src/user-state";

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
        client_name: "Step 15 Events Test Client",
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

  const verifier = "events-test-pkce-verifier-" + crypto.randomUUID();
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

describe("Step 15: MCP Events — Outbox, Isolation, Deduplication & SSRF Protection", () => {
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
      "Events User A",
      `events-a-${crypto.randomUUID().slice(0, 6)}@example.com`,
      "TestPass1234!",
    );
    orgA = a.orgId;
    userA = a.userId;
    tokenA = await issueAccessToken(a.cookie);

    const b = await signUpAndGetOrg(
      "Events User B",
      `events-b-${crypto.randomUUID().slice(0, 6)}@example.com`,
      "TestPass1234!",
    );
    orgB = b.orgId;
    userB = b.userId;
    tokenB = await issueAccessToken(b.cookie);

    // Seed Company A with 1 customer, 1 category, 1 product, and threshold = $100
    await forTenant(env, orgA, async (client) => {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, 'cust-evt-1', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi')
         ON CONFLICT DO NOTHING`,
        [orgA],
      );
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, manager_name)
         VALUES ($1, 'cat-evt-1', 'Grains', 'Tariq')
         ON CONFLICT DO NOTHING`,
        [orgA],
      );
      await client.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
         VALUES ($1, 'prod-evt-1', 'SKU-EVT-RICE', 'Basmati Rice 10kg', 'cat-evt-1', 60.00)
         ON CONFLICT DO NOTHING`,
        [orgA],
      );
      await client.query(
        `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, high_value_threshold)
         VALUES ($1, 'USD', 1, 100.00)
         ON CONFLICT (org_id) DO UPDATE SET high_value_threshold = 100.00`,
        [orgA],
      );
    });
  }, 30_000);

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

  it("blocks SSRF webhook URLs (http, localhost, private IPs, metadata, redirects) and verifies HMAC signatures", async () => {
    const blockedUrls = [
      "http://hooks.example.com/events",
      "https://localhost/hook",
      "https://sub.localhost/hook",
      "https://127.0.0.1/hook",
      "https://10.0.0.1/hook",
      "https://172.16.5.4/hook",
      "https://192.168.1.50/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
      "https://service.internal/hook",
      "https://intranet/hook",
    ];
    for (const bad of blockedUrls) {
      const check = validateWebhookUrl(bad);
      expect(check.ok, `Expected SSRF URL to be blocked: ${bad}`).toBe(false);
    }

    const okCheck = validateWebhookUrl("https://hooks.example.com/stockroom");
    expect(okCheck.ok).toBe(true);

    // Tool-level rejection of SSRF URL
    const toolRes = await callMcpTool(tokenA, "subscribe_events", {
      eventTypes: ["order.created"],
      webhookUrl: "http://127.0.0.1/steal",
    });
    expect(toolRes.result?.isError).toBe(true);

    // Redirect refusal + HMAC verification on deliverWebhookEvent
    const envelope: StockroomEventEnvelope = {
      eventId: "evt_sig_test_1",
      eventType: "order.created",
      occurredAt: new Date().toISOString(),
      tenant: { orgId: orgA, tier: "shared" },
      payload: {
        orderId: "ord-1",
        orderCode: "ORD-2026-SIG1",
        orderTotal: 120,
        customerName: "Karachi Foods",
        status: "paid",
        orderDate: "2026-12-25",
      },
    };

    const redirectFetch: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data" },
      });

    const redirectResult = await deliverWebhookEvent(
      "https://hooks.example.com/stockroom",
      "whsec_test_secret",
      envelope,
      redirectFetch,
    );
    expect(redirectResult.ok).toBe(false);
    expect(redirectResult.error).toContain("redirect");

    let capturedBody = "";
    let capturedSig = "";
    const okFetch: typeof fetch = async (_input, init) => {
      capturedBody = String(init?.body ?? "");
      const headers = new Headers(init?.headers);
      capturedSig = headers.get("X-Stockroom-Signature") ?? "";
      expect(init?.redirect).toBe("manual");
      return new Response("ok", { status: 200 });
    };

    const okResult = await deliverWebhookEvent(
      "https://hooks.example.com/stockroom",
      "whsec_test_secret",
      envelope,
      okFetch,
    );
    expect(okResult.ok).toBe(true);
    expect(
      await verifyWebhookSignature("whsec_test_secret", capturedBody, capturedSig),
    ).toBe(true);
  });

  it("emits order.created + single sales.threshold_reached per month and enforces strict cross-tenant isolation", async () => {
    // Both Company A and Company B subscribe (poll mode first so background queue doesn't hit fake DNS)
    const subA = await callMcpTool(tokenA, "subscribe_events", {
      eventTypes: ["order.created", "sales.threshold_reached"],
    });
    expect(subA.result?.isError).not.toBe(true);

    const subB = await callMcpTool(tokenB, "subscribe_events", {
      eventTypes: ["order.created", "sales.threshold_reached"],
    });
    expect(subB.result?.isError).not.toBe(true);

    // Company A creates first paid order ($120 >= $100 threshold)
    const order1 = await callMcpTool(tokenA, "create_order", {
      customerEmail: "ali@karachifoods.pk",
      orderDate: "2026-12-10",
      status: "paid",
      items: [{ sku: "SKU-EVT-RICE", quantity: 2 }],
    });
    expect(order1.result?.isError).not.toBe(true);

    // Company A creates second paid order in the SAME month ($60)
    const order2 = await callMcpTool(tokenA, "create_order", {
      customerEmail: "ali@karachifoods.pk",
      orderDate: "2026-12-15",
      status: "paid",
      items: [{ sku: "SKU-EVT-RICE", quantity: 1 }],
    });
    expect(order2.result?.isError).not.toBe(true);

    // Company A sees 2 order.created events and ONLY 1 sales.threshold_reached event
    const eventsA = await callMcpTool(tokenA, "list_recent_events", { limit: 20 });
    const listA = (eventsA.result?.structuredContent?.events ?? []) as Array<{
      eventId: string;
      eventType: string;
      payload: Record<string, unknown>;
    }>;

    const orderEvents = listA.filter((e) => e.eventType === "order.created");
    const thresholdEvents = listA.filter(
      (e) => e.eventType === "sales.threshold_reached",
    );
    expect(orderEvents.length).toBe(2);
    expect(thresholdEvents.length).toBe(1);

    // Verify order.created payload carries small IDs/totals and NEVER customer email
    expect(orderEvents[0]?.payload.customerName).toBe("Karachi Foods");
    expect(orderEvents[0]?.payload.customerEmail).toBeUndefined();

    // Company B MUST see 0 events (Forced RLS cross-tenant isolation)
    const eventsB = await callMcpTool(tokenB, "list_recent_events", { limit: 20 });
    const listB = (eventsB.result?.structuredContent?.events ?? []) as unknown[];
    expect(listB.length).toBe(0);

    // Now register distinct webhooks for Company A and Company B and verify
    // queue fan-out for a Company A event ONLY hits Company A's webhook, never Company B's
    await callMcpTool(tokenA, "subscribe_events", {
      eventTypes: ["order.created", "sales.threshold_reached"],
      webhookUrl: "https://hooks.company-a.example.com/events",
    });
    await callMcpTool(tokenB, "subscribe_events", {
      eventTypes: ["order.created", "sales.threshold_reached"],
      webhookUrl: "https://hooks.company-b.example.com/events",
    });

    const deliveredUrls: string[] = [];
    const spyFetch: typeof fetch = async (input) => {
      deliveredUrls.push(String(input));
      return new Response("ok", { status: 200 });
    };

    const fanoutMsg: EventQueueMessage = {
      kind: "stockroom.event",
      eventId: `evt_fanout_${crypto.randomUUID().slice(0, 8)}`,
      eventType: "order.created",
      occurredAt: new Date().toISOString(),
      orgId: orgA,
      tier: "shared",
      dbBinding: "HYPERDRIVE",
      createdByUserId: userA,
      payload: orderEvents[0]!.payload as unknown as EventQueueMessage["payload"],
    };

    const fanout = await deliverQueuedEvent(env, fanoutMsg, spyFetch);
    expect(fanout.deliveredCount).toBe(1);
    expect(deliveredUrls).toEqual(["https://hooks.company-a.example.com/events"]);
  });

  it("ignores duplicate event deliveries by eventId and drops subscriptions for removed members", async () => {
    const deliveredUrls: string[] = [];
    const spyFetch: typeof fetch = async (input) => {
      deliveredUrls.push(String(input));
      return new Response("ok", { status: 200 });
    };

    const dupEnvelope: StockroomEventEnvelope = {
      eventId: "evt_dedup_unique_99",
      eventType: "order.created",
      occurredAt: new Date().toISOString(),
      tenant: { orgId: orgA, tier: "shared" },
      payload: {
        orderId: "ord-dup",
        orderCode: "ORD-2026-DUP99",
        orderTotal: 60,
        customerName: "Karachi Foods",
        status: "paid",
        orderDate: "2026-12-20",
      },
    };

    // First delivery succeeds
    const first = await deliverEventToSubscriber(
      env,
      orgA,
      userA,
      dupEnvelope,
      spyFetch,
    );
    expect(first.delivered).toBe(true);
    expect(first.reason).toBe("delivered_webhook");

    // Second delivery of the exact same eventId is ignored
    const second = await deliverEventToSubscriber(
      env,
      orgA,
      userA,
      dupEnvelope,
      spyFetch,
    );
    expect(second.delivered).toBe(false);
    expect(second.reason).toBe("duplicate_ignored");
    expect(deliveredUrls.length).toBe(1);

    // Now remove User B from Company B in D1 and attempt delivery -> subscription must be dropped!
    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE organizationId = ? AND userId = ?",
    )
      .bind(orgB, userB)
      .run();

    const removedEnvelope: StockroomEventEnvelope = {
      eventId: "evt_after_removal_1",
      eventType: "order.created",
      occurredAt: new Date().toISOString(),
      tenant: { orgId: orgB, tier: "shared" },
      payload: {
        orderId: "ord-rem",
        orderCode: "ORD-2026-REM1",
        orderTotal: 50,
        customerName: "Removed Test",
        status: "pending",
        orderDate: "2026-12-25",
      },
    };

    const afterRemoval = await deliverEventToSubscriber(
      env,
      orgB,
      userB,
      removedEnvelope,
      spyFetch,
    );
    expect(afterRemoval.delivered).toBe(false);
    expect(afterRemoval.reason).toBe("not_member_dropped");

    // Confirm User B's stale subscription was cleared from their Durable Object
    const subAfter = await getUserStateStub(env, {
      orgId: orgB,
      userId: userB,
    }).getEventSubscription();
    expect(subAfter).toBeNull();
  });
});
