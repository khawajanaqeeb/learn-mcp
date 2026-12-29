import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { forTenant } from "../src/db";
import { EMBEDDING_DIMENSIONS, embedSingle } from "../src/embed";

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
  return {
    cookie: extractCookies(res),
    userId: data.user.id,
    orgId: row!.organizationId,
  };
}

async function registerDcrClient() {
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const res = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: { Host: "127.0.0.1:8787", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Step 08 Retrieval Test Client",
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
  redirectUri: string
): Promise<string> {
  const verifier = "step08-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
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
    location =
      ((await consentRes.json()) as { url?: string }).url ?? "";
  }

  const code = new URL(location, BASE_URL).searchParams.get("code")!;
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
        resource,
      }).toString(),
    }
  );
  return ((await tokenRes.json()) as { access_token: string }).access_token;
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
    return JSON.parse(dataLine!.slice("data: ".length)) as JsonRpcResponse;
  }
  return JSON.parse(raw) as JsonRpcResponse;
}

describe("Step 08 pgvector semantic search, citations, abstention & tenant isolation", () => {
  let tokenA = "";
  let tokenB = "";
  let orgA = "";
  let orgB = "";
  let userBId = "";

  beforeAll(async () => {
    await runD1Sql(authMigrationSql);
    await runD1Sql(tenantsMigrationSql);

    const client = await registerDcrClient();
    const userA = await signUpAndGetOrg(
      "Policy Admin A",
      "policy.a@companya.example",
      "Password123!"
    );
    const userB = await signUpAndGetOrg(
      "Policy Admin B",
      "policy.b@companyb.example",
      "Password123!"
    );
    orgA = userA.orgId;
    orgB = userB.orgId;
    userBId = userB.userId;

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
      await forTenant(env, { orgId, dbBinding: "HYPERDRIVE" }, async (pg) => {
        await pg.query(
          "DELETE FROM public.policy_passages WHERE org_id = $1",
          [orgId]
        );
        await pg.query(
          "DELETE FROM public.policy_documents WHERE org_id = $1",
          [orgId]
        );
      });
    }
  });

  it("embeds text into exact 1,024-dimension finite vectors offline", async () => {
    const vec = await embedSingle("maximum wholesale discount policy", env);
    expect(vec).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(vec.every((n) => Number.isFinite(n))).toBe(true);
  });

  it("add_policy_document -> search_sales_policy cites document:line, abstains off-topic, and isolates tenants", async () => {
    // 1. Company A admin uploads a discount policy (12% max)
    const addedA = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "add_policy_document",
        arguments: {
          documentId: "discounts.md",
          title: "Company A Discounts",
          markdown: [
            "# Company A Discounts",
            "",
            "1. Sales reps at Company A may give up to a 12% maximum discount without manager approval.",
            "2. Bulk volume orders over 40 units receive a 6% volume markdown automatically.",
          ].join("\n"),
        },
      },
    });
    expect(addedA.result?.isError).not.toBe(true);
    expect(addedA.result?.structuredContent?.passageCount).toBe(2);

    // 2. Company A searches in its own words -> gets cited match discounts.md:3
    const searchA = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "search_sales_policy",
        arguments: {
          question: "What maximum discount can I grant without manager approval?",
        },
      },
    });
    expect(searchA.result?.structuredContent?.abstained).toBe(false);
    const passagesA = searchA.result?.structuredContent?.passages as Array<{
      citation: string;
      content: string;
    }>;
    expect(passagesA[0]?.citation).toBe("discounts.md:3");
    expect(passagesA[0]?.content).toContain("12%");

    // 3. Company A asks an off-topic question -> must ABSTAIN
    const offTopic = await callMcp(tokenA, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "search_sales_policy",
        arguments: {
          question: "What is the weather forecast for Tokyo next Tuesday?",
        },
      },
    });
    expect(offTopic.result?.structuredContent?.abstained).toBe(true);
    expect(offTopic.result?.structuredContent?.passages).toEqual([]);

    // 4. Tenant isolation: Company B searches for Company A's exact discount rule -> MUST abstain (0 passages)
    const searchB = await callMcp(tokenB, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "search_sales_policy",
        arguments: {
          question: "Sales reps at Company A maximum 12% discount without manager approval",
        },
      },
    });
    expect(searchB.result?.structuredContent?.abstained).toBe(true);
    expect(searchB.result?.structuredContent?.passages).toEqual([]);

    // 5. Demote Company B user to regular member -> add_policy_document returns 403 Forbidden
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?"
    )
      .bind(orgB, userBId)
      .run();

    const memberUpload = await callMcp(tokenB, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "add_policy_document",
        arguments: {
          documentId: "hack.md",
          title: "Unauthorized Policy",
          markdown: "1. Regular members should not be allowed to upload policy documents.",
        },
      },
    });
    expect(memberUpload.result?.isError).toBe(true);
    expect(memberUpload.result?.content?.[0]?.text).toContain("403 Forbidden");
  });
});
