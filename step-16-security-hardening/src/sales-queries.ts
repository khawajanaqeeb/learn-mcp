import { z } from "zod";
import type { SqlClient } from "./db";

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "order_status_summary",
  "repeat_customers",
  "slowest_products",
  "recent_orders",
] as const;

export const businessQuestionSchema = z.enum(BUSINESS_QUESTIONS);
export type BusinessQuestion = z.infer<typeof businessQuestionSchema>;

export const COMPARE_TOPICS = [
  "customer_cities",
  "total_paid_revenue",
  "product_catalog_vs_sale_price",
] as const;

export const compareTopicSchema = z.enum(COMPARE_TOPICS);
export type CompareTopic = z.infer<typeof compareTopicSchema>;

const PUBLIC_SALES_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
] as const;

export interface SchemaTableSummary {
  table: string;
  columns: Array<{ name: string; type: string; nullable: boolean }>;
  primaryKey: string[];
  foreignKeys: Array<{
    columns: string[];
    referencesTable: string;
    referencesColumns: string[];
  }>;
}

/**
 * Inspects Postgres information_schema for the 5 normalized 3NF sales tables.
 * Returns a compact structure (columns, PKs, FKs — no sample rows) so the
 * model's context stays clean.
 */
export async function fetchNormalizedSchema(
  client: SqlClient
): Promise<SchemaTableSummary[]> {
  const colsRes = await client.query<{
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
  }>(
    `SELECT table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])
     ORDER BY table_name, ordinal_position`,
    [PUBLIC_SALES_TABLES]
  );

  const pkRes = await client.query<{
    table_name: string;
    column_name: string;
  }>(
    `SELECT tc.table_name, kcu.column_name
     FROM information_schema.table_constraints tc
     INNER JOIN information_schema.key_column_usage kcu
       ON tc.constraint_name = kcu.constraint_name
      AND tc.table_schema = kcu.table_schema
     WHERE tc.table_schema = 'public'
       AND tc.constraint_type = 'PRIMARY KEY'
       AND tc.table_name = ANY($1::text[])
     ORDER BY tc.table_name, kcu.ordinal_position`,
    [PUBLIC_SALES_TABLES]
  );

  const fkRes = await client.query<{
    table_name: string;
    constraint_name: string;
    column_name: string;
    foreign_table_name: string;
    foreign_column_name: string;
  }>(
    `SELECT
       tc.table_name,
       tc.constraint_name,
       kcu.column_name,
       ccu.table_name AS foreign_table_name,
       ccu.column_name AS foreign_column_name
     FROM information_schema.table_constraints tc
     INNER JOIN information_schema.key_column_usage kcu
       ON tc.constraint_name = kcu.constraint_name
      AND tc.table_schema = kcu.table_schema
     INNER JOIN information_schema.referential_constraints rc
       ON tc.constraint_name = rc.constraint_name
      AND tc.table_schema = rc.constraint_schema
     INNER JOIN information_schema.key_column_usage ccu
       ON rc.unique_constraint_name = ccu.constraint_name
      AND rc.unique_constraint_schema = ccu.table_schema
      AND kcu.position_in_unique_constraint = ccu.ordinal_position
     WHERE tc.table_schema = 'public'
       AND tc.constraint_type = 'FOREIGN KEY'
       AND tc.table_name = ANY($1::text[])
     ORDER BY tc.table_name, tc.constraint_name, kcu.ordinal_position`,
    [PUBLIC_SALES_TABLES]
  );

  return PUBLIC_SALES_TABLES.map((table) => {
    const columns = colsRes.rows
      .filter((r) => r.table_name === table)
      .map((r) => ({
        name: r.column_name,
        type: r.data_type,
        nullable: r.is_nullable === "YES",
      }));

    const primaryKey = pkRes.rows
      .filter((r) => r.table_name === table)
      .map((r) => r.column_name);

    const fkGroups = new Map<
      string,
      {
        columns: string[];
        referencesTable: string;
        referencesColumns: string[];
      }
    >();

    for (const row of fkRes.rows.filter((r) => r.table_name === table)) {
      const existing = fkGroups.get(row.constraint_name);
      if (existing) {
        existing.columns.push(row.column_name);
        existing.referencesColumns.push(row.foreign_column_name);
      } else {
        fkGroups.set(row.constraint_name, {
          columns: [row.column_name],
          referencesTable: row.foreign_table_name,
          referencesColumns: [row.foreign_column_name],
        });
      }
    }

    return {
      table,
      columns,
      primaryKey,
      foreignKeys: Array.from(fkGroups.values()),
    };
  });
}

/**
 * Runs one of ten fixed, reviewed, parameterized SQL queries scoped strictly
 * to the verified company `orgId`. Never accepts SQL from the model.
 */
export async function runBusinessQuestion(
  client: SqlClient,
  orgId: string,
  question: BusinessQuestion,
  limit: number
): Promise<{ title: string; rows: Array<Record<string, unknown>> }> {
  switch (question) {
    case "monthly_revenue": {
      const res = await client.query(
        `SELECT
           to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
           COUNT(DISTINCT o.order_id)::int AS paid_orders,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM public.orders o
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 AND o.status = 'paid'
         GROUP BY date_trunc('month', o.order_date)
         ORDER BY month ASC
         LIMIT $2`,
        [orgId, limit]
      );
      return { title: "Monthly Paid Revenue", rows: res.rows };
    }

    case "top_products": {
      const res = await client.query(
        `SELECT
           p.sku,
           p.name AS product_name,
           c.name AS category,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM public.order_items oi
         INNER JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         INNER JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         INNER JOIN public.categories c
           ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE o.org_id = $1 AND o.status = 'paid'
         GROUP BY p.sku, p.name, c.name
         ORDER BY revenue DESC
         LIMIT $2`,
        [orgId, limit]
      );
      return { title: "Top Products by Paid Revenue", rows: res.rows };
    }

    case "best_customers": {
      const res = await client.query(
        `SELECT
           cust.name AS customer_name,
           cust.email,
           cust.city,
           COUNT(DISTINCT o.order_id)::int AS paid_orders,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS total_spent
         FROM public.customers cust
         INNER JOIN public.orders o
           ON o.org_id = cust.org_id AND o.customer_id = cust.customer_id
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cust.org_id = $1 AND o.status = 'paid'
         GROUP BY cust.customer_id, cust.name, cust.email, cust.city
         ORDER BY total_spent DESC
         LIMIT $2`,
        [orgId, limit]
      );
      return { title: "Best Customers by Paid Spend", rows: res.rows };
    }

    case "revenue_by_category": {
      const res = await client.query(
        `SELECT
           c.name AS category,
           c.manager_name,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM public.categories c
         INNER JOIN public.products p
           ON p.org_id = c.org_id AND p.category_id = c.category_id
         INNER JOIN public.order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         INNER JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         WHERE c.org_id = $1 AND o.status = 'paid'
         GROUP BY c.category_id, c.name, c.manager_name
         ORDER BY revenue DESC
         LIMIT $2`,
        [orgId, limit]
      );
      return { title: "Paid Revenue by Category", rows: res.rows };
    }

    case "revenue_by_city": {
      const res = await client.query(
        `SELECT
           cust.city,
           COUNT(DISTINCT cust.customer_id)::int AS customers,
           COUNT(DISTINCT o.order_id)::int AS paid_orders,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM public.customers cust
         INNER JOIN public.orders o
           ON o.org_id = cust.org_id AND o.customer_id = cust.customer_id
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cust.org_id = $1 AND o.status = 'paid'
         GROUP BY cust.city
         ORDER BY revenue DESC
         LIMIT $2`,
        [orgId, limit]
      );
      return { title: "Paid Revenue by Customer City", rows: res.rows };
    }

    case "average_order_value": {
      const res = await client.query(
        `WITH order_totals AS (
           SELECT
             o.order_id,
             SUM(oi.quantity * oi.unit_price) AS order_total
           FROM public.orders o
           INNER JOIN public.order_items oi
             ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1 AND o.status = 'paid'
           GROUP BY o.order_id
         )
         SELECT
           COUNT(*)::int AS paid_order_count,
           ROUND(COALESCE(SUM(order_total), 0), 2)::float8 AS total_revenue,
           ROUND(COALESCE(AVG(order_total), 0), 2)::float8 AS average_order_value
         FROM order_totals`,
        [orgId]
      );
      return { title: "Average Paid Order Value", rows: res.rows };
    }

    case "order_status_summary": {
      const res = await client.query(
        `SELECT
           o.status,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS total_value
         FROM public.orders o
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.status
         ORDER BY order_count DESC`,
        [orgId]
      );
      return { title: "Order Summary by Status", rows: res.rows };
    }

    case "repeat_customers": {
      const res = await client.query(
        `SELECT
           cust.name AS customer_name,
           cust.email,
           cust.city,
           COUNT(o.order_id)::int AS order_count
         FROM public.customers cust
         INNER JOIN public.orders o
           ON o.org_id = cust.org_id AND o.customer_id = cust.customer_id
         WHERE cust.org_id = $1
         GROUP BY cust.customer_id, cust.name, cust.email, cust.city
         HAVING COUNT(o.order_id) >= 2
         ORDER BY order_count DESC, cust.name ASC
         LIMIT $2`,
        [orgId, limit]
      );
      return { title: "Repeat Customers (2+ Orders)", rows: res.rows };
    }

    case "slowest_products": {
      const res = await client.query(
        `SELECT
           p.sku,
           p.name AS product_name,
           COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
           ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
         FROM public.products p
         LEFT JOIN public.order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         LEFT JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id AND o.status = 'paid'
         WHERE p.org_id = $1
         GROUP BY p.product_id, p.sku, p.name
         ORDER BY units_sold ASC, revenue ASC
         LIMIT $2`,
        [orgId, limit]
      );
      return { title: "Slowest-Moving Products", rows: res.rows };
    }

    case "recent_orders": {
      const res = await client.query(
        `SELECT
           o.order_code,
           o.order_date::text AS order_date,
           o.status,
           cust.name AS customer_name,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS order_total
         FROM public.orders o
         INNER JOIN public.customers cust
           ON cust.org_id = o.org_id AND cust.customer_id = o.customer_id
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.order_id, o.order_code, o.order_date, o.status, cust.name
         ORDER BY o.order_date DESC, o.order_code DESC
         LIMIT $2`,
        [orgId, limit]
      );
      return { title: "Most Recent Orders", rows: res.rows };
    }
  }
}

/**
 * Compares staging.flat_sales against the normalized 3NF tables for the
 * signed-in company, surfacing concrete anomalies in the flat spreadsheet.
 */
export async function runDesignComparison(
  client: SqlClient,
  orgId: string,
  topic: CompareTopic
): Promise<{
  topic: CompareTopic;
  flatResult: Array<Record<string, unknown>>;
  normalizedResult: Array<Record<string, unknown>>;
  anomalyExplanation: string;
}> {
  switch (topic) {
    case "customer_cities": {
      const flat = await client.query(
        `SELECT
           customer_name,
           customer_email,
           ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities_found,
           COUNT(DISTINCT customer_city)::int AS distinct_city_count
         FROM staging.flat_sales
         GROUP BY customer_name, customer_email
         ORDER BY distinct_city_count DESC, customer_name ASC`
      );
      const norm = await client.query(
        `SELECT name AS customer_name, email AS customer_email, city
         FROM public.customers
         WHERE org_id = $1
         ORDER BY name ASC`,
        [orgId]
      );
      return {
        topic,
        flatResult: flat.rows,
        normalizedResult: norm.rows,
        anomalyExplanation:
          "Update anomaly: In staging.flat_sales, customer_city is repeated on every order line. When Karachi Foods moved to Lahore in July, older rows kept 'Karachi', leaving the same customer with two conflicting cities. In 3NF, public.customers stores each customer once, so every order sees one consistent city.",
      };
    }

    case "total_paid_revenue": {
      // Naive query against flat_sales can only sum rows that don't have comma-separated lists
      const flat = await client.query(
        `SELECT
           COUNT(*) FILTER (WHERE order_status = 'paid')::int AS total_paid_rows,
           COUNT(*) FILTER (WHERE order_status = 'paid' AND quantity LIKE '%,%')::int AS unparseable_multi_item_rows,
           ROUND(
             SUM(
               CASE
                 WHEN order_status = 'paid' AND quantity NOT LIKE '%,%' AND unit_price NOT LIKE '%,%'
                 THEN quantity::numeric * unit_price::numeric
                 ELSE 0
               END
             ),
             2
           )::float8 AS naive_flat_revenue
         FROM staging.flat_sales`
      );
      const norm = await client.query(
        `SELECT
           COUNT(DISTINCT o.order_id)::int AS paid_orders,
           COUNT(*)::int AS paid_order_lines,
           ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS accurate_3nf_revenue
         FROM public.orders o
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 AND o.status = 'paid'`,
        [orgId]
      );
      return {
        topic,
        flatResult: flat.rows,
        normalizedResult: norm.rows,
        anomalyExplanation:
          "1NF violation: In staging.flat_sales, 2 paid orders (ORD-2026-003 and ORD-2026-011) pack multiple products, quantities ('10, 8'), and prices ('24.00, 14.50') into text cells. A standard SQL sum skips or crashes on those rows, undercounting revenue. After 1NF/3NF normalization, every line is atomic with numeric types, so the total is exact.",
      };
    }

    case "product_catalog_vs_sale_price": {
      const flat = await client.query(
        `SELECT
           product_sku,
           product_name,
           ARRAY_AGG(DISTINCT unit_price ORDER BY unit_price) AS prices_in_flat_table
         FROM staging.flat_sales
         WHERE product_sku = 'SKU-RICE-10'
         GROUP BY product_sku, product_name`
      );
      const norm = await client.query(
        `SELECT
           p.sku,
           p.name AS product_name,
           p.catalog_price::float8 AS current_catalog_price,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS actual_historical_revenue,
           ROUND(SUM(oi.quantity * p.catalog_price), 2)::float8 AS wrong_if_recomputed_from_catalog
         FROM public.products p
         INNER JOIN public.order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         INNER JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         WHERE p.org_id = $1 AND p.sku = 'SKU-RICE-10' AND o.status = 'paid'
         GROUP BY p.product_id, p.sku, p.name, p.catalog_price`,
        [orgId]
      );
      return {
        topic,
        flatResult: flat.rows,
        normalizedResult: norm.rows,
        anomalyExplanation:
          "Copy kept on purpose: Basmati Rice 10kg rose from $24.00 to $26.50 in July. Because order_items deliberately stores unit_price at sale time (instead of looking up products.catalog_price), historical paid revenue stays accurate instead of being retroactively inflated by the July price increase.",
      };
    }
  }
}

export const orderStatusSchema = z.enum(["paid", "pending", "cancelled"]);
export type OrderStatus = z.infer<typeof orderStatusSchema>;

export const summaryGroupBySchema = z.enum(["month", "product", "customer"]);
export type SummaryGroupBy = z.infer<typeof summaryGroupBySchema>;

export interface OrderSummaryRow {
  orderId: string;
  orderCode: string;
  orderDate: string;
  status: string;
  customerName: string;
  customerEmail: string;
  itemCount: number;
  orderTotal: number;
}

export interface ListOrdersFilters {
  startDate?: string;
  endDate?: string;
  customerName?: string;
  productSku?: string;
  status?: OrderStatus;
  limit: number;
  cursor?: string;
}

function encodeOrderCursor(orderDate: string, orderId: string): string {
  return btoa(JSON.stringify({ d: orderDate, i: orderId }));
}

export function decodeOrderCursor(
  cursor: string
): { orderDate: string; orderId: string } | null {
  try {
    const parsed = JSON.parse(atob(cursor)) as { d?: unknown; i?: unknown };
    if (
      typeof parsed.d === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.d) &&
      typeof parsed.i === "string" &&
      parsed.i.length > 0
    ) {
      return { orderDate: parsed.d, orderId: parsed.i };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Paginated, filtered order list using keyset cursor pagination on
 * (order_date DESC, order_id DESC) and explicit `org_id = $1` filtering
 * backed by Forced RLS.
 */
export async function listOrders(
  client: SqlClient,
  orgId: string,
  filters: ListOrdersFilters
): Promise<{
  orders: OrderSummaryRow[];
  nextCursor: string | null;
  totalReturned: number;
}> {
  const params: unknown[] = [orgId];
  const whereClauses: string[] = ["o.org_id = $1"];

  if (filters.startDate) {
    params.push(filters.startDate);
    whereClauses.push(`o.order_date >= $${params.length}::date`);
  }
  if (filters.endDate) {
    params.push(filters.endDate);
    whereClauses.push(`o.order_date <= $${params.length}::date`);
  }
  if (filters.status) {
    params.push(filters.status);
    whereClauses.push(`o.status = $${params.length}`);
  }
  if (filters.customerName) {
    params.push(`%${filters.customerName}%`);
    whereClauses.push(`cust.name ILIKE $${params.length}`);
  }
  if (filters.productSku) {
    params.push(filters.productSku);
    whereClauses.push(
      `EXISTS (
         SELECT 1
         FROM public.order_items oi2
         INNER JOIN public.products p2
           ON p2.org_id = oi2.org_id AND p2.product_id = oi2.product_id
         WHERE oi2.org_id = o.org_id
           AND oi2.order_id = o.order_id
           AND p2.sku = $${params.length}
       )`
    );
  }
  if (filters.cursor) {
    const decoded = decodeOrderCursor(filters.cursor);
    if (!decoded) {
      throw new Error(
        "Invalid pagination cursor. Omit cursor to start from the first page."
      );
    }
    params.push(decoded.orderDate, decoded.orderId);
    whereClauses.push(
      `(o.order_date, o.order_id) < ($${params.length - 1}::date, $${params.length})`
    );
  }

  // Fetch limit + 1 rows to know whether another page exists
  params.push(filters.limit + 1);
  const limitParam = `$${params.length}`;

  const res = await client.query<{
    order_id: string;
    order_code: string;
    order_date: string;
    status: string;
    customer_name: string;
    customer_email: string;
    item_count: number;
    order_total: number;
  }>(
    `SELECT
       o.order_id,
       o.order_code,
       o.order_date::text AS order_date,
       o.status,
       cust.name AS customer_name,
       cust.email AS customer_email,
       COUNT(oi.product_id)::int AS item_count,
       ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS order_total
     FROM public.orders o
     INNER JOIN public.customers cust
       ON cust.org_id = o.org_id AND cust.customer_id = o.customer_id
     LEFT JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${whereClauses.join(" AND ")}
     GROUP BY o.order_id, o.order_code, o.order_date, o.status, cust.name, cust.email
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT ${limitParam}`,
    params
  );

  const hasMore = res.rows.length > filters.limit;
  const pageRows = hasMore ? res.rows.slice(0, filters.limit) : res.rows;

  const orders: OrderSummaryRow[] = pageRows.map((r) => ({
    orderId: r.order_id,
    orderCode: r.order_code,
    orderDate: r.order_date,
    status: r.status,
    customerName: r.customer_name,
    customerEmail: r.customer_email,
    itemCount: r.item_count,
    orderTotal: r.order_total,
  }));

  const last = orders[orders.length - 1];
  const nextCursor =
    hasMore && last ? encodeOrderCursor(last.orderDate, last.orderId) : null;

  return {
    orders,
    nextCursor,
    totalReturned: orders.length,
  };
}

/**
 * Compact paid-sales summary grouped by month, product, or customer, reusing
 * our fixed parameterized business-question queries.
 */
export async function getSalesSummary(
  client: SqlClient,
  orgId: string,
  groupBy: SummaryGroupBy,
  limit: number
): Promise<{
  groupBy: SummaryGroupBy;
  title: string;
  grandTotalPaidRevenue: number;
  rows: Array<Record<string, unknown>>;
}> {
  const question: BusinessQuestion =
    groupBy === "month"
      ? "monthly_revenue"
      : groupBy === "product"
        ? "top_products"
        : "best_customers";

  const [{ title, rows }, totalRes] = await Promise.all([
    runBusinessQuestion(client, orgId, question, limit),
    client.query<{ total: number }>(
      `SELECT ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS total
       FROM public.orders o
       INNER JOIN public.order_items oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1 AND o.status = 'paid'`,
      [orgId]
    ),
  ]);

  return {
    groupBy,
    title,
    grandTotalPaidRevenue: totalRes.rows[0]?.total ?? 0,
    rows,
  };
}

export interface CreateOrderInput {
  customerEmail: string;
  orderDate?: string;
  status: "pending" | "paid";
  items: Array<{ sku: string; quantity: number }>;
}

export interface CreatedOrderResult {
  orderId: string;
  orderCode: string;
  orderDate: string;
  status: string;
  customerName: string;
  customerEmail: string;
  items: Array<{
    sku: string;
    productName: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }>;
  orderTotal: number;
}

/**
 * Inserts a new order and all of its order_items inside the caller's active
 * `forTenant` transaction, copying each product's current `catalog_price` into
 * `order_items.unit_price`.
 *
 * Returns identical "not found" errors whether a customer or SKU is missing or
 * belongs to another company (Book Lesson 19.10).
 */
export async function createOrder(
  client: SqlClient,
  orgId: string,
  input: CreateOrderInput
): Promise<
  { ok: true; order: CreatedOrderResult } | { ok: false; error: string }
> {
  // Reject duplicate SKUs cleanly before touching the database
  const seenSkus = new Set<string>();
  for (const item of input.items) {
    if (seenSkus.has(item.sku)) {
      return {
        ok: false,
        error: `Duplicate product SKU "${item.sku}" in items. Combine quantities for the same SKU into one line.`,
      };
    }
    seenSkus.add(item.sku);
  }

  // 1. Verify customer exists in THIS company (identical error if missing or in another company)
  const custRes = await client.query<{
    customer_id: string;
    name: string;
    email: string;
  }>(
    `SELECT customer_id, name, email
     FROM public.customers
     WHERE org_id = $1 AND lower(email) = lower($2)
     LIMIT 1`,
    [orgId, input.customerEmail]
  );
  const customer = custRes.rows[0];
  if (!customer) {
    return {
      ok: false,
      error: `Customer not found for email "${input.customerEmail}". Check the email address or use answer_business_question(best_customers) to see existing customers.`,
    };
  }

  // 2. Verify every requested product SKU exists in THIS company & fetch current catalog_price
  const skus = input.items.map((i) => i.sku);
  const prodRes = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    catalog_price: string;
  }>(
    `SELECT product_id, sku, name, catalog_price::text AS catalog_price
     FROM public.products
     WHERE org_id = $1 AND sku = ANY($2::text[])`,
    [orgId, skus]
  );

  const prodBySku = new Map(prodRes.rows.map((p) => [p.sku, p]));
  for (const sku of skus) {
    if (!prodBySku.has(sku)) {
      return {
        ok: false,
        error: `Product not found for SKU "${sku}". Use answer_business_question(top_products) to see valid product SKUs.`,
      };
    }
  }

  // 3. Insert order header + all order_items atomically in the active transaction
  const orderId = `ord-${crypto.randomUUID().slice(0, 8)}`;
  const orderDate =
    input.orderDate ?? new Date().toISOString().slice(0, 10);
  const year = orderDate.slice(0, 4);
  const orderCode = `ORD-${year}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;

  await client.query(
    `INSERT INTO public.orders (org_id, order_id, order_code, customer_id, order_date, status)
     VALUES ($1, $2, $3, $4, $5::date, $6)`,
    [orgId, orderId, orderCode, customer.customer_id, orderDate, input.status]
  );

  const createdItems: CreatedOrderResult["items"] = [];
  let orderTotal = 0;

  for (const item of input.items) {
    const prod = prodBySku.get(item.sku)!;
    const unitPrice = Number(prod.catalog_price);
    const lineTotal = Math.round(unitPrice * item.quantity * 100) / 100;
    orderTotal = Math.round((orderTotal + lineTotal) * 100) / 100;

    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, orderId, prod.product_id, item.quantity, prod.catalog_price]
    );

    createdItems.push({
      sku: prod.sku,
      productName: prod.name,
      quantity: item.quantity,
      unitPrice,
      lineTotal,
    });
  }

  return {
    ok: true,
    order: {
      orderId,
      orderCode,
      orderDate,
      status: input.status,
      customerName: customer.name,
      customerEmail: customer.email,
      items: createdItems,
      orderTotal,
    },
  };
}

/**
 * Cancels an existing order for this company inside `forTenant` (Forced RLS).
 * Returns identical "not found" error whether the order is missing or belongs
 * to another company.
 */
export async function cancelOrderInDb(
  client: SqlClient,
  orgId: string,
  orderCode: string,
): Promise<
  | {
      ok: true;
      orderId: string;
      orderCode: string;
      previousStatus: string;
      status: "cancelled";
    }
  | { ok: false; error: string }
> {
  const existing = await client.query<{
    order_id: string;
    order_code: string;
    status: string;
  }>(
    `SELECT order_id, order_code, status
       FROM public.orders
      WHERE org_id = $1 AND order_code = $2
      LIMIT 1`,
    [orgId, orderCode],
  );

  const row = existing.rows[0];
  if (!row) {
    return {
      ok: false,
      error: `Order not found for code "${orderCode}".`,
    };
  }

  await client.query(
    `UPDATE public.orders
        SET status = 'cancelled'
      WHERE org_id = $1 AND order_id = $2`,
    [orgId, row.order_id],
  );

  return {
    ok: true,
    orderId: row.order_id,
    orderCode: row.order_code,
    previousStatus: row.status,
    status: "cancelled",
  };
}

export interface CompanySettings {
  currency: string;
  fiscalYearStartMonth: number;
  highValueThreshold: number;
  updatedAt: string;
}

const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  highValueThreshold: 500,
  updatedAt: new Date(0).toISOString(),
};

export async function getCompanySettingsFromDb(
  client: SqlClient,
  orgId: string
): Promise<CompanySettings> {
  const res = await client.query<{
    currency: string;
    fiscal_year_start_month: number;
    high_value_threshold: string;
    updated_at: string;
  }>(
    `SELECT
       currency,
       fiscal_year_start_month,
       high_value_threshold::text AS high_value_threshold,
       updated_at::text AS updated_at
     FROM public.company_settings
     WHERE org_id = $1
     LIMIT 1`,
    [orgId]
  );

  const row = res.rows[0];
  if (!row) {
    return { ...DEFAULT_COMPANY_SETTINGS };
  }

  return {
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    highValueThreshold: Number(row.high_value_threshold),
    updatedAt: row.updated_at,
  };
}

export async function upsertCompanySettingsInDb(
  client: SqlClient,
  orgId: string,
  input: {
    currency: string;
    fiscalYearStartMonth: number;
    highValueThreshold: number;
  }
): Promise<CompanySettings> {
  const res = await client.query<{
    currency: string;
    fiscal_year_start_month: number;
    high_value_threshold: string;
    updated_at: string;
  }>(
    `INSERT INTO public.company_settings (
       org_id, currency, fiscal_year_start_month, high_value_threshold, updated_at
     )
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
       high_value_threshold = EXCLUDED.high_value_threshold,
       updated_at = now()
     RETURNING
       currency,
       fiscal_year_start_month,
       high_value_threshold::text AS high_value_threshold,
       updated_at::text AS updated_at`,
    [
      orgId,
      input.currency.toUpperCase(),
      input.fiscalYearStartMonth,
      input.highValueThreshold,
    ]
  );

  const row = res.rows[0]!;
  return {
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    highValueThreshold: Number(row.high_value_threshold),
    updatedAt: row.updated_at,
  };
}

export interface OrderFormCatalog {
  customers: Array<{
    name: string;
    email: string;
    city: string;
  }>;
  products: Array<{
    sku: string;
    name: string;
    catalogPrice: number;
  }>;
}

/**
 * Fetches a compact, tenant-scoped list of customers and products for the
 * interactive OrderForm widget (capped at 50 rows each for payload safety).
 */
export async function getOrderFormCatalog(
  client: SqlClient,
  orgId: string
): Promise<OrderFormCatalog> {
  const [custRes, prodRes] = await Promise.all([
    client.query<{ name: string; email: string; city: string }>(
      `SELECT name, email, city
       FROM public.customers
       WHERE org_id = $1
       ORDER BY name ASC
       LIMIT 50`,
      [orgId]
    ),
    client.query<{ sku: string; name: string; catalog_price: number }>(
      `SELECT sku, name, catalog_price::float8 AS catalog_price
       FROM public.products
       WHERE org_id = $1
       ORDER BY name ASC
       LIMIT 50`,
      [orgId]
    ),
  ]);

  return {
    customers: custRes.rows.map((c) => ({
      name: c.name,
      email: c.email,
      city: c.city,
    })),
    products: prodRes.rows.map((p) => ({
      sku: p.sku,
      name: p.name,
      catalogPrice: Number(p.catalog_price),
    })),
  };
}
