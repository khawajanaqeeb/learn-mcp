/**
 * Fast post-deploy smoke test for staging or production MCP servers.
 * Usage: tsx scripts/smoke-check.ts <base-url>
 */
async function main() {
  const baseUrl = (process.argv[2] ?? "").replace(/\/+$/, "");
  if (!baseUrl) {
    console.error("Usage: tsx scripts/smoke-check.ts <base-url>");
    process.exit(1);
  }

  // 1. Check /health
  const healthRes = await fetch(`${baseUrl}/health`);
  if (!healthRes.ok) {
    throw new Error(`GET ${baseUrl}/health failed with HTTP ${healthRes.status}`);
  }
  const health = await healthRes.json();
  console.log("[PASS] /health:", JSON.stringify(health));

  // 2. Check OAuth 2.1 authorization server metadata
  const metaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
  if (!metaRes.ok) {
    throw new Error(`OAuth metadata failed with HTTP ${metaRes.status}`);
  }
  console.log("[PASS] /.well-known/oauth-authorization-server: 200");

  // 3. Confirm /mcp refuses unauthenticated requests with 401 + WWW-Authenticate
  const mcpRes = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  if (mcpRes.status !== 401) {
    throw new Error(`Expected 401 on unauthenticated /mcp, got HTTP ${mcpRes.status}`);
  }
  const wwwAuth = mcpRes.headers.get("www-authenticate") ?? "";
  if (!wwwAuth.toLowerCase().includes("bearer")) {
    throw new Error(`Expected WWW-Authenticate Bearer challenge, got: "${wwwAuth}"`);
  }
  console.log("[PASS] Unauthenticated /mcp refused with 401 + WWW-Authenticate");
}

main().catch((err) => {
  console.error("[SMOKE CHECK FAILED]", err);
  process.exit(1);
});
