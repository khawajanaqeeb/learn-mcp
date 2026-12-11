import { Client } from "@neondatabase/serverless";

export interface DbEnv {
  DATABASE_URL: string;
}

/**
 * Runs a callback with a connected Neon Postgres Client inside Cloudflare Workers.
 *
 * - Uses `@neondatabase/serverless`'s `pg`-compatible `Client` over WebSockets
 *   (port 443), because deployed Cloudflare Workers block raw TCP port 5432
 *   without Hyperdrive (Hyperdrive is added in Step 6).
 * - Attaches an `error` listener to every Client so a dropped connection is
 *   logged instead of crashing the Worker isolate as an unhandled error.
 * - Opens and closes a fresh Client per request.
 */
export async function withDbClient<T>(
  env: DbEnv,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  if (!env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is not configured. Set it in .dev.vars locally or via `wrangler secret put DATABASE_URL`."
    );
  }

  const connectionString = env.DATABASE_URL.trim()
    .replace(/^psql\s+/i, "")
    .replace(/^['"]|['"]$/g, "")
    .trim();

  const client = new Client({
    connectionString,
  });

  client.on("error", (err) => {
    console.error("Postgres client error:", err.message);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch((err) => {
      console.error("Error closing Postgres client:", err);
    });
  }
}
