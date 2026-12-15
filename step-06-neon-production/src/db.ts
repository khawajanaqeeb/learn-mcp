import { Client as NeonClient } from "@neondatabase/serverless";
import { Client as PgClient } from "pg";

export interface SqlClient {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface DbEnv {
  HYPERDRIVE?: { connectionString: string };
  CONNECTOR_DATABASE_URL?: string;
}

function sanitizeConnectionString(raw: string): string {
  return raw
    .trim()
    .replace(/^psql\s+/i, "")
    .replace(/^['"]|['"]$/g, "")
    .trim();
}

/**
 * Opens a Postgres client using the least-privilege `stockroom_connector` role:
 * - In production (when Hyperdrive is bound): uses `node-postgres` (`pg`) over
 *   Cloudflare Hyperdrive's pooled connection (with query caching disabled).
 * - In local Vitest (when Hyperdrive isn't bound): falls back to Neon's
 *   WebSocket client using `CONNECTOR_DATABASE_URL`.
 *
 * Always attaches an `error` listener so a dropped socket is logged instead of
 * crashing the Worker isolate.
 */
async function openConnectorClient(env: DbEnv): Promise<{
  client: SqlClient;
  close: () => Promise<void>;
}> {
  if (env.HYPERDRIVE?.connectionString) {
    const pgClient = new PgClient({
      connectionString: env.HYPERDRIVE.connectionString,
    });
    pgClient.on("error", (err) => {
      console.error("Hyperdrive Postgres client error:", err.message);
    });
    await pgClient.connect();
    return {
      client: pgClient as unknown as SqlClient,
      close: () => pgClient.end().catch(() => {}),
    };
  }

  if (!env.CONNECTOR_DATABASE_URL) {
    throw new Error(
      "Neither HYPERDRIVE binding nor CONNECTOR_DATABASE_URL is configured."
    );
  }

  const neonClient = new NeonClient({
    connectionString: sanitizeConnectionString(env.CONNECTOR_DATABASE_URL),
  });
  neonClient.on("error", (err) => {
    console.error("Neon connector client error:", err.message);
  });
  await neonClient.connect();
  return {
    client: neonClient as unknown as SqlClient,
    close: () => neonClient.end().catch(() => {}),
  };
}

/**
 * The ONE database entry point for every MCP tool (Book Lesson 19.9).
 *
 * Opens a transaction, sets `app.tenant_id` for THIS transaction only
 * (`set_config('app.tenant_id', $1, true)`), runs `fn(client)`, and commits
 * (or rolls back on error). Because `is_local = true`, a pooled Hyperdrive
 * connection can never carry one company's tenant ID into the next request.
 */
export async function forTenant<T>(
  env: DbEnv,
  orgId: string,
  fn: (client: SqlClient) => Promise<T>
): Promise<T> {
  if (!orgId || orgId.trim().length === 0) {
    throw new Error("Missing tenant orgId for database transaction.");
  }

  const { client, close } = await openConnectorClient(env);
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
}
