/**
 * Seeds Stockroom Inventory for TWO distinct sample companies:
 * 1. `23348204-f5ab-4bf1-ae15-611dbe7f9675` (bitcraft's Company — live OAuth demo company)
 * 2. `org-sample-lahore` (Lahore Fresh Grocers — second tenant for cross-tenant isolation proof)
 *
 * Idempotent (`ON CONFLICT DO NOTHING`) so re-running is completely safe.
 */
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

function loadDatabaseUrl(): string {
  const root = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
    "..",
  );
  const raw = fs.readFileSync(path.join(root, ".dev.vars"), "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("DATABASE_URL=")) {
      return t
        .slice("DATABASE_URL=".length)
        .trim()
        .replace(/^psql\s+/i, "")
        .replace(/^['"]|['"]$/g, "")
        .trim();
    }
  }
  throw new Error("DATABASE_URL not found in .dev.vars");
}

async function seedCompany1(client: Client) {
  const orgId = "23348204-f5ab-4bf1-ae15-611dbe7f9675";
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

  await client.query(
    `INSERT INTO public.inv_suppliers (org_id, supplier_id, name, email, lead_time_days, payment_terms, notes) VALUES
      ($1, 'sup-indus', 'Indus Grain Mills', 'orders@indusgrain.pk', 4, 'Net-15', 'Bulk rice and flour sacks, minimum 20 bags.'),
      ($1, 'sup-coastal', 'Coastal Oil Refineries', 'supply@coastaloil.pk', 6, 'Net-30', 'Cooking oil 5L & 10L tins, palletized delivery.'),
      ($1, 'sup-spice', 'Quetta Spice Traders', 'dispatch@quettaspice.pk', 7, 'Net-15', 'Whole spices and tea cartons.')
     ON CONFLICT DO NOTHING`,
    [orgId],
  );

  await client.query(
    `INSERT INTO public.inv_products (org_id, product_id, sku, name, category, supplier_id, unit_cost, stock_on_hand, reorder_point, reorder_qty) VALUES
      ($1, 'ip-rice-10',   'INV-RICE-10',  'Super Kernel Basmati 10kg', 'Grains',  'sup-indus',   19.50,  8, 20, 40),
      ($1, 'ip-flour-20',  'INV-FLOUR-20', 'Chakki Wheat Flour 20kg',   'Grains',  'sup-indus',   14.00, 45, 25, 50),
      ($1, 'ip-oil-5',     'INV-OIL-5',    'Canola Cooking Oil 5L',     'Oils',    'sup-coastal', 11.25,  6, 18, 36),
      ($1, 'ip-ghee-5',    'INV-GHEE-5',   'Banaspati Ghee 5kg Tin',    'Oils',    'sup-coastal', 13.80, 32, 15, 30),
      ($1, 'ip-tea-1',     'INV-TEA-1',    'Black Leaf Tea 1kg Pack',   'Spices',  'sup-spice',    8.50,  5, 15, 30),
      ($1, 'ip-garam-500', 'INV-SPICE-5',  'Garam Masala Whole 500g',   'Spices',  'sup-spice',    6.20, 28, 12, 24)
     ON CONFLICT DO NOTHING`,
    [orgId],
  );

  await client.query(
    `INSERT INTO public.inv_stock_movements (org_id, movement_id, product_id, delta, reason, reference_code, created_by_user_id) VALUES
      ($1, 'mov-001', 'ip-rice-10',  -12, 'sale_dispatch', 'ORD-2026-101', 'seed-admin'),
      ($1, 'mov-002', 'ip-oil-5',    -10, 'sale_dispatch', 'ORD-2026-102', 'seed-admin'),
      ($1, 'mov-003', 'ip-flour-20',  25, 'receive_po',    'PO-2026-001',  'seed-admin'),
      ($1, 'mov-004', 'ip-tea-1',     -8, 'sale_dispatch', 'ORD-2026-103', 'seed-admin')
     ON CONFLICT DO NOTHING`,
    [orgId],
  );

  await client.query(
    `INSERT INTO public.inv_purchase_orders (org_id, po_id, po_code, supplier_id, status, expected_date, notes, created_by_user_id, approved_by_user_id) VALUES
      ($1, 'po-2026-001', 'PO-2026-001', 'sup-indus',   'received', '2026-12-20', 'Delivered on time at Karachi warehouse gate 2.', 'seed-admin', 'seed-admin'),
      ($1, 'po-2026-002', 'PO-2026-002', 'sup-coastal', 'ordered',  '2027-01-05', 'Urgent replenishment for Canola Oil 5L.',         'seed-admin', 'seed-admin')
     ON CONFLICT DO NOTHING`,
    [orgId],
  );

  await client.query(
    `INSERT INTO public.inv_purchase_order_items (org_id, po_id, product_id, quantity, unit_cost) VALUES
      ($1, 'po-2026-001', 'ip-flour-20', 25, 14.00),
      ($1, 'po-2026-002', 'ip-oil-5',    36, 11.25)
     ON CONFLICT DO NOTHING`,
    [orgId],
  );

  await client.query(
    `INSERT INTO public.inv_reorder_playbooks (org_id, reorder_rules, approval_rules, preferred_carriers) VALUES
      ($1,
       'Trigger a reorder whenever stock_on_hand <= reorder_point. Prioritize SKUs with lead_time_days >= 5 first.',
       'POs up to $1,500 may be placed by staff; POs over $1,500 require manager approval before dispatch.',
       'Karachi Port Logistics (grains/oils), TCS Freight (spices/tea).')
     ON CONFLICT (org_id) DO NOTHING`,
    [orgId],
  );
}

async function seedCompany2(client: Client) {
  const orgId = "org-sample-lahore";
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

  await client.query(
    `INSERT INTO public.inv_suppliers (org_id, supplier_id, name, email, lead_time_days, payment_terms, notes) VALUES
      ($1, 'sup-punjab', 'Punjab Dairy & Produce', 'orders@punjabdairy.pk', 2, 'Net-7', 'Chilled dairy crates delivered every morning.'),
      ($1, 'sup-multan', 'Multan Orchard Co-op',   'sales@multanorchard.pk', 4, 'Net-15', 'Seasonal dried fruits and mango pulp.')
     ON CONFLICT DO NOTHING`,
    [orgId],
  );

  await client.query(
    `INSERT INTO public.inv_products (org_id, product_id, sku, name, category, supplier_id, unit_cost, stock_on_hand, reorder_point, reorder_qty) VALUES
      ($1, 'ip-lhr-milk',  'LHR-MILK-12', 'UHT Milk 1L Carton (12pk)', 'Dairy',   'sup-punjab', 16.00,  4, 15, 30),
      ($1, 'ip-lhr-mango', 'LHR-PULP-5',  'Chaunsa Mango Pulp 5kg',    'Produce', 'sup-multan', 22.00, 19, 10, 20)
     ON CONFLICT DO NOTHING`,
    [orgId],
  );

  await client.query(
    `INSERT INTO public.inv_reorder_playbooks (org_id, reorder_rules, approval_rules, preferred_carriers) VALUES
      ($1,
       'Keep at least 3 days of cold-chain dairy buffer; reorder immediately below 15 cartons.',
       'All Lahore Fresh POs require Branch Manager sign-off.',
       'Lahore Cold-Chain Express.')
     ON CONFLICT (org_id) DO NOTHING`,
    [orgId],
  );
}

async function main() {
  const client = new Client({ connectionString: loadDatabaseUrl() });
  await client.connect();
  try {
    await client.query("BEGIN");
    await seedCompany1(client);
    await seedCompany2(client);
    await client.query("COMMIT");
    console.log("Seeded Stockroom Inventory for 2 sample companies successfully.");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
