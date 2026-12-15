import { AsyncLocalStorage } from "node:async_hooks";
import type { JWTPayload } from "jose";

export type CompanyRole = "admin" | "member" | "owner";

export interface RequestAuthContext {
  userId: string;
  orgId: string;
  role: CompanyRole;
}

const authContextStorage = new AsyncLocalStorage<RequestAuthContext>();

/**
 * Runs `fn` with the verified caller identity bound to the current async
 * execution context, so tool and resource handlers can read it without
 * storing anything in module-level memory.
 */
export function runWithAuthContext<T>(
  ctx: RequestAuthContext,
  fn: () => Promise<T>
): Promise<T> {
  return authContextStorage.run(ctx, fn);
}

/**
 * Returns the verified user ID, company (org) ID, and live role for the
 * current MCP request. Throws if called outside an authenticated request.
 */
export function getAuthContext(): RequestAuthContext {
  const ctx = authContextStorage.getStore();
  if (!ctx) {
    throw new Error("Missing authenticated request context.");
  }
  return ctx;
}

/**
 * Resolves the verified caller identity from a validated OAuth JWT access token
 * and looks up their CURRENT company role in D1 on every request.
 *
 * - `userId` comes from the verified token's `sub` claim.
 * - `orgId` comes from the verified token's `org_id` claim (never tool input).
 * - `role` is fetched live from the `member` table so demotions/removals take
 *   effect immediately instead of waiting for token expiry.
 */
export async function resolveAuthContext(
  db: D1Database,
  claims: JWTPayload
): Promise<RequestAuthContext | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";

  if (!userId || !orgId) {
    return null;
  }

  const membership = await db
    .prepare(
      "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1"
    )
    .bind(orgId, userId)
    .first<{ role: string }>();

  if (!membership) {
    return null;
  }

  const rawRole = membership.role.toLowerCase();
  const role: CompanyRole =
    rawRole === "owner" ? "owner" : rawRole === "admin" ? "admin" : "member";

  return { userId, orgId, role };
}
