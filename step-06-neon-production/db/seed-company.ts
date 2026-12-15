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
  targetOrgId: string
): Promise<{
  customers: number;
  categories: number;
  products: number;
  orders: number;
  orderItems: number;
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
        "SELECT product_id, sku, name, category_id, catalog_price FROM public.products WHERE org_id = $1",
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
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [
          targetOrgId,
          r.product_id,
          r.sku,
          r.name,
          r.category_id,
          r.catalog_price,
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

    await client.query("COMMIT");
    return { customers, categories, products, orders, orderItems };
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
      console.log(
        `Seeded company "${targetOrgId}" from "${DEMO_ORG_ID}":`,
        counts
      );
    })
    .finally(() => client.end().catch(() => {}))
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exit(1);
    });
}
