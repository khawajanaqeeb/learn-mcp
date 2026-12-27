import { forTenant, type DbEnv, type SqlClient } from "./db";
import type { TenantContext } from "./tenant";

export type AuditOutcome =
  | "ok"
  | "denied"
  | "confirmation_required"
  | "rate_limited"
  | "error";

export interface AuditLogRow extends Record<string, unknown> {
  org_id: string;
  audit_id: string;
  actor_type: "user" | "service";
  actor_id: string;
  tool_name: string;
  outcome: AuditOutcome;
  duration_ms: number;
  created_at: string;
}

/**
 * Records a structured, PII-free, secret-free audit entry in `public.audit_log`
 * under Forced RLS. Never stores raw tool arguments, tokens, or customer PII.
 */
export async function recordAuditEvent(
  env: DbEnv,
  tenant: Pick<TenantContext, "orgId" | "userId" | "dbBinding">,
  entry: {
    toolName: string;
    outcome: AuditOutcome;
    durationMs: number;
    actorType?: "user" | "service";
    actorId?: string;
  },
): Promise<void> {
  const auditId = `aud_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const actorType = entry.actorType ?? "user";
  const actorId = entry.actorId ?? tenant.userId;
  const durationMs = Math.max(0, Math.round(entry.durationMs));

  try {
    await forTenant(env, tenant, async (client) => {
      await client.query(
        `INSERT INTO public.audit_log (
           org_id, audit_id, actor_type, actor_id, tool_name, outcome, duration_ms
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          tenant.orgId,
          auditId,
          actorType,
          actorId,
          entry.toolName,
          entry.outcome,
          durationMs,
        ],
      );
    });
  } catch (err) {
    console.error(
      `Audit log write failed for ${entry.toolName}:`,
      err instanceof Error ? err.message : "unknown error",
    );
  }
}

export async function listAuditLogFromDb(
  client: SqlClient,
  limit = 25,
): Promise<AuditLogRow[]> {
  const safeLimit = Math.min(Math.max(limit, 1), 100);
  const res = await client.query<AuditLogRow>(
    `SELECT org_id, audit_id, actor_type, actor_id, tool_name, outcome,
            duration_ms, created_at::text
       FROM public.audit_log
      ORDER BY created_at DESC
      LIMIT $1`,
    [safeLimit],
  );
  return res.rows;
}
