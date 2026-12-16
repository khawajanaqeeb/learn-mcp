import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.join(__dirname, "migrations");

function readVar(name: string): string | null {
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) {
    return fromEnv.replace(/^psql\s+/i, "").replace(/^['"]|['"]$/g, "").trim();
  }

  const devVarsPath = path.join(STEP_ROOT, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return null;
  const content = fs.readFileSync(devVarsPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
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

async function migrateOneDatabase(
  label: string,
  connectionString: string
): Promise<void> {
  console.log(`\n=== Migrating ${label} ===`);
  const client = new Client({ connectionString });
  client.on("error", (err) => console.error(`[${label}] PG error:`, err.message));
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const appliedRes = await client.query<{ filename: string }>(
      "SELECT filename FROM public.schema_migrations ORDER BY filename ASC"
    );
    const applied = new Set(appliedRes.rows.map((r) => r.filename));
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    let count = 0;
    for (const filename of files) {
      if (applied.has(filename)) {
        console.log(`  [skip]  ${filename}`);
        continue;
      }
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), "utf8");
      console.log(`  [apply] ${filename} ...`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1)",
          [filename]
        );
        await client.query("COMMIT");
        count++;
        console.log(`  [done]  ${filename}`);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }

    console.log(
      count === 0
        ? `[${label}] Up to date.`
        : `[${label}] Applied ${count} migration(s).`
    );
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const targets: Array<{ label: string; url: string }> = [];
  const shared = readVar("DATABASE_URL");
  if (shared) targets.push({ label: "shared (DATABASE_URL)", url: shared });

  const enterprise = readVar("ENTERPRISE_DATABASE_URL");
  if (enterprise) {
    targets.push({
      label: "enterprise (ENTERPRISE_DATABASE_URL)",
      url: enterprise,
    });
  }

  if (targets.length === 0) {
    throw new Error(
      "Set DATABASE_URL (and optionally ENTERPRISE_DATABASE_URL) in .dev.vars or env."
    );
  }

  for (const target of targets) {
    await migrateOneDatabase(target.label, target.url);
  }
  console.log(`\nFinished migrating ${targets.length} tenant database(s).`);
}

main().catch((err) => {
  console.error("db:migrate:all failed:", err);
  process.exit(1);
});
