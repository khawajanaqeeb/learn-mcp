Live MCP URL: https://learn-mcp-step-08.naqeebkns.workers.dev/mcp

Project Defence Video: https://youtu.be/eBLl8SnjgZk

# Step 08 — Semantic Search with pgvector on Neon

## What Was Built

- **pgvector Schema (`db/migrations/007_pgvector_policies.sql`):**
  - Enabled the `vector` extension on Neon Postgres (`step-08` branch).
  - Created `policy_documents` and `policy_passages` (`embedding vector(1024)`) with composite `(org_id, ...)` keys, **Forced Row-Level Security** (`ENABLE` + `FORCE ROW LEVEL SECURITY`), HNSW cosine distance index (`vector_cosine_ops`), and least-privilege grants for `stockroom_connector` (`NOBYPASSRLS`, `TRUNCATE` revoked).
  - Added `description` and `description_embedding vector(1024)` + HNSW index to `products`.
- **Embeddings (`src/embed.ts` & `db/embed-policies.ts`):**
  - Embedded policy passages (one rule per line) and product descriptions using Cloudflare Workers AI `@cf/baai/bge-m3` (1,024 dimensions) via the `AI` binding (no external API key).
  - Strict 1,024-dimension guard on every embedding vector.
  - Seeded distinct policies for Company A (`discounts.md` 10% max, `returns.md` 14-day, `credit-terms.md` Net-15) and Company B (`discounts.md` 5% max, `returns.md` 30-day, `credit-terms.md` Net-30).
- **MCP Tools (`src/retrieval.ts` & `src/index.ts`):**
  - `search_sales_policy`: embeds the user's question with `bge-m3`, runs cosine distance (`<=>`) inside `forTenant`, and either returns passages with exact `documentId:line` citations or sets `abstained: true` when no passage clears the similarity threshold.
  - `find_products`: hybrid search combining exact SKU / keyword matching with pgvector semantic search (plus lazy `bge-m3` auto-embedding when a company's seeded products have `description_embedding IS NULL`).
  - `add_policy_document` (admin-only): splits markdown rules into line-numbered passages, embeds them with `bge-m3`, and upserts them under the caller's `org_id`.

## Retrieval Eval Results (`npm run eval:retrieval`)

- **Found in top 3 (policy questions):** `10/10` (100%)
- **Correct abstentions (uncovered questions):** `2/2` (100%)
- **Hybrid product search (#1 exact/semantic match):** `3/3` (100%)
- **Similarity thresholds chosen:**
  - `0.48` cosine similarity for real Workers AI `@cf/baai/bge-m3` embeddings in production
  - `0.22` cosine similarity for the deterministic offline test embedder (`USE_TEST_EMBEDDER=1`) used in CI

## Query Plan (`EXPLAIN`) & Cost Estimate

- **`EXPLAIN` observation:** At our current small table size (12 passages per company), Postgres chooses a `Bitmap Index Scan` on `policy_passages_pkey` (`org_id = $1`) followed by a `Sort` on cosine distance (`<=>`) with the RLS `One-Time Filter`, skipping the HNSW index because an exact scan over a handful of rows is faster and 100% exact. As passage counts grow into the thousands, Postgres will automatically switch to the HNSW index (`policy_passages_embedding_hnsw_idx`).
- **Cost estimate per 1,000 passages:**
  - **Storage (Neon):** 1,000 × 1,024 float32 values ≈ 4 MB raw vectors (~6 MB including HNSW index and row overhead), well within Neon's free tier.
  - **Embedding (Workers AI `bge-m3`):** ~50 tokens per rule × 1,000 passages = ~50,000 tokens ≈ \$0.0005 one-time (covered by Cloudflare Workers AI's daily free neuron allocation).

## Automated Tests (`npm test`)

- `test/retrieval.test.ts` and `test/tenancy/helpers.test.ts` — **6/6 passed**:
  - Proved tenant isolation under Forced RLS: Company A's policy search never returns Company B's passages (and vice versa).
  - Verified cited results, abstentions on uncovered questions, hybrid SKU + semantic product search, and admin-only enforcement on `add_policy_document`.

## Live Testing & Screenshots

- Tested live on `https://learn-mcp-step-08.naqeebkns.workers.dev/mcp` in both **Claude** (`claude1.png`–`claude4.png`) and **ChatGPT** (`chatgpt1.png`–`chatgpt3.png`), verifying `add_policy_document`, cited policy answers (`discounts.md:1`, `discounts.md:2`), abstentions on uncovered topics, and `find_products`.

## Practice Questions

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 C, 10 D, 11 D, 12 C, 13 C, 14 A, 15 A

## Reflection

- **What I learned:** I learned how to add semantic search right inside Neon Postgres using pgvector and Cloudflare Workers AI (`bge-m3`, 1,024 dimensions), keeping policy passages and product embeddings under the same forced row-level security as our sales tables, returning citations (`documentId:line`) or abstaining when a question is outside the policies, and measuring retrieval quality with a fixed eval set and `EXPLAIN`.
- **What was hard and how I got past it:** Setting up the Hyperdrive connector credentials failed with a password authentication error at first because both `DATABASE_URL` and `ENTERPRISE_DATABASE_URL` in `.dev.vars` pointed to the same Neon host, causing the setup script to overwrite the `stockroom_connector` password twice. I updated the script to detect when both URLs share the same host and reuse the connector string, which fixed the auth error immediately. I also added lazy `bge-m3` auto-embedding inside `find_products` so newly seeded company products get searchable embeddings automatically.
- **What I will learn next on my own:** Next, I want to learn how to build interactive React widgets for MCP Apps in Step 09 so Stockroom users can see visual cards and charts directly inside Claude and ChatGPT instead of plain text responses.
