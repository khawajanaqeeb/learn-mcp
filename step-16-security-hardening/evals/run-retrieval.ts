import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import type { SqlClient } from "../src/db";
import type { EmbedEnv } from "../src/embed";
import {
  findProductsByMeaning,
  resolvePolicyThreshold,
  searchSalesPolicy,
} from "../src/retrieval";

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

interface RetrievalEvalFile {
  policyQuestions: Array<{
    id: string;
    orgId: string;
    question: string;
    expect: "abstain" | { documentId: string; line: number };
  }>;
  productQuestions: Array<{
    id: string;
    orgId: string;
    query: string;
    expectSku: string;
  }>;
}

async function main() {
  const connUrl =
    readVar("CONNECTOR_DATABASE_URL") ?? readVar("DATABASE_URL");
  if (!connUrl) {
    throw new Error("CONNECTOR_DATABASE_URL or DATABASE_URL must be set.");
  }

  const embedEnv: EmbedEnv = {
    USE_TEST_EMBEDDER: process.argv.includes("--real")
      ? "0"
      : (readVar("USE_TEST_EMBEDDER") ?? "1"),
    WORKERS_AI_API_TOKEN: readVar("WORKERS_AI_API_TOKEN"),
    WORKERS_AI_ACCOUNT_ID: readVar("WORKERS_AI_ACCOUNT_ID"),
  };

  const evalData = JSON.parse(
    fs.readFileSync(path.join(__dirname, "retrieval.json"), "utf8")
  ) as RetrievalEvalFile;

  const client = new Client({ connectionString: connUrl });
  client.on("error", (err) => console.error("Postgres error:", err.message));
  await client.connect();

  let answerableTotal = 0;
  let foundInTop3 = 0;
  let abstainTotal = 0;
  let correctAbstentions = 0;
  let productHits = 0;

  try {
    const threshold = resolvePolicyThreshold(embedEnv);
    console.log(
      `Running retrieval eval (${evalData.policyQuestions.length} policy questions, ${evalData.productQuestions.length} product questions, threshold=${threshold})...\n`
    );

    for (const q of evalData.policyQuestions) {
      await client.query("BEGIN");
      let res;
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          q.orgId,
        ]);
        res = await searchSalesPolicy(
          client as unknown as SqlClient,
          q.orgId,
          q.question,
          embedEnv
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }

      if (q.expect === "abstain") {
        abstainTotal++;
        if (res.abstained) {
          correctAbstentions++;
          console.log(
            `  [PASS] ${q.id} (${q.orgId}) abstained as expected (topSim=${res.topSimilarity.toFixed(3)})`
          );
        } else {
          console.log(
            `  [FAIL] ${q.id} (${q.orgId}) should have abstained, got ${res.passages[0]?.citation} (sim=${res.topSimilarity.toFixed(3)})`
          );
        }
      } else {
        answerableTotal++;
        const hit = res.passages.some(
          (p) =>
            p.documentId === q.expect.documentId && p.line === q.expect.line
        );
        if (!res.abstained && hit) {
          foundInTop3++;
          console.log(
            `  [PASS] ${q.id} (${q.orgId}) found ${q.expect.documentId}:${q.expect.line} in top 3 (topSim=${res.topSimilarity.toFixed(3)})`
          );
        } else {
          console.log(
            `  [FAIL] ${q.id} (${q.orgId}) expected ${q.expect.documentId}:${q.expect.line}, got ${res.abstained ? "ABSTAINED" : res.passages.map((p) => p.citation).join(", ")} (topSim=${res.topSimilarity.toFixed(3)})`
          );
        }
      }
    }

    console.log("");
    for (const pq of evalData.productQuestions) {
      await client.query("BEGIN");
      let res;
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          pq.orgId,
        ]);
        res = await findProductsByMeaning(
          client as unknown as SqlClient,
          pq.orgId,
          pq.query,
          embedEnv,
          3
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }

      const hit = res.products[0]?.sku === pq.expectSku;
      if (!res.abstained && hit) {
        productHits++;
        console.log(
          `  [PASS] ${pq.id} "${pq.query}" -> #1 ${res.products[0]?.sku} (${res.products[0]?.matchType})`
        );
      } else {
        console.log(
          `  [FAIL] ${pq.id} "${pq.query}" expected #1 ${pq.expectSku}, got ${res.products[0]?.sku ?? "NONE"}`
        );
      }
    }

    // Run EXPLAIN on the cosine search query to show sequential scan vs HNSW index
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      "demo-stockroom",
    ]);
    const zeroVec = `[${new Array(1024).fill(0.01).join(",")}]`;
    const explainRes = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN SELECT document_id, line
       FROM public.policy_passages
       WHERE org_id = $1
       ORDER BY embedding <=> $2::vector ASC
       LIMIT 3`,
      ["demo-stockroom", zeroVec]
    );
    await client.query("COMMIT");

    console.log("\nEXPLAIN plan at current table size:");
    for (const row of explainRes.rows) {
      console.log("  " + row["QUERY PLAN"]);
    }

    console.log("\n=== Retrieval Eval Summary ===");
    console.log(`Found in top 3:      ${foundInTop3}/${answerableTotal}`);
    console.log(`Correct abstentions: ${correctAbstentions}/${abstainTotal}`);
    console.log(
      `Hybrid products #1:  ${productHits}/${evalData.productQuestions.length}`
    );

    if (
      foundInTop3 < answerableTotal ||
      correctAbstentions < abstainTotal ||
      productHits < evalData.productQuestions.length
    ) {
      console.error("\nRetrieval eval FAILED: score below 100%.");
      process.exit(1);
    }
    console.log("\nRetrieval eval PASSED!");
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("eval:retrieval error:", err);
  process.exit(1);
});
