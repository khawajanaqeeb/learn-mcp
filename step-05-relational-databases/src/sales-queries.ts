import type { Client } from "@neondatabase/serverless";
import { z } from "zod";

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
  client: Client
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
  client: Client,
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
  client: Client,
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
