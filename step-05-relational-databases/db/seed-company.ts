import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { resolveDatabaseUrl } from "./migrate";

const DEMO_ORG_ID = "demo-stockroom";

/**
 * Copies the normalized sample sales data from 'demo-stockroom' into a target
 * company (`targetOrgId`) so a signed-in user sees realistic sales data in
 * their own company without sharing rows with any other tenant.
 */
export async function seedCompanyFromDemo(
  client: Client,
  targetOrgId: string
): Promise<{
  customers: number;
  categories: number;
  products: number;
  orders: number;
  orderItems: number;
}> {
  await client.query("BEGIN");
  try {
    const c1 = await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM public.customers
       WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    const c2 = await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, manager_name)
       SELECT $1, category_id, name, manager_name
       FROM public.categories
       WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    const c3 = await client.query(
      `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
       SELECT $1, product_id, sku, name, category_id, catalog_price
       FROM public.products
       WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    const c4 = await client.query(
      `INSERT INTO public.orders (org_id, order_id, order_code, customer_id, order_date, status)
       SELECT $1, order_id, order_code, customer_id, order_date, status
       FROM public.orders
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    const c5 = await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, order_id, product_id, quantity, unit_price
       FROM public.order_items
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    await client.query("COMMIT");
    return {
      customers: c1.rowCount ?? 0,
      categories: c2.rowCount ?? 0,
      products: c3.rowCount ?? 0,
      orders: c4.rowCount ?? 0,
      orderItems: c5.rowCount ?? 0,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

const __filename = fileURLToPath(import.meta.url);
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename)
) {
  const targetOrgId = process.argv[2]?.trim();
  if (!targetOrgId) {
    console.error("Usage: npm run db:seed -- <your-org-id>");
    process.exit(1);
  }

  const client = new Client({ connectionString: resolveDatabaseUrl() });
  client.on("error", (err) => console.error("Postgres error:", err.message));
  client
    .connect()
    .then(() => seedCompanyFromDemo(client, targetOrgId))
    .then((counts) => {
      console.log(`Seeded company "${targetOrgId}" from "${DEMO_ORG_ID}":`, counts);
    })
    .finally(() => client.end().catch(() => {}))
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exit(1);
    });
}
