import { AsyncLocalStorage } from "node:async_hooks";
import type { JWTPayload } from "jose";
import { resolveEffectiveScopes } from "./security";

export type CompanyRole = "admin" | "member" | "owner";
export type TenantTier = "shared" | "dedicated";
export type TenantDbBinding = "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: CompanyRole;
  tier: TenantTier;
  dbBinding: TenantDbBinding;
  scopes: string[];
  requestId: string;
}

/**
 * Carried with every asynchronous queue message, Workflow run, MCP Task, and
 * Event (Steps 12-15). Consumers MUST re-verify current membership & role in
 * D1 before performing any write.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

const tenantContextStorage = new AsyncLocalStorage<TenantContext>();

export function runWithTenantContext<T>(
  ctx: TenantContext,
  fn: () => Promise<T>
): Promise<T> {
  return tenantContextStorage.run(ctx, fn);
}

export function getTenantContext(): TenantContext {
  const ctx = tenantContextStorage.getStore();
  if (!ctx) {
    throw new Error("Missing verified tenant context for this request.");
  }
  return ctx;
}

export function isAdminRole(role: CompanyRole): boolean {
  return role === "admin" || role === "owner";
}

/**
 * Resolves the verified tenant context ONCE per request:
 * - `userId` comes strictly from the verified JWT's `sub` claim.
 * - `orgId` comes strictly from the verified JWT's `org_id` claim (never tool input).
 * - Active membership and current `role` are checked live in D1 `member` on
 *   EVERY request, so removed members and demoted admins lose access on their
 *   very next call even before their JWT expires.
 * - `tier` and `dbBinding` come from `tenant_routing` (defaulting safely to
 *   `shared` / `HYPERDRIVE`).
 */
export async function resolveTenantContext(
  db: D1Database,
  claims: JWTPayload
): Promise<TenantContext | null> {
  const userId = typeof claims.sub === "string" ? claims.sub.trim() : "";
  const orgId = typeof claims.org_id === "string" ? claims.org_id.trim() : "";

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

  let tier: TenantTier = "shared";
  let dbBinding: TenantDbBinding = "HYPERDRIVE";

  try {
    const routing = await db
      .prepare(
        "SELECT tier, db_binding FROM tenant_routing WHERE org_id = ? LIMIT 1"
      )
      .bind(orgId)
      .first<{ tier: string; db_binding: string }>();

    if (
      routing?.tier === "dedicated" &&
      routing.db_binding === "HYPERDRIVE_ENTERPRISE"
    ) {
      tier = "dedicated";
      dbBinding = "HYPERDRIVE_ENTERPRISE";
    }
  } catch {
    // If tenant_routing doesn't have an entry yet, fall back safely to shared tier.
  }

  return {
    orgId,
    userId,
    role,
    tier,
    dbBinding,
    scopes: resolveEffectiveScopes(claims, role),
    requestId: crypto.randomUUID(),
  };
}

/**
 * Builds a tenant-scoped Workers KV key: `org:<orgId>:<part1>:<part2>...`
 * Rejects empty or unsafe segments so two companies can never collide.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!ctx.orgId || ctx.orgId.includes(":")) {
    throw new Error("Invalid orgId in tenant context.");
  }
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key segment.");
  }
  const cleanParts = parts.map((p) => {
    const trimmed = p.trim();
    if (!trimmed || trimmed.includes("..") || /\s/.test(trimmed)) {
      throw new Error(`Invalid tenantKey segment: "${p}"`);
    }
    return trimmed;
  });
  return `org:${ctx.orgId}:${cleanParts.join(":")}`;
}

/**
 * Builds a tenant-scoped Durable Object name (used from Step 11 onward):
 * - scope "user" (default): `org:<orgId>:user:<userId>`
 * - scope "company": `org:<orgId>`
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "company" = "user"
): string {
  if (!ctx.orgId || ctx.orgId.includes(":")) {
    throw new Error("Invalid orgId in tenant context.");
  }
  if (scope === "company") {
    return `org:${ctx.orgId}`;
  }
  if (!ctx.userId || ctx.userId.includes(":")) {
    throw new Error("Invalid userId in tenant context.");
  }
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * Builds a TenantEnvelope for background Queues, Workflows, Tasks, and Events.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">
): TenantEnvelope {
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId: ctx.requestId,
  };
}
