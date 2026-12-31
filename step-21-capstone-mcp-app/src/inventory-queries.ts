import type { SqlClient } from "./db";

export interface InventoryProduct {
  id: string;
  sku: string;
  name: string;
  category: string;
  unitCostCents: number;
  stockOnHand: number;
  reorderPoint: number;
  reorderQty: number;
  isLowStock: boolean;
  supplierId: string;
  supplierName: string;
  leadTimeDays: number;
}

export interface SupplierRecord {
  id: string;
  name: string;
  contactEmail: string;
  leadTimeDays: number;
  paymentTerms: string;
  notes: string;
}

export interface PoItemDetail {
  sku: string;
  productName: string;
  quantity: number;
  unitCostCents: number;
  lineTotalCents: number;
}

export interface PurchaseOrderDetail {
  poId: string;
  poCode: string;
  supplierId: string;
  supplierName: string;
  supplierEmail: string;
  status: "draft" | "ordered" | "received" | "cancelled";
  expectedDate: string;
  notes: string;
  totalCents: number;
  createdAt: string;
  updatedAt: string;
  items: PoItemDetail[];
}

export interface ReorderPlaybookRecord {
  orgId: string;
  reorderRules: string;
  approvalRules: string;
  preferredCarriers: string;
  updatedAt: string;
}

export interface InventoryKpiSummary {
  categories: string[];
  kpis: {
    totalSkus: number;
    totalUnits: number;
    totalStockValueCents: number;
    lowStockCount: number;
    openPoCount: number;
    pendingPoValueCents: number;
  };
  lowStockItems: Array<{
    sku: string;
    name: string;
    category: string;
    stockOnHand: number;
    reorderPoint: number;
    supplierName: string | null;
  }>;
  openPurchaseOrders: Array<{
    poCode: string;
    supplierName: string;
    status: string;
    totalCents: number;
    expectedDate: string | null;
  }>;
}

function dollarsToCents(val: unknown): number {
  return Math.round(Number(val ?? 0) * 100);
}

export async function listInventoryStock(
  client: SqlClient,
  opts: {
    lowStockOnly?: boolean;
    category?: string;
    search?: string;
    limit?: number;
  } = {},
): Promise<InventoryProduct[]> {
  const params: unknown[] = [];
  const clauses: string[] = [];

  if (opts.lowStockOnly) {
    clauses.push("p.stock_on_hand <= p.reorder_point");
  }
  if (opts.category && opts.category.trim().length > 0) {
    params.push(opts.category.trim());
    clauses.push(`LOWER(p.category) = LOWER($${params.length})`);
  }
  if (opts.search && opts.search.trim().length > 0) {
    params.push(`%${opts.search.trim()}%`);
    clauses.push(
      `(p.sku ILIKE $${params.length} OR p.name ILIKE $${params.length} OR s.name ILIKE $${params.length})`,
    );
  }

  const safeLimit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  params.push(safeLimit);

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const res = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    category: string;
    unit_cost: string;
    stock_on_hand: number;
    reorder_point: number;
    reorder_qty: number;
    supplier_id: string;
    supplier_name: string;
    lead_time_days: number;
  }>(
    `SELECT p.product_id, p.sku, p.name, p.category, p.unit_cost::text,
            p.stock_on_hand, p.reorder_point, p.reorder_qty,
            s.supplier_id, s.name AS supplier_name, s.lead_time_days
       FROM public.inv_products p
       JOIN public.inv_suppliers s
         ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
       ${whereSql}
      ORDER BY (p.stock_on_hand <= p.reorder_point) DESC, p.sku ASC
      LIMIT $${params.length}`,
    params,
  );

  return res.rows.map((r) => ({
    id: r.product_id,
    sku: r.sku,
    name: r.name,
    category: r.category,
    unitCostCents: dollarsToCents(r.unit_cost),
    stockOnHand: Number(r.stock_on_hand),
    reorderPoint: Number(r.reorder_point),
    reorderQty: Number(r.reorder_qty),
    isLowStock: Number(r.stock_on_hand) <= Number(r.reorder_point),
    supplierId: r.supplier_id,
    supplierName: r.supplier_name,
    leadTimeDays: Number(r.lead_time_days),
  }));
}

export async function getProductBySku(
  client: SqlClient,
  sku: string,
): Promise<InventoryProduct | null> {
  const res = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    category: string;
    unit_cost: string;
    stock_on_hand: number;
    reorder_point: number;
    reorder_qty: number;
    supplier_id: string;
    supplier_name: string;
    lead_time_days: number;
  }>(
    `SELECT p.product_id, p.sku, p.name, p.category, p.unit_cost::text,
            p.stock_on_hand, p.reorder_point, p.reorder_qty,
            s.supplier_id, s.name AS supplier_name, s.lead_time_days
       FROM public.inv_products p
       JOIN public.inv_suppliers s
         ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
      WHERE UPPER(p.sku) = UPPER($1)
      LIMIT 1`,
    [sku.trim()],
  );

  const r = res.rows[0];
  if (!r) return null;
  return {
    id: r.product_id,
    sku: r.sku,
    name: r.name,
    category: r.category,
    unitCostCents: dollarsToCents(r.unit_cost),
    stockOnHand: Number(r.stock_on_hand),
    reorderPoint: Number(r.reorder_point),
    reorderQty: Number(r.reorder_qty),
    isLowStock: Number(r.stock_on_hand) <= Number(r.reorder_point),
    supplierId: r.supplier_id,
    supplierName: r.supplier_name,
    leadTimeDays: Number(r.lead_time_days),
  };
}

export async function listSuppliers(client: SqlClient): Promise<SupplierRecord[]> {
  const res = await client.query<{
    supplier_id: string;
    name: string;
    email: string;
    lead_time_days: number;
    payment_terms: string;
    notes: string;
  }>(
    `SELECT supplier_id, name, email, lead_time_days, payment_terms, notes
       FROM public.inv_suppliers
      ORDER BY name ASC`,
  );

  return res.rows.map((r) => ({
    id: r.supplier_id,
    name: r.name,
    contactEmail: r.email,
    leadTimeDays: Number(r.lead_time_days),
    paymentTerms: r.payment_terms,
    notes: r.notes,
  }));
}

export async function recordStockMovement(
  client: SqlClient,
  input: {
    orgId: string;
    userId: string;
    sku: string;
    delta: number;
    reason: "receive_po" | "sale_dispatch" | "cycle_count" | "damaged" | "manual_adjustment";
    referenceCode?: string;
  },
): Promise<{
  movementId: string;
  sku: string;
  productName: string;
  previousStock: number;
  newStock: number;
  delta: number;
  reason: string;
}> {
  const prodRes = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    stock_on_hand: number;
  }>(
    `SELECT product_id, sku, name, stock_on_hand
       FROM public.inv_products
      WHERE UPPER(sku) = UPPER($1)
      FOR UPDATE`,
    [input.sku.trim()],
  );

  const product = prodRes.rows[0];
  if (!product) {
    throw new Error(`Product SKU "${input.sku}" not found in your company inventory.`);
  }

  const previousStock = Number(product.stock_on_hand);
  const newStock = previousStock + input.delta;
  if (newStock < 0) {
    throw new Error(
      `Insufficient stock for ${product.sku}: on hand is ${previousStock}, cannot apply delta ${input.delta}.`,
    );
  }

  const movementId = `mov_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await client.query(
    `UPDATE public.inv_products
        SET stock_on_hand = $1, updated_at = now()
      WHERE product_id = $2`,
    [newStock, product.product_id],
  );

  await client.query(
    `INSERT INTO public.inv_stock_movements (
       org_id, movement_id, product_id, delta, reason, reference_code, created_by_user_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.orgId,
      movementId,
      product.product_id,
      input.delta,
      input.reason,
      (input.referenceCode ?? "").trim().slice(0, 80),
      input.userId,
    ],
  );

  return {
    movementId,
    sku: product.sku,
    productName: product.name,
    previousStock,
    newStock,
    delta: input.delta,
    reason: input.reason,
  };
}

export async function getPurchaseOrderByCode(
  client: SqlClient,
  poCode: string,
): Promise<PurchaseOrderDetail | null> {
  const poRes = await client.query<{
    po_id: string;
    po_code: string;
    supplier_id: string;
    supplier_name: string;
    supplier_email: string;
    status: "draft" | "ordered" | "received" | "cancelled";
    expected_date: string;
    notes: string;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT po.po_id, po.po_code, po.supplier_id,
            s.name AS supplier_name, s.email AS supplier_email,
            po.status, po.expected_date::text, po.notes,
            po.created_at::text, po.updated_at::text
       FROM public.inv_purchase_orders po
       JOIN public.inv_suppliers s
         ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
      WHERE UPPER(po.po_code) = UPPER($1)
      LIMIT 1`,
    [poCode.trim()],
  );

  const po = poRes.rows[0];
  if (!po) return null;

  const itemsRes = await client.query<{
    sku: string;
    product_name: string;
    quantity: number;
    unit_cost: string;
  }>(
    `SELECT p.sku, p.name AS product_name, i.quantity, i.unit_cost::text
       FROM public.inv_purchase_order_items i
       JOIN public.inv_products p
         ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.po_id = $1
      ORDER BY p.sku ASC`,
    [po.po_id],
  );

  const items: PoItemDetail[] = itemsRes.rows.map((r) => {
    const unitCostCents = dollarsToCents(r.unit_cost);
    const quantity = Number(r.quantity);
    return {
      sku: r.sku,
      productName: r.product_name,
      quantity,
      unitCostCents,
      lineTotalCents: unitCostCents * quantity,
    };
  });

  const totalCents = items.reduce((sum, i) => sum + i.lineTotalCents, 0);

  return {
    poId: po.po_id,
    poCode: po.po_code,
    supplierId: po.supplier_id,
    supplierName: po.supplier_name,
    supplierEmail: po.supplier_email,
    status: po.status,
    expectedDate: po.expected_date,
    notes: po.notes,
    totalCents,
    createdAt: po.created_at,
    updatedAt: po.updated_at,
    items,
  };
}

export async function listPurchaseOrders(
  client: SqlClient,
  opts: { status?: "draft" | "ordered" | "received" | "cancelled"; limit?: number } = {},
): Promise<
  Array<{
    poCode: string;
    supplierName: string;
    status: string;
    expectedDate: string;
    totalCents: number;
    itemCount: number;
    createdAt: string;
  }>
> {
  const params: unknown[] = [];
  const clauses: string[] = [];
  if (opts.status) {
    params.push(opts.status);
    clauses.push(`po.status = $${params.length}`);
  }
  const safeLimit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
  params.push(safeLimit);

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const res = await client.query<{
    po_code: string;
    supplier_name: string;
    status: string;
    expected_date: string;
    total_dollars: string;
    item_count: string;
    created_at: string;
  }>(
    `SELECT po.po_code, s.name AS supplier_name, po.status,
            po.expected_date::text, po.created_at::text,
            COALESCE(SUM(i.quantity * i.unit_cost), 0)::text AS total_dollars,
            COUNT(i.product_id)::text AS item_count
       FROM public.inv_purchase_orders po
       JOIN public.inv_suppliers s
         ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
       LEFT JOIN public.inv_purchase_order_items i
         ON i.org_id = po.org_id AND i.po_id = po.po_id
       ${whereSql}
      GROUP BY po.po_id, po.po_code, s.name, po.status, po.expected_date, po.created_at
      ORDER BY po.created_at DESC
      LIMIT $${params.length}`,
    params,
  );

  return res.rows.map((r) => ({
    poCode: r.po_code,
    supplierName: r.supplier_name,
    status: r.status,
    expectedDate: r.expected_date,
    totalCents: dollarsToCents(r.total_dollars),
    itemCount: Number(r.item_count),
    createdAt: r.created_at,
  }));
}

export async function createPurchaseOrder(
  client: SqlClient,
  input: {
    orgId: string;
    userId: string;
    supplierId: string;
    notes?: string;
    items: Array<{ sku: string; quantity: number }>;
  },
): Promise<PurchaseOrderDetail> {
  const supRes = await client.query<{
    supplier_id: string;
    name: string;
    lead_time_days: number;
  }>(
    "SELECT supplier_id, name, lead_time_days FROM public.inv_suppliers WHERE supplier_id = $1 LIMIT 1",
    [input.supplierId.trim()],
  );
  const supplier = supRes.rows[0];
  if (!supplier) {
    throw new Error(`Supplier "${input.supplierId}" not found in your company.`);
  }

  const poId = `po_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const shortHex = crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
  const poCode = `PO-2026-${shortHex}`;
  const expectedDate = new Date(
    Date.now() + Number(supplier.lead_time_days) * 24 * 60 * 60 * 1000,
  )
    .toISOString()
    .slice(0, 10);

  await client.query(
    `INSERT INTO public.inv_purchase_orders (
       org_id, po_id, po_code, supplier_id, status, expected_date, notes, created_by_user_id
     ) VALUES ($1, $2, $3, $4, 'ordered', $5, $6, $7)`,
    [
      input.orgId,
      poId,
      poCode,
      supplier.supplier_id,
      expectedDate,
      (input.notes ?? "").trim().slice(0, 500),
      input.userId,
    ],
  );

  // Deduplicate SKUs in case caller passes same SKU twice
  const qtyBySku = new Map<string, number>();
  for (const line of input.items) {
    const key = line.sku.trim().toUpperCase();
    qtyBySku.set(key, (qtyBySku.get(key) ?? 0) + line.quantity);
  }

  for (const [sku, quantity] of qtyBySku.entries()) {
    const prod = await getProductBySku(client, sku);
    if (!prod) {
      throw new Error(`Product SKU "${sku}" not found in your company inventory.`);
    }
    await client.query(
      `INSERT INTO public.inv_purchase_order_items (
         org_id, po_id, product_id, quantity, unit_cost
       ) VALUES ($1, $2, $3, $4, $5)`,
      [input.orgId, poId, prod.id, quantity, (prod.unitCostCents / 100).toFixed(2)],
    );
  }

  const created = await getPurchaseOrderByCode(client, poCode);
  if (!created) {
    throw new Error("Failed to read back created purchase order.");
  }
  return created;
}

export async function receivePurchaseOrder(
  client: SqlClient,
  input: {
    orgId: string;
    userId: string;
    poCode: string;
  },
): Promise<PurchaseOrderDetail> {
  const poRes = await client.query<{
    po_id: string;
    po_code: string;
    status: string;
  }>(
    `SELECT po_id, po_code, status
       FROM public.inv_purchase_orders
      WHERE UPPER(po_code) = UPPER($1)
      FOR UPDATE`,
    [input.poCode.trim()],
  );
  const po = poRes.rows[0];
  if (!po) {
    throw new Error(`Purchase order "${input.poCode}" not found.`);
  }
  if (po.status === "received") {
    throw new Error(`Purchase order "${po.po_code}" has already been received.`);
  }
  if (po.status === "cancelled") {
    throw new Error(`Purchase order "${po.po_code}" is cancelled and cannot be received.`);
  }

  const linesRes = await client.query<{
    product_id: string;
    quantity: number;
  }>(
    `SELECT product_id, quantity
       FROM public.inv_purchase_order_items
      WHERE po_id = $1`,
    [po.po_id],
  );

  for (const line of linesRes.rows) {
    const qty = Number(line.quantity);
    await client.query(
      `UPDATE public.inv_products
          SET stock_on_hand = stock_on_hand + $1, updated_at = now()
        WHERE product_id = $2`,
      [qty, line.product_id],
    );
    const movementId = `mov_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await client.query(
      `INSERT INTO public.inv_stock_movements (
         org_id, movement_id, product_id, delta, reason, reference_code, created_by_user_id
       ) VALUES ($1, $2, $3, $4, 'receive_po', $5, $6)`,
      [input.orgId, movementId, line.product_id, qty, po.po_code, input.userId],
    );
  }

  await client.query(
    `UPDATE public.inv_purchase_orders
        SET status = 'received', approved_by_user_id = $1, updated_at = now()
      WHERE po_id = $2`,
    [input.userId, po.po_id],
  );

  const updated = await getPurchaseOrderByCode(client, po.po_code);
  if (!updated) {
    throw new Error("Failed to read back received purchase order.");
  }
  return updated;
}

export async function cancelPurchaseOrder(
  client: SqlClient,
  poCode: string,
): Promise<{ poCode: string; previousStatus: string; status: "cancelled" }> {
  const poRes = await client.query<{ po_id: string; po_code: string; status: string }>(
    `SELECT po_id, po_code, status
       FROM public.inv_purchase_orders
      WHERE UPPER(po_code) = UPPER($1)
      FOR UPDATE`,
    [poCode.trim()],
  );
  const po = poRes.rows[0];
  if (!po) {
    throw new Error(`Purchase order "${poCode}" not found.`);
  }
  if (po.status === "received") {
    throw new Error(`Purchase order "${po.po_code}" was already received and cannot be cancelled.`);
  }
  if (po.status === "cancelled") {
    return { poCode: po.po_code, previousStatus: "cancelled", status: "cancelled" };
  }

  await client.query(
    `UPDATE public.inv_purchase_orders
        SET status = 'cancelled', updated_at = now()
      WHERE po_id = $1`,
    [po.po_id],
  );

  return { poCode: po.po_code, previousStatus: po.status, status: "cancelled" };
}

export async function getInventoryKpis(
  client: SqlClient,
  category?: string,
): Promise<InventoryKpiSummary> {
  const catRes = await client.query<{ category: string }>(
    "SELECT DISTINCT category FROM public.inv_products ORDER BY category ASC",
  );
  const categories = catRes.rows.map((r) => r.category);

  const products = await listInventoryStock(client, { category, limit: 100 });
  const totalSkus = products.length;
  const totalUnits = products.reduce((sum, p) => sum + p.stockOnHand, 0);
  const totalStockValueCents = products.reduce(
    (sum, p) => sum + p.stockOnHand * p.unitCostCents,
    0,
  );
  const lowStockItems = products
    .filter((p) => p.isLowStock)
    .map((p) => ({
      sku: p.sku,
      name: p.name,
      category: p.category,
      stockOnHand: p.stockOnHand,
      reorderPoint: p.reorderPoint,
      supplierName: p.supplierName,
    }));

  const openPosRes = await client.query<{
    po_code: string;
    supplier_name: string;
    status: string;
    expected_date: string;
    total_dollars: string;
  }>(
    `SELECT po.po_code, s.name AS supplier_name, po.status,
            po.expected_date::text,
            COALESCE(SUM(i.quantity * i.unit_cost), 0)::text AS total_dollars
       FROM public.inv_purchase_orders po
       JOIN public.inv_suppliers s
         ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
       LEFT JOIN public.inv_purchase_order_items i
         ON i.org_id = po.org_id AND i.po_id = po.po_id
      WHERE po.status IN ('draft', 'ordered')
      GROUP BY po.po_id, po.po_code, s.name, po.status, po.expected_date
      ORDER BY po.expected_date ASC`,
  );

  const openPurchaseOrders = openPosRes.rows.map((r) => ({
    poCode: r.po_code,
    supplierName: r.supplier_name,
    status: r.status,
    totalCents: dollarsToCents(r.total_dollars),
    expectedDate: r.expected_date,
  }));

  const pendingPoValueCents = openPurchaseOrders.reduce((sum, po) => sum + po.totalCents, 0);

  return {
    categories,
    kpis: {
      totalSkus,
      totalUnits,
      totalStockValueCents,
      lowStockCount: lowStockItems.length,
      openPoCount: openPurchaseOrders.length,
      pendingPoValueCents,
    },
    lowStockItems,
    openPurchaseOrders,
  };
}

export async function getReorderPlaybook(
  client: SqlClient,
): Promise<ReorderPlaybookRecord | null> {
  const res = await client.query<{
    org_id: string;
    reorder_rules: string;
    approval_rules: string;
    preferred_carriers: string;
    updated_at: string;
  }>(
    `SELECT org_id, reorder_rules, approval_rules, preferred_carriers, updated_at::text
       FROM public.inv_reorder_playbooks
      LIMIT 1`,
  );
  const r = res.rows[0];
  if (!r) return null;
  return {
    orgId: r.org_id,
    reorderRules: r.reorder_rules,
    approvalRules: r.approval_rules,
    preferredCarriers: r.preferred_carriers,
    updatedAt: r.updated_at,
  };
}

export async function upsertReorderPlaybook(
  client: SqlClient,
  input: {
    orgId: string;
    reorderRules: string;
    approvalRules: string;
    preferredCarriers: string;
  },
): Promise<ReorderPlaybookRecord> {
  const res = await client.query<{
    org_id: string;
    reorder_rules: string;
    approval_rules: string;
    preferred_carriers: string;
    updated_at: string;
  }>(
    `INSERT INTO public.inv_reorder_playbooks (
       org_id, reorder_rules, approval_rules, preferred_carriers, updated_at
     ) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       reorder_rules = EXCLUDED.reorder_rules,
       approval_rules = EXCLUDED.approval_rules,
       preferred_carriers = EXCLUDED.preferred_carriers,
       updated_at = now()
     RETURNING org_id, reorder_rules, approval_rules, preferred_carriers, updated_at::text`,
    [
      input.orgId,
      input.reorderRules.trim().slice(0, 1500),
      input.approvalRules.trim().slice(0, 1500),
      input.preferredCarriers.trim().slice(0, 1000),
    ],
  );
  const r = res.rows[0];
  return {
    orgId: r.org_id,
    reorderRules: r.reorder_rules,
    approvalRules: r.approval_rules,
    preferredCarriers: r.preferred_carriers,
    updatedAt: r.updated_at,
  };
}
