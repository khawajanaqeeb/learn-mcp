import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { resolveDatabaseUrl } from "./migrate";

const DEMO_ORG_ID = "demo-stockroom";

/**
 * Copies the normalized sample sales data from 'demo-stockroom' into a target
 * company (`targetOrgId`).
 *
 * Because Step 06 enables FORCE ROW LEVEL SECURITY on all 5 business tables
 * (which applies even to `neondb_owner`), this script reads the demo rows in a
 * transaction with `app.tenant_id = 'demo-stockroom'` and writes them in a
 * transaction with `app.tenant_id = targetOrgId`.
 */
export async function seedCompanyFromDemo(
  client: Client,
  targetOrgId: string,
  sourceOrgId: string = DEMO_ORG_ID
): Promise<{
  customers: number;
  categories: number;
  products: number;
  orders: number;
  orderItems: number;
  policyDocs: number;
  policyPassages: number;
}> {
  // 1. Read demo-stockroom rows under its own tenant context
  await client.query("BEGIN");
  let customersRows: Array<{
    customer_id: string;
    name: string;
    email: string;
    city: string;
  }> = [];
  let categoriesRows: Array<{
    category_id: string;
    name: string;
    manager_name: string;
  }> = [];
  let productsRows: Array<{
    product_id: string;
    sku: string;
    name: string;
    category_id: string;
    catalog_price: string;
    description: string;
    description_embedding: string | null;
  }> = [];
  let policyDocsRows: Array<{
    document_id: string;
    title: string;
  }> = [];
  let policyPassagesRows: Array<{
    document_id: string;
    line: number;
    content: string;
    embedding: string;
  }> = [];
  let ordersRows: Array<{
    order_id: string;
    order_code: string;
    customer_id: string;
    order_date: string;
    status: string;
  }> = [];
  let itemsRows: Array<{
    order_id: string;
    product_id: string;
    quantity: number;
    unit_price: string;
  }> = [];

  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      DEMO_ORG_ID,
    ]);
    customersRows = (
      await client.query(
        "SELECT customer_id, name, email, city FROM public.customers WHERE org_id = $1",
        [DEMO_ORG_ID]
      )
    ).rows;
    categoriesRows = (
      await client.query(
        "SELECT category_id, name, manager_name FROM public.categories WHERE org_id = $1",
        [DEMO_ORG_ID]
      )
    ).rows;
    productsRows = (
      await client.query(
        "SELECT product_id, sku, name, category_id, catalog_price, description, description_embedding::text AS description_embedding FROM public.products WHERE org_id = $1",
        [DEMO_ORG_ID]
      )
    ).rows;
    ordersRows = (
      await client.query(
        "SELECT order_id, order_code, customer_id, order_date::text AS order_date, status FROM public.orders WHERE org_id = $1",
        [DEMO_ORG_ID]
      )
    ).rows;
    itemsRows = (
      await client.query(
        "SELECT order_id, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $1",
        [DEMO_ORG_ID]
      )
    ).rows;
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }

  // Read policy documents & passages from sourceOrgId (demo-stockroom or demo-enterprise)
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      sourceOrgId,
    ]);
    policyDocsRows = (
      await client.query(
        "SELECT document_id, title FROM public.policy_documents WHERE org_id = $1",
        [sourceOrgId]
      )
    ).rows;
    policyPassagesRows = (
      await client.query(
        "SELECT document_id, line, content, embedding::text AS embedding FROM public.policy_passages WHERE org_id = $1",
        [sourceOrgId]
      )
    ).rows;
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }

  // 2. Insert into targetOrgId under targetOrgId's tenant context
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      targetOrgId,
    ]);

    let customers = 0;
    for (const r of customersRows) {
      const res = await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [targetOrgId, r.customer_id, r.name, r.email, r.city]
      );
      customers += res.rowCount ?? 0;
    }

    let categories = 0;
    for (const r of categoriesRows) {
      const res = await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, manager_name)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [targetOrgId, r.category_id, r.name, r.manager_name]
      );
      categories += res.rowCount ?? 0;
    }

    let products = 0;
    for (const r of productsRows) {
      const res = await client.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price, description, description_embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector)
         ON CONFLICT (org_id, product_id) DO UPDATE SET
           description = EXCLUDED.description,
           description_embedding = EXCLUDED.description_embedding`,
        [
          targetOrgId,
          r.product_id,
          r.sku,
          r.name,
          r.category_id,
          r.catalog_price,
          r.description ?? "",
          // Leave NULL so the deployed Worker embeds with real Workers AI bge-m3 on first search
          null,
        ]
      );
      products += res.rowCount ?? 0;
    }

    let orders = 0;
    for (const r of ordersRows) {
      const res = await client.query(
        `INSERT INTO public.orders (org_id, order_id, order_code, customer_id, order_date, status)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [
          targetOrgId,
          r.order_id,
          r.order_code,
          r.customer_id,
          r.order_date,
          r.status,
        ]
      );
      orders += res.rowCount ?? 0;
    }

    let orderItems = 0;
    for (const r of itemsRows) {
      const res = await client.query(
        `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
        [targetOrgId, r.order_id, r.product_id, r.quantity, r.unit_price]
      );
      orderItems += res.rowCount ?? 0;
    }

    let policyDocs = 0;
    for (const r of policyDocsRows) {
      const res = await client.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title)
         VALUES ($1, $2, $3)
         ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title`,
        [targetOrgId, r.document_id, r.title]
      );
      policyDocs += res.rowCount ?? 0;
    }

    let policyPassages = 0;
    for (const r of policyPassagesRows) {
      const res = await client.query(
        `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
         VALUES ($1, $2, $3, $4, $5::vector)
         ON CONFLICT (org_id, document_id, line) DO UPDATE SET
           content = EXCLUDED.content,
           embedding = EXCLUDED.embedding`,
        [targetOrgId, r.document_id, r.line, r.content, r.embedding]
      );
      policyPassages += res.rowCount ?? 0;
    }

    await client.query("COMMIT");
    return {
      customers,
      categories,
      products,
      orders,
      orderItems,
      policyDocs,
      policyPassages,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

const __filename = fileURLToPath(import.meta.url);
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename)
) {
  const targetOrgId = process.argv[2]?.trim();
  const fromFlag = process.argv.find((a) => a.startsWith("--from="));
  const sourceOrgId = fromFlag ? fromFlag.slice("--from=".length) : DEMO_ORG_ID;
  if (!targetOrgId) {
    console.error(
      "Usage: npm run db:seed -- <your-org-id> [--from=demo-enterprise]"
    );
    process.exit(1);
  }

  const client = new Client({ connectionString: resolveDatabaseUrl() });
  client.on("error", (err) => console.error("Postgres error:", err.message));
  client
    .connect()
    .then(() => seedCompanyFromDemo(client, targetOrgId, sourceOrgId))
    .then((counts) => {
      console.log(
        `Seeded company "${targetOrgId}" (policies from "${sourceOrgId}"):`,
        counts
      );
    })
    .finally(() => client.end().catch(() => {}))
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exit(1);
    });
}
