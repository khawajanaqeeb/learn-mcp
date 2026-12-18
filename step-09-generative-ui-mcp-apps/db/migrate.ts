import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.join(__dirname, "migrations");

/**
 * Loads DATABASE_URL from process.env, or falls back to the git-ignored
 * `.dev.vars` file in this step folder for local runs.
 */
export function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL && process.env.DATABASE_URL.trim().length > 0) {
    return process.env.DATABASE_URL.trim();
  }

  const devVarsPath = path.join(STEP_ROOT, ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const val = line
        .slice(eq + 1)
        .trim()
        .replace(/^['"]|['"]$/g, "");
      if (key === "DATABASE_URL" && val.length > 0) {
        return val;
      }
    }
  }

  throw new Error(
    "DATABASE_URL is not set. Add DATABASE_URL=... to .dev.vars (or pass DATABASE_URL in your environment)."
  );
}

async function runMigrations(): Promise<void> {
  const connectionString = resolveDatabaseUrl();
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err.message);
  });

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

    if (!fs.existsSync(MIGRATIONS_DIR)) {
      console.log("No db/migrations/ directory found.");
      return;
    }

    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    if (files.length === 0) {
      console.log("Connected to Neon Postgres! No .sql migrations to apply yet.");
      return;
    }

    let count = 0;
    for (const filename of files) {
      if (applied.has(filename)) {
        console.log(`  [skip]  ${filename} (already applied)`);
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
        await client.query("ROLLBACK");
        throw err;
      }
    }

    console.log(
      count === 0
        ? "Database is up to date."
        : `Applied ${count} migration(s) successfully.`
    );
  } finally {
    await client.end().catch(() => {});
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename)
) {
  runMigrations().catch((err) => {
    console.error("Migration failed:", err);
    process.exit(1);
  });
}
