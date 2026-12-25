import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { forTenant } from "../src/db";
import worker from "../src/index";
import {
  createImportRecord,
  getImportStatusFromDb,
  type ImportQueueMessage,
} from "../src/imports";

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
        client_name: "Step 12 Queue Test Client",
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

  const verifier = "queue-test-pkce-verifier-" + crypto.randomUUID();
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

function makeFakeBatch(
  queueName: string,
  bodies: ImportQueueMessage[],
): {
  batch: MessageBatch<ImportQueueMessage>;
  acked: number[];
  retried: number[];
} {
  const acked: number[] = [];
  const retried: number[] = [];
  const messages = bodies.map((body, idx) => ({
    id: `msg-${idx}`,
    timestamp: new Date(),
    body,
    attempts: 1,
    ack: () => {
      acked.push(idx);
    },
    retry: () => {
      retried.push(idx);
    },
  }));
  const batch = {
    queue: queueName,
    messages,
    ackAll: () => {
      for (let i = 0; i < bodies.length; i++) acked.push(i);
    },
    retryAll: () => {
      for (let i = 0; i < bodies.length; i++) retried.push(i);
    },
  } as unknown as MessageBatch<ImportQueueMessage>;
  return { batch, acked, retried };
}

describe("Step 12 Background Bulk Imports with Cloudflare Queues", () => {
  const runId = crypto.randomUUID().slice(0, 8);
  let orgA = "";
  let userA = "";
  let tokenA = "";
  let orgB = "";
  let tokenB = "";
  let revokableOrg = "";
  let revokableUser = "";

  beforeAll(async () => {
    await runD1Sql(authMigrationSql);
    await runD1Sql(tenantsMigrationSql);

    const a = await signUpAndGetOrg(
      "Queue Tester A",
      `queue-a-${runId}@example.com`,
      "StrongPass123!",
    );
    const b = await signUpAndGetOrg(
      "Queue Tester B",
      `queue-b-${runId}@example.com`,
      "StrongPass123!",
    );
    const rev = await signUpAndGetOrg(
      "Queue Revokable User",
      `queue-rev-${runId}@example.com`,
      "StrongPass123!",
    );

    orgA = a.orgId;
    userA = a.userId;
    tokenA = await issueAccessToken(a.cookie);
    orgB = b.orgId;
    tokenB = await issueAccessToken(b.cookie);
    revokableOrg = rev.orgId;
    revokableUser = rev.userId;

    for (const orgId of [orgA, revokableOrg]) {
      await forTenant(env, { orgId, dbBinding: "HYPERDRIVE" }, async (client) => {
        await client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ($1, $2, 'Queue Buyer', $3, 'Karachi')`,
          [orgId, `cust-q-${runId}`, `qbuyer-${runId}@example.com`],
        );
        await client.query(
          `INSERT INTO public.categories (org_id, category_id, name, manager_name)
           VALUES ($1, $2, 'Grains', 'Zain')`,
          [orgId, `cat-q-${runId}`],
        );
        await client.query(
          `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
           VALUES ($1, $2, $3, 'Queue Rice', $4, 20.00)`,
          [orgId, `prod-q-${runId}`, `SKU-Q-${runId}`, `cat-q-${runId}`],
        );
      });
    }
  });

  afterAll(async () => {
    for (const orgId of [orgA, orgB, revokableOrg]) {
      if (!orgId) continue;
      await forTenant(env, { orgId, dbBinding: "HYPERDRIVE" }, async (client) => {
        await client.query(`DELETE FROM public.imports WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.order_items WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.orders WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.products WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.categories WHERE org_id = $1`, [orgId]);
        await client.query(`DELETE FROM public.customers WHERE org_id = $1`, [orgId]);
      });
    }
  });

  it("processes valid rows, records per-row errors, isolates tenants, and is 100% idempotent on duplicate delivery", async () => {
    const importId = `imp-idemp-${runId}`;
    await forTenant(env, { orgId: orgA, dbBinding: "HYPERDRIVE" }, (client) =>
      createImportRecord(client, orgA, importId, userA, 4),
    );

    const msg: ImportQueueMessage = {
      kind: "order_import_batch",
      importId,
      envelope: { orgId: orgA, userId: userA, requestId: `req-${runId}` },
      rows: [
        {
          rowNumber: 1,
          customerEmail: `qbuyer-${runId}@example.com`,
          sku: `SKU-Q-${runId}`,
          quantityRaw: "2",
          orderDate: "2026-12-20",
          statusRaw: "paid",
        },
        {
          rowNumber: 2,
          customerEmail: `qbuyer-${runId}@example.com`,
          sku: `SKU-Q-${runId}`,
          quantityRaw: "3",
          orderDate: "not-a-date",
          statusRaw: "paid",
        },
        {
          rowNumber: 3,
          customerEmail: `qbuyer-${runId}@example.com`,
          sku: "SKU-DOES-NOT-EXIST",
          quantityRaw: "1",
          orderDate: "2026-12-20",
          statusRaw: "pending",
        },
        {
          rowNumber: 4,
          customerEmail: `qbuyer-${runId}@example.com`,
          sku: `SKU-Q-${runId}`,
          quantityRaw: "4",
          orderDate: "2026-12-21",
          statusRaw: "pending",
        },
      ],
    };

    // First delivery
    const first = makeFakeBatch("learn-mcp-step-12-order-imports", [msg]);
    await worker.queue(first.batch, env);
    expect(first.acked).toEqual([0]);
    expect(first.retried).toEqual([]);

    // Second delivery of the EXACT same batch (at-least-once simulation)
    const second = makeFakeBatch("learn-mcp-step-12-order-imports", [msg]);
    await worker.queue(second.batch, env);
    expect(second.acked).toEqual([0]);

    // Verify Neon has EXACTLY 2 orders (zero duplicates from duplicate delivery!)
    const orderCount = await forTenant(
      env,
      { orgId: orgA, dbBinding: "HYPERDRIVE" },
      async (client) => {
        const res = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM public.orders WHERE org_id = $1`,
          [orgA],
        );
        return res.rows[0]?.cnt ?? 0;
      },
    );
    expect(orderCount).toBe(2);

    // Check get_import_status as Company A
    const statusA = await callTool(tokenA, "get_import_status", { importId });
    expect(statusA.result?.isError).not.toBe(true);
    const summary = statusA.result?.structuredContent as {
      status: string;
      succeededRows: number;
      failedRows: number;
      isFinished: boolean;
      failureSamples: Array<{ rowNumber: number; reason: string }>;
    };
    expect(summary.status).toBe("completed");
    expect(summary.succeededRows).toBe(2);
    expect(summary.failedRows).toBe(2);
    expect(summary.isFinished).toBe(true);
    expect(summary.failureSamples.map((f) => f.rowNumber)).toEqual([2, 3]);

    // Company B MUST NOT be able to view Company A's import status
    const statusB = await callTool(tokenB, "get_import_status", { importId });
    expect(statusB.result?.isError).toBe(true);
  });

  it("refuses remaining batches when the user is removed from the company mid-import", async () => {
    const importId = `imp-rev-${runId}`;
    await forTenant(env, { orgId: revokableOrg, dbBinding: "HYPERDRIVE" }, (client) =>
      createImportRecord(client, revokableOrg, importId, revokableUser, 2),
    );

    const batch1: ImportQueueMessage = {
      kind: "order_import_batch",
      importId,
      envelope: { orgId: revokableOrg, userId: revokableUser, requestId: `req-r1-${runId}` },
      rows: [
        {
          rowNumber: 1,
          customerEmail: `qbuyer-${runId}@example.com`,
          sku: `SKU-Q-${runId}`,
          quantityRaw: "1",
          orderDate: "2026-12-20",
          statusRaw: "paid",
        },
      ],
    };
    const batch2: ImportQueueMessage = {
      kind: "order_import_batch",
      importId,
      envelope: { orgId: revokableOrg, userId: revokableUser, requestId: `req-r2-${runId}` },
      rows: [
        {
          rowNumber: 2,
          customerEmail: `qbuyer-${runId}@example.com`,
          sku: `SKU-Q-${runId}`,
          quantityRaw: "5",
          orderDate: "2026-12-21",
          statusRaw: "paid",
        },
      ],
    };

    // Batch 1 succeeds while user is still a member
    const run1 = makeFakeBatch("learn-mcp-step-12-order-imports", [batch1]);
    await worker.queue(run1.batch, env);
    expect(run1.acked).toEqual([0]);

    // Remove the user from the company in D1 MID-IMPORT!
    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE organizationId = ? AND userId = ?",
    )
      .bind(revokableOrg, revokableUser)
      .run();

    // Batch 2 arrives after removal -> must be REFUSED and NOT write row 2!
    const run2 = makeFakeBatch("learn-mcp-step-12-order-imports", [batch2]);
    await worker.queue(run2.batch, env);
    expect(run2.acked).toEqual([0]);

    const statusAfter = await forTenant(
      env,
      { orgId: revokableOrg, dbBinding: "HYPERDRIVE" },
      (client) =>
        getImportStatusFromDb(client, revokableOrg, importId, revokableUser, true),
    );
    expect(statusAfter?.status).toBe("refused");
    expect(statusAfter?.succeededRows).toBe(1);
    expect(statusAfter?.refusedReason).toContain("no longer an active member");
  });

  it("marks exhausted DLQ messages failed so imports finish instead of hanging forever", async () => {
    const importId = `imp-dlq-${runId}`;
    await forTenant(env, { orgId: orgA, dbBinding: "HYPERDRIVE" }, (client) =>
      createImportRecord(client, orgA, importId, userA, 1),
    );

    const dlqMsg: ImportQueueMessage = {
      kind: "order_import_batch",
      importId,
      envelope: { orgId: orgA, userId: userA, requestId: `req-dlq-${runId}` },
      rows: [
        {
          rowNumber: 1,
          customerEmail: `qbuyer-${runId}@example.com`,
          sku: `SKU-Q-${runId}`,
          quantityRaw: "1",
          orderDate: "2026-12-22",
          statusRaw: "paid",
        },
      ],
    };

    const dlqRun = makeFakeBatch("learn-mcp-step-12-order-imports-dlq", [dlqMsg]);
    await worker.queue(dlqRun.batch, env);
    expect(dlqRun.acked).toEqual([0]);

    const statusRes = await callTool(tokenA, "get_import_status", { importId });
    const summary = statusRes.result?.structuredContent as {
      status: string;
      failedRows: number;
      isFinished: boolean;
      failureSamples: Array<{ rowNumber: number; reason: string }>;
    };
    expect(summary.status).toBe("completed");
    expect(summary.failedRows).toBe(1);
    expect(summary.isFinished).toBe(true);
    expect(summary.failureSamples[0]?.reason).toContain("dead-letter queue");
  });
});
