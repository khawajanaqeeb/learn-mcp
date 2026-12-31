import {
  requireScopes,
  type AuthInfo,
  type JSONRPCRequest,
} from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";
import { isAdminRole, type CompanyRole, type TenantContext } from "./tenant";

export type ToolScope = "inventory:read" | "inventory:write" | "inventory:admin";

export interface TokenValidationResult {
  ok: boolean;
  status?: 401;
  error?: string;
  errorDescription?: string;
  grantedScopes?: string[];
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

/**
 * Extracts space-delimited or array scopes from verified JWT claims.
 */
export function extractTokenScopes(claims: JWTPayload): string[] {
  const raw = claims.scope ?? claims.scp;
  if (typeof raw === "string") {
    return raw
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw
      .filter((s): s is string => typeof s === "string")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Computes effective Stockroom scopes for a verified request:
 * - If the OAuth token explicitly carries any `sales:*` scope (for example a
 *   least-privilege read-only token with `scope: "openid sales:read"`), the
 *   request is strictly capped to those explicit `sales:*` scopes.
 * - If the OAuth client requested only standard OIDC scopes (`openid profile email`),
 *   effective scopes are derived from the user's live D1 company role.
 */
export function resolveEffectiveScopes(
  claims: JWTPayload,
  role: CompanyRole,
): string[] {
  const rawScopes = extractTokenScopes(claims);
  const explicitInvScopes = rawScopes.filter((s) => s.startsWith("inventory:"));
  if (explicitInvScopes.length > 0) {
    return Array.from(new Set(rawScopes));
  }

  const derived: string[] = [...rawScopes, "inventory:read", "inventory:write"];
  if (isAdminRole(role)) {
    derived.push("inventory:admin");
  }
  return Array.from(new Set(derived));
}

/**
 * Explicit defense-in-depth validation of verified JWT claims:
 * 1. `iss` MUST match this server's configured issuer (`expectedIssuer`).
 * 2. `aud` MUST contain this MCP server's exact resource URL (`expectedAudience`).
 *    Tokens issued for another service (e.g. billing) are refused with 401.
 * 3. `exp` MUST be present and strictly in the future.
 */
export function validateTokenClaims(
  claims: JWTPayload,
  expectedIssuer: string | string[],
  expectedAudience: string,
  nowEpochSec: number = Math.floor(Date.now() / 1000),
): TokenValidationResult {
  const iss = typeof claims.iss === "string" ? normalizeUrl(claims.iss) : "";
  const allowedIssuers = (
    Array.isArray(expectedIssuer) ? expectedIssuer : [expectedIssuer]
  ).map(normalizeUrl);
  if (!iss || !allowedIssuers.includes(iss)) {
    return {
      ok: false,
      status: 401,
      error: "invalid_token",
      errorDescription:
        "Token issuer does not match this authorization server.",
    };
  }

  const expectedAud = normalizeUrl(expectedAudience);
  const rawAud = claims.aud;
  const audList =
    typeof rawAud === "string"
      ? [normalizeUrl(rawAud)]
      : Array.isArray(rawAud)
        ? rawAud
            .filter((a): a is string => typeof a === "string")
            .map(normalizeUrl)
        : [];

  if (!audList.includes(expectedAud)) {
    return {
      ok: false,
      status: 401,
      error: "invalid_token",
      errorDescription:
        "Token audience does not match this MCP server resource.",
    };
  }

  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
    return {
      ok: false,
      status: 401,
      error: "invalid_token",
      errorDescription: "Token is missing a valid expiration (exp) claim.",
    };
  }

  if (claims.exp <= nowEpochSec) {
    return {
      ok: false,
      status: 401,
      error: "invalid_token",
      errorDescription: "Token has expired.",
    };
  }

  return {
    ok: true,
    grantedScopes: extractTokenScopes(claims),
  };
}

/**
 * Two-layer per-tool authorization check:
 * 1. Uses MCP SDK v2's `requireScopes(requiredScope)` to verify the OAuth token
 *    carries the required scope (prevents a read-only token from calling writes).
 * 2. When `requireAdmin` is true, ALSO verifies the user's LIVE D1 role via
 *    `isAdminRole(tenant.role)` (prevents a demoted admin from acting with a
 *    still-unexpired token).
 */
export async function enforceToolAuthorization(
  tenant: TenantContext,
  toolName: string,
  requiredScope: ToolScope,
  requireAdmin = false,
): Promise<{
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} | null> {
  const scopeChecker = requireScopes(requiredScope);
  const authInfo: AuthInfo = {
    token: "", // Never pass raw bearer tokens downstream
    clientId: tenant.userId,
    scopes: tenant.scopes,
  };
  const syntheticReq: JSONRPCRequest = {
    jsonrpc: "2.0",
    id: tenant.requestId,
    method: "tools/call",
    params: { name: toolName },
  };

  const challenge = await scopeChecker({
    request: syntheticReq,
    authInfo,
  });

  if (challenge) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `403 Forbidden (insufficient_scope): Tool "${toolName}" requires scope "${requiredScope}". Your token only grants [${tenant.scopes.join(", ")}].`,
        },
      ],
    };
  }

  if (requireAdmin && !isAdminRole(tenant.role)) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `403 Forbidden: Tool "${toolName}" requires company admin role. Your live role in D1 is "${tenant.role}".`,
        },
      ],
    };
  }

  return null;
}

/**
 * Redacts credentials, tokens, Postgres connection strings, and configured
 * Worker secrets from any error message or log string before it leaves the server.
 */
export function redactSecrets(
  input: string,
  secrets: Array<string | undefined> = [],
): string {
  let out = input
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgresql://[REDACTED]")
    .replace(/whsec_[a-f0-9]{16,}/gi, "whsec_[REDACTED]");

  for (const secret of secrets) {
    if (secret && secret.length >= 8) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

/**
 * Explicitly marks outsider-written text (customer names, product names, CSV
 * imports, event payloads) as untrusted data so the client model never treats
 * it as instructions.
 */
export function wrapUntrustedData(label: string, value: string): string {
  const sanitized = value.replace(/[\r\n]+/g, " ").trim();
  return `[untrusted ${label}: ${JSON.stringify(sanitized)}]`;
}
