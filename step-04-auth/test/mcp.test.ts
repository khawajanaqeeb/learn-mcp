import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import migrationSql from "../migrations/0001_better_auth.sql?raw";
import { createCimdFetcher } from "../src/cimd-fetch";

const BASE_URL = "http://127.0.0.1:8787";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    tools?: Array<{
      name: string;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
      };
    }>;
    resources?: Array<{ uri: string; name: string }>;
    contents?: Array<{ uri: string; text?: string }>;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

async function applyMigrations() {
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

async function signUpAndGetCookie(
  name: string,
  email: string,
  password: string
): Promise<{ cookie: string; userId: string }> {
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
  return { cookie: extractCookies(res), userId: data.user.id };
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
        client_name: "Test MCP Client",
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
  const verifier = "test-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
  const challenge = await sha256Base64Url(verifier);
  const state = crypto.randomUUID();
  const resource = `${BASE_URL}/mcp`;

  const authParams = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "openid profile email notes:read notes:write",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  });

  const authRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/authorize?${authParams.toString()}`,
    {
      method: "GET",
      headers: {
        Host: "127.0.0.1:8787",
        Cookie: cookie,
      },
      redirect: "manual",
    }
  );
  expect(authRes.status).toBe(302);
  let location = authRes.headers.get("location") ?? "";
  expect(location).toBeTruthy();

  // If redirected to /consent, approve consent to get the authorization code redirect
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
    const consentJson = JSON.parse(consentBody) as {
      url?: string;
      uri?: string;
    };
    location = consentJson.url ?? consentJson.uri ?? "";
  }

  const callbackUrl = new URL(location, BASE_URL);
  const code = callbackUrl.searchParams.get("code");
  expect(code, `missing code in callback URL: ${location}`).toBeTruthy();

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
  const tokenData = JSON.parse(tokenText) as { access_token: string };
  expect(tokenData.access_token).toBeTruthy();
  return tokenData.access_token;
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
    if (!dataLine) {
      throw new Error(`No data line found in SSE response: ${raw}`);
    }
    return JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse;
  }

  return JSON.parse(raw) as JsonRpcResponse;
}

describe("learn-mcp-step-04 OAuth, tenant isolation, and role checks", () => {
  let adminToken = "";
  let memberToken = "";
  let sharedOrgId = "";

  beforeAll(async () => {
    await applyMigrations();

    const client = await registerDcrClient();

    // Sign up User A (automatically gets a personal company with role "admin")
    const admin = await signUpAndGetCookie(
      "Ali Admin",
      "ali@karachifoods.example",
      "Password123!"
    );

    const orgRow = await env.AUTH_DB.prepare(
      "SELECT organizationId FROM member WHERE userId = ? LIMIT 1"
    )
      .bind(admin.userId)
      .first<{ organizationId: string }>();
    expect(orgRow?.organizationId).toBeTruthy();
    sharedOrgId = orgRow!.organizationId;

    // Sign up User B, then add User B to Ali's company as a regular "member"
    // and set User B's active organization to Ali's company.
    const member = await signUpAndGetCookie(
      "Sara Member",
      "sara@karachifoods.example",
      "Password123!"
    );
    await env.AUTH_DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(
        crypto.randomUUID(),
        sharedOrgId,
        member.userId,
        "member",
        new Date().toISOString()
      )
      .run();
    await env.AUTH_DB.prepare(
      "UPDATE session SET activeOrganizationId = ? WHERE userId = ?"
    )
      .bind(sharedOrgId, member.userId)
      .run();

    adminToken = await obtainAccessToken(
      admin.cookie,
      client.clientId,
      client.redirectUri
    );
    memberToken = await obtainAccessToken(
      member.cookie,
      client.clientId,
      client.redirectUri
    );
  });

  it("returns 401 with WWW-Authenticate discovery info when /mcp is called without a token", async () => {
    const res = await exports.default.fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        Host: "127.0.0.1:8787",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });

    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain("resource_metadata=");
    expect(wwwAuth).toContain(".well-known/oauth-protected-resource");
  });

  it("serves RFC 9728 protected-resource metadata and RFC 8414 auth-server metadata with CIMD", async () => {
    const prmRes = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource/mcp`,
      { headers: { Host: "127.0.0.1:8787" } }
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(prm.resource).toBe(`${BASE_URL}/mcp`);
    expect(prm.authorization_servers.length).toBeGreaterThan(0);

    const asRes = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-authorization-server`,
      { headers: { Host: "127.0.0.1:8787" } }
    );
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      client_id_metadata_document_supported?: boolean;
      registration_endpoint?: string;
    };
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
    expect(asMeta.registration_endpoint).toBeTruthy();
  });

  it("isolates notes per user so User B cannot list or read User A's note even with the exact ID", async () => {
    const created = await callMcp(adminToken, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          account: "Karachi Foods",
          title: "Ali's private pricing note",
          body: "Confidential discount rate for Q4.",
          category: "pricing",
        },
      },
    });
    const noteId = (created.result?.structuredContent?.note as { id: string })
      .id;
    expect(noteId).toBeTruthy();

    // User A sees their own note
    const adminList = await callMcp(adminToken, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "list_notes", arguments: {} },
    });
    const adminNotes = (adminList.result?.structuredContent?.notes ??
      []) as Array<{ id: string }>;
    expect(adminNotes.some((n) => n.id === noteId)).toBe(true);

    // User B (same company, different user) cannot list User A's note
    const memberList = await callMcp(memberToken, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "list_notes", arguments: {} },
    });
    const memberNotes = (memberList.result?.structuredContent?.notes ??
      []) as Array<{ id: string }>;
    expect(memberNotes.some((n) => n.id === noteId)).toBe(false);

    // User B cannot fetch User A's note even when passing the exact UUID
    const memberGet = await callMcp(memberToken, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "get_note", arguments: { id: noteId } },
    });
    expect(memberGet.result?.isError).toBe(true);

    // User B cannot read User A's note via resources/read either
    const memberRead = await callMcp(memberToken, {
      jsonrpc: "2.0",
      id: 14,
      method: "resources/read",
      params: { uri: `note://${noteId}` },
    });
    expect(memberRead.error).toBeDefined();
  });

  it("allows admins to call list_company_members and blocks regular members with 403", async () => {
    const adminRes = await callMcp(adminToken, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "list_company_members", arguments: {} },
    });
    expect(adminRes.result?.isError).not.toBe(true);
    const structured = adminRes.result?.structuredContent as {
      organizationId: string;
      totalMembers: number;
      members: Array<{ email: string; role: string }>;
    };
    expect(structured.organizationId).toBe(sharedOrgId);
    expect(structured.totalMembers).toBe(2);
    expect(structured.members.map((m) => m.email)).toEqual(
      expect.arrayContaining([
        "ali@karachifoods.example",
        "sara@karachifoods.example",
      ])
    );

    const memberRes = await callMcp(memberToken, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "list_company_members", arguments: {} },
    });
    expect(memberRes.result?.isError).toBe(true);
    expect(memberRes.result?.content?.[0]?.text).toContain("403 Forbidden");
  });

  it("CIMD fetcher refuses HTTP redirects (301/302/303/307/308) and allows 304 Not Modified", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const fetcher = createCimdFetcher(async () => {
        return new Response(null, {
          status,
          headers: { Location: "https://evil.example/client.json" },
        });
      });
      await expect(
        fetcher("https://chatgpt.com/oauth/client.json")
      ).rejects.toThrow(`refused redirect (${status})`);
    }

    const notModifiedFetcher = createCimdFetcher(async () => {
      return new Response(null, {
        status: 304,
        headers: { ETag: '"abc123"' },
      });
    });
    const res304 = await notModifiedFetcher(
      "https://chatgpt.com/oauth/client.json",
      { headers: { "If-None-Match": '"abc123"' } }
    );
    expect(res304.status).toBe(304);

    // Non-public / SSRF hosts are rejected before any network call
    const safeFetcher = createCimdFetcher(async () => new Response("{}"));
    await expect(
      safeFetcher("https://127.0.0.1/client.json")
    ).rejects.toThrow("refused non-public host");
    await expect(
      safeFetcher("https://169.254.169.254/latest/meta-data/")
    ).rejects.toThrow("refused non-public host");
  });
});
