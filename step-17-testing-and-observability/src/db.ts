import { Client as NeonClient } from "@neondatabase/serverless";
import { Client as PgClient } from "pg";
import { withSpan } from "./observability";
import type { TenantContext, TenantDbBinding } from "./tenant";

export interface SqlClient {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface DbEnv {
  HYPERDRIVE?: { connectionString: string };
  HYPERDRIVE_ENTERPRISE?: { connectionString: string };
  CONNECTOR_DATABASE_URL?: string;
  ENTERPRISE_CONNECTOR_DATABASE_URL?: string;
}

function sanitizeConnectionString(raw: string): string {
  return raw
    .trim()
    .replace(/^psql\s+/i, "")
    .replace(/^['"]|['"]$/g, "")
    .trim();
}

/**
 * Tenant Router: maps a verified tenant's `dbBinding` (`HYPERDRIVE` for shared
 * tier or `HYPERDRIVE_ENTERPRISE` for dedicated enterprise tier) to the right
 * Postgres connection. No tool code ever needs to know which tier it is on.
 */
async function openRoutedConnectorClient(
  env: DbEnv,
  dbBinding: TenantDbBinding
): Promise<{
  client: SqlClient;
  close: () => Promise<void>;
}> {
  const hyperdrive =
    dbBinding === "HYPERDRIVE_ENTERPRISE"
      ? env.HYPERDRIVE_ENTERPRISE
      : env.HYPERDRIVE;

  if (hyperdrive?.connectionString) {
    const pgClient = new PgClient({
      connectionString: hyperdrive.connectionString,
    });
    pgClient.on("error", (err) => {
      console.error(`Hyperdrive (${dbBinding}) client error:`, err.message);
    });
    await pgClient.connect();
    return {
      client: pgClient as unknown as SqlClient,
      close: () => pgClient.end().catch(() => {}),
    };
  }

  const localUrl =
    dbBinding === "HYPERDRIVE_ENTERPRISE"
      ? env.ENTERPRISE_CONNECTOR_DATABASE_URL
      : env.CONNECTOR_DATABASE_URL;

  if (!localUrl) {
    throw new Error(
      `No Hyperdrive binding or local connector URL configured for ${dbBinding}.`
    );
  }

  const neonClient = new NeonClient({
    connectionString: sanitizeConnectionString(localUrl),
  });
  neonClient.on("error", (err) => {
    console.error(`Neon (${dbBinding}) client error:`, err.message);
  });
  await neonClient.connect();
  return {
    client: neonClient as unknown as SqlClient,
    close: () => neonClient.end().catch(() => {}),
  };
}

export type TenantRoutingInput =
  | string
  | Pick<TenantContext, "orgId" | "dbBinding">;

/**
 * The ONE database entry point for every MCP tool (Book Lessons 19.7 & 19.9).
 *
 * Routes shared-tier companies to `HYPERDRIVE` and enterprise companies to
 * `HYPERDRIVE_ENTERPRISE`, opens a transaction, sets `app.tenant_id` for THIS
 * transaction only (`set_config('app.tenant_id', $1, true)`), runs `fn(client)`,
 * and commits (or rolls back on error).
 */
export async function forTenant<T>(
  env: DbEnv,
  tenant: TenantRoutingInput,
  fn: (client: SqlClient) => Promise<T>
): Promise<T> {
  const orgId = typeof tenant === "string" ? tenant : tenant.orgId;
  const dbBinding: TenantDbBinding =
    typeof tenant === "string" ? "HYPERDRIVE" : tenant.dbBinding;

  if (!orgId || orgId.trim().length === 0) {
    throw new Error("Missing tenant orgId for database transaction.");
  }

  return withSpan(
    "db.forTenant",
    {
      orgId,
      attributes: { dbBinding },
    },
    async () => {
      const { client, close } = await openRoutedConnectorClient(env, dbBinding);
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        await close();
      }
    },
  );
}
