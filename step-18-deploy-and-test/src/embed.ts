export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;
export const EMBEDDING_DIMENSIONS = 1024;

export interface EmbedEnv {
  AI?: Ai;
  USE_TEST_EMBEDDER?: string;
  WORKERS_AI_API_TOKEN?: string;
  WORKERS_AI_ACCOUNT_ID?: string;
}

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does",
  "for", "from", "get", "have", "how", "i", "if", "in", "is", "it", "my",
  "of", "on", "or", "our", "s", "should", "that", "the", "their", "them",
  "this", "to", "us", "we", "what", "when", "where", "which", "who", "will",
  "with", "you", "your",
]);

const CONCEPT_MAP: Record<string, string[]> = {
  discount: ["discount", "price_cut", "pricing"],
  discounts: ["discount", "price_cut", "pricing"],
  markdown: ["discount", "price_cut", "pricing"],
  off: ["discount", "price_cut"],
  bulk: ["bulk", "volume", "wholesale"],
  volume: ["bulk", "volume", "wholesale"],
  large: ["bulk", "volume"],
  new: ["new_customer", "first_order"],
  first: ["new_customer", "first_order"],
  manager: ["approval", "manager"],
  approve: ["approval", "manager"],
  approval: ["approval", "manager"],
  return: ["return", "refund"],
  returns: ["return", "refund"],
  refund: ["return", "refund"],
  opened: ["opened", "unsealed", "broken_seal"],
  unsealed: ["opened", "unsealed", "broken_seal"],
  unopened: ["unopened", "sealed"],
  damaged: ["damaged", "transit", "broken"],
  transit: ["damaged", "transit", "delivery"],
  broken: ["damaged", "transit"],
  restocking: ["restocking", "fee"],
  credit: ["credit", "payment_terms", "invoice"],
  invoice: ["credit", "payment_terms", "invoice"],
  payment: ["credit", "payment_terms", "invoice"],
  net: ["credit", "payment_terms"],
  overdue: ["late_fee", "overdue", "penalty"],
  late: ["late_fee", "overdue", "penalty"],
  hold: ["credit_hold", "limit", "suspend"],
  limit: ["credit_hold", "limit", "cap"],
  cold: ["cold_storage", "chilled", "dairy", "milk"],
  chilled: ["cold_storage", "chilled", "dairy", "milk"],
  refrigerated: ["cold_storage", "chilled", "dairy"],
  milk: ["cold_storage", "dairy", "milk"],
  dairy: ["cold_storage", "dairy", "milk"],
  biryani: ["rice", "basmati", "grain"],
  rice: ["rice", "basmati", "grain"],
  frying: ["oil", "cooking_oil"],
  oil: ["oil", "cooking_oil"],
  chai: ["tea", "beverage"],
  tea: ["tea", "beverage"],
  roti: ["flour", "wheat", "bakery"],
  flatbread: ["flour", "wheat", "bakery"],
  flour: ["flour", "wheat", "bakery"],
  dessert: ["saffron", "luxury_spice"],
  saffron: ["saffron", "luxury_spice"],
  seasoning: ["masala", "spice"],
  masala: ["masala", "spice"],
};

function fnv1a(str: string, seed = 2166136261): number {
  let hash = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Deterministic offline 1,024-dimension embedder for unit tests and CI
 * (selected when `USE_TEST_EMBEDDER=1`). Zero network calls, zero login.
 */
export function deterministicTestEmbed(text: string): number[] {
  const vec = new Float64Array(EMBEDDING_DIMENSIONS);
  const rawTokens = text
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));

  if (rawTokens.length === 0) {
    vec[0] = 1;
    return Array.from(vec);
  }

  for (const token of rawTokens) {
    const stem =
      token.length > 4 && token.endsWith("s") ? token.slice(0, -1) : token;
    const features = [
      `w:${token}`,
      `s:${stem}`,
      ...(CONCEPT_MAP[token] ?? CONCEPT_MAP[stem] ?? []).map((c) => `c:${c}`),
    ];

    for (const feat of features) {
      const weight = feat.startsWith("c:") ? 2.2 : 1.0;
      const idx1 = fnv1a(feat, 2166136261) % EMBEDDING_DIMENSIONS;
      const sign1 = (fnv1a(feat, 374761393) & 1) === 0 ? 1 : -1;
      vec[idx1] += sign1 * weight;

      const idx2 = fnv1a(feat, 668265263) % EMBEDDING_DIMENSIONS;
      const sign2 = (fnv1a(feat, 2246822519) & 1) === 0 ? 1 : -1;
      vec[idx2] += sign2 * weight * 0.5;
    }
  }

  // L2-normalize so cosine similarity equals dot product
  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    norm += vec[i] * vec[i];
  }
  norm = Math.sqrt(norm) || 1;

  const out = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    out[i] = Number((vec[i] / norm).toFixed(6));
  }
  return out;
}

function assertValidVectors(vectors: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(
      `Embedding model ${EMBEDDING_MODEL} returned ${Array.isArray(vectors) ? vectors.length : "non-array"} vectors (expected ${expectedCount}).`
    );
  }

  for (let i = 0; i < vectors.length; i++) {
    const v = vectors[i];
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding vector #${i} has ${Array.isArray(v) ? v.length : "invalid"} dimensions; expected exact ${EMBEDDING_DIMENSIONS} for ${EMBEDDING_MODEL}.`
      );
    }
    for (let j = 0; j < v.length; j++) {
      if (typeof v[j] !== "number" || !Number.isFinite(v[j])) {
        throw new Error(
          `Embedding vector #${i} contains a non-finite number at index ${j}.`
        );
      }
    }
  }

  return vectors as number[][];
}

/**
 * Embeds an array of texts with `@cf/baai/bge-m3` (1,024 dimensions), failing
 * loudly if any vector does not have exact length 1,024.
 *
 * - When `USE_TEST_EMBEDDER === "1"`: uses the deterministic offline embedder.
 * - Inside Cloudflare Workers: calls `env.AI.run("@cf/baai/bge-m3", { text })`.
 * - In local CLI scripts: calls Cloudflare Workers AI REST API using
 *   `WORKERS_AI_API_TOKEN` + `WORKERS_AI_ACCOUNT_ID`.
 */
export async function embedTexts(
  texts: string[],
  env: EmbedEnv
): Promise<number[][]> {
  if (texts.length === 0) return [];

  if (env.USE_TEST_EMBEDDER === "1") {
    return assertValidVectors(
      texts.map((t) => deterministicTestEmbed(t)),
      texts.length
    );
  }

  if (env.AI) {
    const res = (await env.AI.run(EMBEDDING_MODEL, {
      text: texts,
    })) as { data?: number[][] };
    return assertValidVectors(res?.data, texts.length);
  }

  if (env.WORKERS_AI_API_TOKEN && env.WORKERS_AI_ACCOUNT_ID) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${env.WORKERS_AI_ACCOUNT_ID}/ai/run/${EMBEDDING_MODEL}`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.WORKERS_AI_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: texts }),
    });
    const body = (await response.json()) as {
      success?: boolean;
      result?: { data?: number[][] };
      errors?: unknown;
    };
    if (!response.ok || !body.success) {
      throw new Error(
        `Workers AI REST embedding failed (${response.status}): ${JSON.stringify(body.errors)}`
      );
    }
    return assertValidVectors(body.result?.data, texts.length);
  }

  throw new Error(
    "No embedding backend configured: bind AI in wrangler.jsonc, set WORKERS_AI_API_TOKEN + WORKERS_AI_ACCOUNT_ID, or set USE_TEST_EMBEDDER=1 for offline tests."
  );
}

export async function embedSingle(
  text: string,
  env: EmbedEnv
): Promise<number[]> {
  const [vector] = await embedTexts([text], env);
  return vector!;
}

/**
 * Formats a validated 1,024-dimension vector as a pgvector literal `[x1,x2,...]`.
 */
export function toPgVectorLiteral(vector: number[]): string {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dim vector, got ${vector.length}.`
    );
  }
  return `[${vector.join(",")}]`;
}

export interface PolicyPassageInput {
  line: number;
  content: string;
}

/**
 * Splits a markdown policy document into ONE passage per rule (preserving exact
 * 1-based line numbers so every search answer can cite `document:line`).
 */
export function splitPolicyIntoRules(markdown: string): PolicyPassageInput[] {
  const lines = markdown.split(/\r?\n/);
  const passages: PolicyPassageInput[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#")) continue;
    // Strip leading numbering or bullet ("1. ", "- ") while keeping the exact line number
    const cleaned = raw.replace(/^(?:\d+\.\s+|-\s+|\*\s+)/, "").trim();
    if (cleaned.length < 10) continue;
    passages.push({
      line: i + 1,
      content: cleaned,
    });
  }

  return passages;
}
