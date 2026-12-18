import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import {
  type EmbedEnv,
  embedTexts,
  splitPolicyIntoRules,
  toPgVectorLiteral,
} from "../src/embed";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");

function readVar(name: string): string | undefined {
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) {
    return fromEnv.replace(/^psql\s+/i, "").replace(/^['"]|['"]$/g, "").trim();
  }
  const devVarsPath = path.join(STEP_ROOT, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return undefined;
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
  return undefined;
}

async function embedCompanyPolicies(
  client: Client,
  orgId: string,
  policyDir: string,
  embedEnv: EmbedEnv
): Promise<number> {
  const files = fs
    .readdirSync(policyDir)
    .filter((f) => f.endsWith(".md"))
    .sort();

  let totalPassages = 0;
  for (const filename of files) {
    const markdown = fs.readFileSync(path.join(policyDir, filename), "utf8");
    const firstHeading = markdown
      .split(/\r?\n/)
      .find((l) => l.trim().startsWith("#"))
      ?.replace(/^#+\s*/, "")
      .trim();
    const title = firstHeading || filename;
    const rules = splitPolicyIntoRules(markdown);
    if (rules.length === 0) continue;

    const vectors = await embedTexts(
      rules.map((r) => r.content),
      embedEnv
    );

    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        orgId,
      ]);
      await client.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (org_id, document_id) DO UPDATE SET
           title = EXCLUDED.title,
           updated_at = now()`,
        [orgId, filename, title]
      );
      await client.query(
        "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
        [orgId, filename]
      );
      for (let i = 0; i < rules.length; i++) {
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [
            orgId,
            filename,
            rules[i].line,
            rules[i].content,
            toPgVectorLiteral(vectors[i]),
          ]
        );
      }
      await client.query("COMMIT");
      totalPassages += rules.length;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  }
  return totalPassages;
}

async function embedProductDescriptions(
  client: Client,
  orgId: string,
  embedEnv: EmbedEnv
): Promise<number> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const res = await client.query<{
      product_id: string;
      sku: string;
      name: string;
      description: string;
    }>(
      `SELECT product_id, sku, name, description
       FROM public.products
       WHERE org_id = $1 AND description <> ''`,
      [orgId]
    );
    if (res.rows.length === 0) {
      await client.query("COMMIT");
      return 0;
    }

    const texts = res.rows.map((p) => `${p.name} (${p.sku}): ${p.description}`);
    const vectors = await embedTexts(texts, embedEnv);

    for (let i = 0; i < res.rows.length; i++) {
      await client.query(
        `UPDATE public.products
         SET description_embedding = $3::vector
         WHERE org_id = $1 AND product_id = $2`,
        [orgId, res.rows[i].product_id, toPgVectorLiteral(vectors[i])]
      );
    }

    await client.query("COMMIT");
    return res.rows.length;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

async function main() {
  const dbUrl = readVar("DATABASE_URL");
  if (!dbUrl) {
    throw new Error("DATABASE_URL is not set in .dev.vars or env.");
  }

  const embedEnv: EmbedEnv = {
    USE_TEST_EMBEDDER: readVar("USE_TEST_EMBEDDER"),
    WORKERS_AI_API_TOKEN: readVar("WORKERS_AI_API_TOKEN"),
    WORKERS_AI_ACCOUNT_ID: readVar("WORKERS_AI_ACCOUNT_ID"),
  };

  // Prefer real Workers AI if token is provided and --real is passed
  if (process.argv.includes("--real")) {
    embedEnv.USE_TEST_EMBEDDER = "0";
  }

  const mode =
    embedEnv.USE_TEST_EMBEDDER === "1"
      ? "deterministic test embedder (offline)"
      : "Workers AI @cf/baai/bge-m3";
  console.log(`Embedding policies and product descriptions using ${mode}...`);

  const client = new Client({ connectionString: dbUrl });
  client.on("error", (err) => console.error("Postgres error:", err.message));
  await client.connect();
  try {
    const countA = await embedCompanyPolicies(
      client,
      "demo-stockroom",
      path.join(STEP_ROOT, "policies", "company-a"),
      embedEnv
    );
    const countB = await embedCompanyPolicies(
      client,
      "demo-enterprise",
      path.join(STEP_ROOT, "policies", "company-b"),
      embedEnv
    );
    const prodCount = await embedProductDescriptions(
      client,
      "demo-stockroom",
      embedEnv
    );

    console.log(
      `Done! Embedded ${countA} passages for demo-stockroom, ${countB} passages for demo-enterprise, and ${prodCount} product descriptions.`
    );
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("npm run embed failed:", err);
  process.exit(1);
});
