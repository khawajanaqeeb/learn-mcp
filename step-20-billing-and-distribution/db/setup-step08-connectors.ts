import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");

function readDevVar(name: string): string | null {
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) {
    return fromEnv.replace(/^psql\s+/i, "").replace(/^['"]|['"]$/g, "").trim();
  }
  const devVarsPath = path.join(STEP_ROOT, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return null;
  for (const rawLine of fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    if (line.slice(0, eq).trim() === name) {
      const val = line
        .slice(eq + 1)
        .trim()
        .replace(/^psql\s+/i, "")
        .replace(/^['"]|['"]$/g, "")
        .trim();
      if (val) return val;
    }
  }
  return null;
}

function writeDevVar(name: string, value: string): void {
  const devVarsPath = path.join(STEP_ROOT, ".dev.vars");
  let content = fs.existsSync(devVarsPath)
    ? fs.readFileSync(devVarsPath, "utf8")
    : "";
  const line = `${name}=${value}`;
  const regex = new RegExp(`^${name}=.*$`, "m");
  if (regex.test(content)) {
    content = content.replace(regex, line);
  } else {
    content = content.trimEnd() + "\n" + line + "\n";
  }
  fs.writeFileSync(devVarsPath, content, "utf8");
}

async function setupOne(opts: {
  label: string;
  ownerVar: string;
  connectorVar: string;
  hyperdriveName: string;
  hyperdriveBinding: string;
  createHyperdrive: boolean;
}) {
  const ownerRaw = readDevVar(opts.ownerVar);
  if (!ownerRaw) {
    throw new Error(`${opts.ownerVar} is not set in .dev.vars or env.`);
  }
  const ownerUrl = new URL(ownerRaw);
  const password = crypto.randomBytes(24).toString("base64url");

  const client = new Client({ connectionString: ownerUrl.toString() });
  client.on("error", (err) => console.error(`[${opts.label}] PG error:`, err.message));
  await client.connect();
  try {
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
      throw new Error(`[${opts.label}] Unsafe role: ${JSON.stringify(role)}`);
    }

    const connectorUrl = new URL(ownerUrl.toString());
    connectorUrl.username = "stockroom_connector";
    connectorUrl.password = password;

    // Verify fail-closed on company_settings & orders
    const conn = new Client({ connectionString: connectorUrl.toString() });
    conn.on("error", (err) => console.error(`[${opts.label}] conn error:`, err.message));
    await conn.connect();
    try {
      const r1 = await conn.query<{ n: number }>(
        "SELECT COUNT(*)::int AS n FROM public.orders"
      );
      const r2 = await conn.query<{ n: number }>(
        "SELECT COUNT(*)::int AS n FROM public.company_settings"
      );
      if (r1.rows[0]?.n !== 0 || r2.rows[0]?.n !== 0) {
        throw new Error(`[${opts.label}] Did not fail closed!`);
      }
    } finally {
      await conn.end().catch(() => {});
    }

    writeDevVar(opts.connectorVar, connectorUrl.toString());
    console.log(
      `[${opts.label}] Verified stockroom_connector (rolbypassrls=false, fail-closed=OK) and saved ${opts.connectorVar} to .dev.vars.`
    );

    if (opts.createHyperdrive) {
      const hdUrl = new URL(connectorUrl.toString());
      hdUrl.hostname = hdUrl.hostname.replace("-pooler.", ".");
      hdUrl.searchParams.delete("channel_binding");

      console.log(
        `[${opts.label}] Creating Hyperdrive config ${opts.hyperdriveName} (caching disabled)...`
      );
      const res = spawnSync(
        process.platform === "win32" ? "npx.cmd" : "npx",
        [
          "wrangler",
          "hyperdrive",
          "create",
          opts.hyperdriveName,
          `--connection-string=${hdUrl.toString()}`,
          "--caching-disabled=true",
          `--binding=${opts.hyperdriveBinding}`,
        ],
        {
          cwd: STEP_ROOT,
          stdio: "inherit",
          shell: process.platform === "win32",
        }
      );
      if (res.status !== 0) {
        throw new Error(`wrangler hyperdrive create failed for ${opts.hyperdriveName}`);
      }
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const createHyperdrive = process.argv.includes("--create-hyperdrive");

  await setupOne({
    label: "shared",
    ownerVar: "DATABASE_URL",
    connectorVar: "CONNECTOR_DATABASE_URL",
    hyperdriveName: "learn-mcp-step-08-shared",
    hyperdriveBinding: "HYPERDRIVE",
    createHyperdrive,
  });

  const sharedHost = new URL(readDevVar("DATABASE_URL")!).hostname;
  const entUrl = readDevVar("ENTERPRISE_DATABASE_URL");
  const entHost = entUrl ? new URL(entUrl).hostname : "";

  if (entUrl && entHost !== sharedHost) {
    await setupOne({
      label: "enterprise",
      ownerVar: "ENTERPRISE_DATABASE_URL",
      connectorVar: "ENTERPRISE_CONNECTOR_DATABASE_URL",
      hyperdriveName: "learn-mcp-step-08-enterprise",
      hyperdriveBinding: "HYPERDRIVE_ENTERPRISE",
      createHyperdrive,
    });
  } else if (entUrl) {
    const sharedConn = readDevVar("CONNECTOR_DATABASE_URL")!;
    writeDevVar("ENTERPRISE_CONNECTOR_DATABASE_URL", sharedConn);
    console.log(
      "[enterprise] Shares host with DATABASE_URL; reused CONNECTOR_DATABASE_URL so password stays in sync."
    );
  }
}

main().catch((err) => {
  console.error("setup-step07-connectors failed:", err);
  process.exit(1);
});
