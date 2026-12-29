import type { SqlClient } from "./db";

export interface CompanyPlaybook {
  orgId: string;
  salesTargets: string;
  productTerms: string;
  signOffSteps: string;
  updatedAt: string;
  isConfigured: boolean;
}

export interface UpdateCompanyPlaybookInput {
  salesTargets: string;
  productTerms: string;
  signOffSteps: string;
}

export async function getCompanyPlaybookFromDb(
  client: SqlClient,
  orgId: string,
): Promise<CompanyPlaybook> {
  const res = await client.query<{
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    updated_at: string;
  }>(
    `SELECT
       sales_targets,
       product_terms,
       sign_off_steps,
       updated_at::text AS updated_at
     FROM public.company_playbooks
     WHERE org_id = $1
     LIMIT 1`,
    [orgId],
  );

  const row = res.rows[0];
  if (!row) {
    return {
      orgId,
      salesTargets: "Not configured yet.",
      productTerms: "Not configured yet.",
      signOffSteps: "Not configured yet.",
      updatedAt: "unconfigured",
      isConfigured: false,
    };
  }

  return {
    orgId,
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signOffSteps: row.sign_off_steps,
    updatedAt: row.updated_at,
    isConfigured: true,
  };
}

export async function upsertCompanyPlaybookInDb(
  client: SqlClient,
  orgId: string,
  input: UpdateCompanyPlaybookInput,
): Promise<CompanyPlaybook> {
  const res = await client.query<{
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    updated_at: string;
  }>(
    `INSERT INTO public.company_playbooks (
       org_id, sales_targets, product_terms, sign_off_steps, updated_at
     )
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       sales_targets = EXCLUDED.sales_targets,
       product_terms = EXCLUDED.product_terms,
       sign_off_steps = EXCLUDED.sign_off_steps,
       updated_at = now()
     RETURNING
       sales_targets,
       product_terms,
       sign_off_steps,
       updated_at::text AS updated_at`,
    [orgId, input.salesTargets, input.productTerms, input.signOffSteps],
  );

  const row = res.rows[0]!;
  return {
    orgId,
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signOffSteps: row.sign_off_steps,
    updatedAt: row.updated_at,
    isConfigured: true,
  };
}
