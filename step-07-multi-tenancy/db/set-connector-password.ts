import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { resolveDatabaseUrl } from "./migrate";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");

/**
 * Sets a strong random password on `stockroom_connector` in the target Neon
 * branch (from DATABASE_URL), verifies `rolbypassrls = false`, and optionally
 * writes `CONNECTOR_DATABASE_URL` into `.dev.vars` (git-ignored) without ever
 * printing the password to stdout.
 */
async function main() {
  const writeDevVars = process.argv.includes("--write-dev-vars");
  const createHyperdrive = process.argv.includes("--create-hyperdrive");
  const ownerUrl = new URL(
    resolveDatabaseUrl()
      .trim()
      .replace(/^psql\s+/i, "")
      .replace(/^['"]|['"]$/g, "")
      .trim()
  );

  const password = crypto.randomBytes(24).toString("base64url");
  const client = new Client({ connectionString: ownerUrl.toString() });
  client.on("error", (err) => console.error("Postgres error:", err.message));

  await client.connect();
  try {
    // Safe literal escaping for ALTER ROLE PASSWORD
    const escaped = password.replace(/'/g, "''");
    await client.query(
      `ALTER ROLE stockroom_connector WITH PASSWORD '${escaped}'`
    );

    const roleCheck = await client.query<{
      rolname: string;
      rolbypassrls: boolean;
      rolsuper: boolean;
    }>(
      "SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'stockroom_connector'"
    );
    const role = roleCheck.rows[0];
    if (!role || role.rolbypassrls || role.rolsuper) {
      throw new Error(
        `Unsafe connector role state: ${JSON.stringify(role)}`
      );
    }

    const connectorUrl = new URL(ownerUrl.toString());
    connectorUrl.username = "stockroom_connector";
    connectorUrl.password = password;

    // Verify the connector role can actually log in and fails closed without tenant_id
    const connClient = new Client({ connectionString: connectorUrl.toString() });
    connClient.on("error", (err) =>
      console.error("Connector client error:", err.message)
    );
    await connClient.connect();
    try {
      const check = await connClient.query<{ n: number }>(
        "SELECT COUNT(*)::int AS n FROM public.orders"
      );
      if (check.rows[0]?.n !== 0) {
        throw new Error(
          `Expected fail-closed 0 rows without app.tenant_id, got ${check.rows[0]?.n}`
        );
      }
    } finally {
      await connClient.end().catch(() => {});
    }

    if (writeDevVars) {
      const devVarsPath = path.join(STEP_ROOT, ".dev.vars");
      let content = fs.existsSync(devVarsPath)
        ? fs.readFileSync(devVarsPath, "utf8")
        : "";
      const line = `CONNECTOR_DATABASE_URL=${connectorUrl.toString()}`;
      if (/^CONNECTOR_DATABASE_URL=.*$/m.test(content)) {
        content = content.replace(/^CONNECTOR_DATABASE_URL=.*$/m, line);
      } else {
        content = content.trimEnd() + "\n" + line + "\n";
      }
      fs.writeFileSync(devVarsPath, content, "utf8");
      console.log(
        "Updated .dev.vars with CONNECTOR_DATABASE_URL (password kept secret)."
      );
    }

    console.log(
      `Verified stockroom_connector: rolbypassrls=${role.rolbypassrls}, rolsuper=${role.rolsuper}, fail-closed=OK`
    );

    if (createHyperdrive) {
      // Hyperdrive IS the connection pooler; use Neon's direct (non-pooler) hostname
      const hyperdriveUrl = new URL(connectorUrl.toString());
      hyperdriveUrl.hostname = hyperdriveUrl.hostname.replace("-pooler.", ".");
      hyperdriveUrl.searchParams.delete("channel_binding");

      console.log(
        "Creating Cloudflare Hyperdrive config `learn-mcp-step-06-db` (caching disabled)..."
      );
      const res = spawnSync(
        process.platform === "win32" ? "npx.cmd" : "npx",
        [
          "wrangler",
          "hyperdrive",
          "create",
          "learn-mcp-step-06-db",
          `--connection-string=${hyperdriveUrl.toString()}`,
          "--caching-disabled=true",
          "--binding=HYPERDRIVE",
        ],
        {
          cwd: STEP_ROOT,
          stdio: "inherit",
          shell: process.platform === "win32",
        }
      );
      if (res.status !== 0) {
        throw new Error(
          `wrangler hyperdrive create exited with code ${res.status}`
        );
      }
    }
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("Setup connector role failed:", err);
  process.exit(1);
});
