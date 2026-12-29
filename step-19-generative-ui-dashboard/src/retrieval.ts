import type { SqlClient } from "./db";
import {
  type EmbedEnv,
  embedSingle,
  embedTexts,
  splitPolicyIntoRules,
  toPgVectorLiteral,
} from "./embed";

export const TEST_SIMILARITY_THRESHOLD = 0.22;
export const BGE_M3_SIMILARITY_THRESHOLD = 0.48;
export const MAX_POLICY_DOC_CHARS = 20_000;
export const MAX_POLICY_RULES = 100;

export function resolvePolicyThreshold(env: EmbedEnv): number {
  return env.USE_TEST_EMBEDDER === "1"
    ? TEST_SIMILARITY_THRESHOLD
    : BGE_M3_SIMILARITY_THRESHOLD;
}

export interface PolicySearchMatch {
  documentId: string;
  title: string;
  line: number;
  citation: string;
  content: string;
  similarity: number;
}

export interface PolicySearchResult {
  abstained: boolean;
  threshold: number;
  topSimilarity: number;
  passages: PolicySearchMatch[];
  message: string;
}

/**
 * Searches the signed-in company's policy passages by cosine similarity (`<=>`).
 * Returns up to `limit` (default 3) passages above `threshold`, or abstains
 * cleanly when nothing is close enough.
 */
export async function searchSalesPolicy(
  client: SqlClient,
  orgId: string,
  question: string,
  embedEnv: EmbedEnv,
  opts?: { limit?: number; threshold?: number }
): Promise<PolicySearchResult> {
  const limit = opts?.limit ?? 3;
  const threshold = opts?.threshold ?? resolvePolicyThreshold(embedEnv);

  const queryVec = await embedSingle(question, embedEnv);
  const vecLiteral = toPgVectorLiteral(queryVec);

  const res = await client.query<{
    document_id: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `SELECT
       pp.document_id,
       pd.title,
       pp.line,
       pp.content,
       ROUND((1 - (pp.embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
     FROM public.policy_passages pp
     INNER JOIN public.policy_documents pd
       ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
     WHERE pp.org_id = $1
     ORDER BY pp.embedding <=> $2::vector ASC
     LIMIT $3`,
    [orgId, vecLiteral, limit]
  );

  const topSimilarity = res.rows[0]?.similarity ?? 0;
  const matches: PolicySearchMatch[] = res.rows
    .filter((r) => r.similarity >= threshold)
    .map((r) => ({
      documentId: r.document_id,
      title: r.title,
      line: r.line,
      citation: `${r.document_id}:${r.line}`,
      content: r.content,
      similarity: r.similarity,
    }));

  if (matches.length === 0) {
    return {
      abstained: true,
      threshold,
      topSimilarity,
      passages: [],
      message:
        "No sales policy passage matched closely enough. Tell the user plainly that the company's policies do not cover this question and recommend checking with their manager.",
    };
  }

  return {
    abstained: false,
    threshold,
    topSimilarity,
    passages: matches,
    message: `Found ${matches.length} relevant policy passage(s). Answer strictly from these passages and cite every rule used as document:line.`,
  };
}

export interface ProductSearchMatch {
  sku: string;
  name: string;
  category: string;
  catalogPrice: number;
  description: string;
  similarity: number;
  matchType: "sku_exact" | "hybrid" | "semantic";
}

/**
 * Finds products for the signed-in company by combining:
 * 1. Exact/substring SKU or name match (so codes like `SKU-SAFFRON-50` always rank #1)
 * 2. Semantic similarity over `description_embedding` (`<=>`) for meaning queries
 *    like "something for chilled cold storage".
 */
export async function findProductsByMeaning(
  client: SqlClient,
  orgId: string,
  query: string,
  embedEnv: EmbedEnv,
  limit = 5
): Promise<{
  abstained: boolean;
  products: ProductSearchMatch[];
  message: string;
}> {
  // Ensure any product descriptions missing embeddings for this company are
  // embedded with the SAME active model (real bge-m3 in prod, test embedder in CI).
  const missingRes = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    description: string;
  }>(
    `SELECT product_id, sku, name, description
     FROM public.products
     WHERE org_id = $1 AND description <> '' AND description_embedding IS NULL
     LIMIT 50`,
    [orgId]
  );
  if (missingRes.rows.length > 0) {
    const vecs = await embedTexts(
      missingRes.rows.map((p) => `${p.name} (${p.sku}): ${p.description}`),
      embedEnv
    );
    for (let i = 0; i < missingRes.rows.length; i++) {
      await client.query(
        `UPDATE public.products
         SET description_embedding = $3::vector
         WHERE org_id = $1 AND product_id = $2`,
        [orgId, missingRes.rows[i].product_id, toPgVectorLiteral(vecs[i])]
      );
    }
  }

  const queryVec = await embedSingle(query, embedEnv);
  const vecLiteral = toPgVectorLiteral(queryVec);
  const threshold = envThresholdForProducts(embedEnv);
  const trimmed = query.trim();
  const skuLike = `%${trimmed}%`;

  const res = await client.query<{
    sku: string;
    name: string;
    category: string;
    catalog_price: string;
    description: string;
    semantic_sim: number;
    exact_sku: boolean;
    word_match: boolean;
  }>(
    `SELECT
       p.sku,
       p.name,
       c.name AS category,
       p.catalog_price::text AS catalog_price,
       p.description,
       CASE
         WHEN p.description_embedding IS NOT NULL
         THEN ROUND((1 - (p.description_embedding <=> $2::vector))::numeric, 4)::float8
         ELSE 0
       END AS semantic_sim,
       (upper(p.sku) = upper($3)) AS exact_sku,
       (p.sku ILIKE $4 OR p.name ILIKE $4) AS word_match
     FROM public.products p
     INNER JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
     ORDER BY
       (upper(p.sku) = upper($3)) DESC,
       (p.sku ILIKE $4) DESC,
       CASE
         WHEN p.description_embedding IS NOT NULL
         THEN (p.description_embedding <=> $2::vector)
         ELSE 2.0
       END ASC
     LIMIT $5`,
    [orgId, vecLiteral, trimmed, skuLike, limit]
  );

  const products: ProductSearchMatch[] = [];
  for (const r of res.rows) {
    if (!r.exact_sku && !r.word_match && r.semantic_sim < threshold) {
      continue;
    }
    products.push({
      sku: r.sku,
      name: r.name,
      category: r.category,
      catalogPrice: Number(r.catalog_price),
      description: r.description,
      similarity: r.exact_sku ? 1 : r.semantic_sim,
      matchType: r.exact_sku
        ? "sku_exact"
        : r.word_match
          ? "hybrid"
          : "semantic",
    });
  }

  if (products.length === 0) {
    return {
      abstained: true,
      products: [],
      message:
        "No products in your company's catalog matched closely enough. Tell the user plainly that no matching product was found.",
    };
  }

  return {
    abstained: false,
    products,
    message: `Found ${products.length} matching product(s) in your company's catalog.`,
  };
}

function envThresholdForProducts(env: EmbedEnv): number {
  return env.USE_TEST_EMBEDDER === "1" ? 0.15 : 0.42;
}

/**
 * Splits a markdown policy document into one passage per rule, embeds every
 * rule with `@cf/baai/bge-m3`, and atomically replaces any previous version of
 * `(org_id, document_id)` inside the caller's active `forTenant` transaction.
 */
export async function replacePolicyDocument(
  client: SqlClient,
  orgId: string,
  input: { documentId: string; title: string; markdown: string },
  embedEnv: EmbedEnv
): Promise<
  | { ok: true; documentId: string; title: string; passageCount: number }
  | { ok: false; error: string }
> {
  if (input.markdown.length > MAX_POLICY_DOC_CHARS) {
    return {
      ok: false,
      error: `Document is too large (${input.markdown.length} characters). Maximum allowed is ${MAX_POLICY_DOC_CHARS} characters.`,
    };
  }

  const rules = splitPolicyIntoRules(input.markdown);
  if (rules.length === 0) {
    return {
      ok: false,
      error:
        "No policy rules found. Write one rule per numbered or bulleted line (each at least 10 characters).",
    };
  }
  if (rules.length > MAX_POLICY_RULES) {
    return {
      ok: false,
      error: `Document has ${rules.length} rules; maximum allowed per document is ${MAX_POLICY_RULES} rules.`,
    };
  }

  const vectors = await embedTexts(
    rules.map((r) => r.content),
    embedEnv
  );

  await client.query(
    `INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (org_id, document_id) DO UPDATE SET
       title = EXCLUDED.title,
       updated_at = now()`,
    [orgId, input.documentId, input.title]
  );

  await client.query(
    "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
    [orgId, input.documentId]
  );

  for (let i = 0; i < rules.length; i++) {
    await client.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)`,
      [
        orgId,
        input.documentId,
        rules[i].line,
        rules[i].content,
        toPgVectorLiteral(vectors[i]),
      ]
    );
  }

  return {
    ok: true,
    documentId: input.documentId,
    title: input.title,
    passageCount: rules.length,
  };
}
