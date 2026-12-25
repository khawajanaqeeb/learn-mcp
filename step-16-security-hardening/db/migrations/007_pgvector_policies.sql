-- Migration 007: pgvector Semantic Search (policy_documents, policy_passages, product descriptions)
-- Stores all passages and 1,024-dimension bge-m3 embeddings inside Neon Postgres
-- under the exact same Forced Row-Level Security and composite (org_id, ...) keys.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id       TEXT NOT NULL,
  document_id  TEXT NOT NULL,
  title        TEXT NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id       TEXT NOT NULL,
  document_id  TEXT NOT NULL,
  line         INTEGER NOT NULL CHECK (line >= 1),
  content      TEXT NOT NULL,
  embedding    vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

-- Add plain-English product descriptions and 1,024-dim embeddings to public.products
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- HNSW cosine indexes (for fast nearest-neighbour search as the table grows)
CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);

-- Least-privilege grants for stockroom_connector (no DDL, no TRUNCATE)
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.policy_documents, public.policy_passages
  TO stockroom_connector;

REVOKE TRUNCATE ON public.policy_documents, public.policy_passages
  FROM PUBLIC, stockroom_connector;
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages
  FROM CURRENT_USER;

-- Enable AND Force Row-Level Security on both new policy tables
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE  ROW LEVEL SECURITY;

ALTER TABLE public.policy_passages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages  FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents;
CREATE POLICY tenant_isolation ON public.policy_documents
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages;
CREATE POLICY tenant_isolation ON public.policy_passages
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Populate plain-English product descriptions for demo-stockroom under its tenant context
SELECT set_config('app.tenant_id', 'demo-stockroom', true);

UPDATE public.products
SET description = CASE sku
  WHEN 'SKU-RICE-10'    THEN 'Aged long-grain aromatic Pakistani Basmati rice in a 10kg wholesale sack for biryani and restaurants.'
  WHEN 'SKU-OIL-5'      THEN 'Refined cholesterol-free vegetable cooking oil in a 5-liter food-service jerrycan for deep frying.'
  WHEN 'SKU-TEA-1'      THEN 'Strong CTC black loose-leaf tea in a 1kg bulk pouch for chai stalls, offices, and hotels.'
  WHEN 'SKU-FLOUR-20'   THEN 'Stone-ground whole wheat chakki atta flour in a 20kg bakery sack for flatbread and roti.'
  WHEN 'SKU-MILK-12'    THEN 'Shelf-stable UHT full-cream dairy milk case (12x1L cartons) suitable for ambient or chilled cold-storage delivery.'
  WHEN 'SKU-SPICE-1'    THEN 'Freshly roasted whole-spice garam masala seasoning blend in a 1kg airtight commercial pouch.'
  WHEN 'SKU-SAFFRON-50' THEN 'Premium Grade-A Kashmiri red saffron threads in a 50g sealed tin for luxury desserts and catering.'
  ELSE description
END
WHERE org_id = 'demo-stockroom';
