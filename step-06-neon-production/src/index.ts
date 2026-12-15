import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth, resolveBaseUrl } from "./auth";
import {
  getAuthContext,
  resolveAuthContext,
  runWithAuthContext,
} from "./auth-context";
import {
  renderConsentPage,
  renderSelectOrgPage,
  renderSignInPage,
} from "./auth-pages";
import { forTenant } from "./db";
import {
  businessQuestionSchema,
  compareTopicSchema,
  createOrder,
  fetchNormalizedSchema,
  getSalesSummary,
  listOrders,
  orderStatusSchema,
  runBusinessQuestion,
  runDesignComparison,
  summaryGroupBySchema,
} from "./sales-queries";

const listCompanyMembersInputSchema = z.object({});

const companyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

const listCompanyMembersOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  members: z.array(companyMemberSchema),
  totalMembers: z.number().int().nonnegative(),
});

const describeSchemaInputSchema = z.object({});

const describeSchemaOutputSchema = z.object({
  organizationId: z.string(),
  tables: z.array(
    z.object({
      table: z.string(),
      columns: z.array(
        z.object({
          name: z.string(),
          type: z.string(),
          nullable: z.boolean(),
        })
      ),
      primaryKey: z.array(z.string()),
      foreignKeys: z.array(
        z.object({
          columns: z.array(z.string()),
          referencesTable: z.string(),
          referencesColumns: z.array(z.string()),
        })
      ),
    })
  ),
  designNotes: z.array(z.string()),
});

const answerBusinessQuestionInputSchema = z.object({
  question: businessQuestionSchema.describe(
    "Named sales question to answer with a fixed, parameterized SQL query scoped to your company."
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(12)
    .describe("Maximum number of result rows to return (1 to 50, default 12)."),
});

const answerBusinessQuestionOutputSchema = z.object({
  organizationId: z.string(),
  question: businessQuestionSchema,
  title: z.string(),
  rowCount: z.number().int().nonnegative(),
  rows: z.array(z.record(z.string(), z.unknown())),
});

const compareDesignsInputSchema = z.object({
  topic: compareTopicSchema
    .default("customer_cities")
    .describe(
      "Which anomaly to compare between staging.flat_sales and the 3NF tables: 'customer_cities' (update anomaly), 'total_paid_revenue' (1NF multi-value cell flaw), or 'product_catalog_vs_sale_price' (copy kept on purpose)."
    ),
});

const compareDesignsOutputSchema = z.object({
  organizationId: z.string(),
  topic: compareTopicSchema,
  flatResult: z.array(z.record(z.string(), z.unknown())),
  normalizedResult: z.array(z.record(z.string(), z.unknown())),
  anomalyExplanation: z.string(),
});

const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;

const listOrdersInputSchema = z.object({
  startDate: z
    .string()
    .regex(isoDateRegex, "Use YYYY-MM-DD format (e.g. 2026-01-01).")
    .optional()
    .describe("Optional inclusive start date filter (YYYY-MM-DD)."),
  endDate: z
    .string()
    .regex(isoDateRegex, "Use YYYY-MM-DD format (e.g. 2026-12-31).")
    .optional()
    .describe("Optional inclusive end date filter (YYYY-MM-DD)."),
  customerName: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Optional customer name substring filter (case-insensitive)."),
  productSku: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .optional()
    .describe("Optional exact product SKU filter (e.g. 'SKU-RICE-10')."),
  status: orderStatusSchema
    .optional()
    .describe("Optional order status filter: 'paid', 'pending', or 'cancelled'."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("Maximum orders per page (1 to 50, default 10)."),
  cursor: z
    .string()
    .min(1)
    .optional()
    .describe("Pagination cursor returned by the previous list_orders call."),
});

const listOrdersOutputSchema = z.object({
  organizationId: z.string(),
  orders: z.array(
    z.object({
      orderId: z.string(),
      orderCode: z.string(),
      orderDate: z.string(),
      status: z.string(),
      customerName: z.string(),
      customerEmail: z.string(),
      itemCount: z.number().int().nonnegative(),
      orderTotal: z.number(),
    })
  ),
  nextCursor: z.string().nullable(),
  totalReturned: z.number().int().nonnegative(),
});

const getSalesSummaryInputSchema = z.object({
  groupBy: summaryGroupBySchema.describe(
    "How to group paid sales totals: 'month', 'product', or 'customer'."
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(12)
    .describe("Maximum summary rows to return (1 to 50, default 12)."),
});

const getSalesSummaryOutputSchema = z.object({
  organizationId: z.string(),
  groupBy: summaryGroupBySchema,
  title: z.string(),
  grandTotalPaidRevenue: z.number(),
  rowCount: z.number().int().nonnegative(),
  rows: z.array(z.record(z.string(), z.unknown())),
});

const createOrderInputSchema = z.object({
  customerEmail: z
    .string()
    .trim()
    .email("Provide a valid customer email address.")
    .describe("Email of an existing customer in your company (e.g. 'ali@karachifoods.pk')."),
  orderDate: z
    .string()
    .regex(isoDateRegex, "Use YYYY-MM-DD format (e.g. 2026-12-15).")
    .optional()
    .describe("Optional order date (YYYY-MM-DD). Defaults to today's UTC date."),
  status: z
    .enum(["pending", "paid"])
    .default("pending")
    .describe("Initial order status: 'pending' (default) or 'paid'."),
  items: z
    .array(
      z.object({
        sku: z
          .string()
          .trim()
          .min(1)
          .max(40)
          .describe("Product SKU (e.g. 'SKU-RICE-10')."),
        quantity: z
          .number()
          .int()
          .min(1, "Quantity must be at least 1.")
          .max(10000, "Quantity must be 10,000 or fewer.")
          .describe("Positive whole-number quantity to order."),
      })
    )
    .min(1, "Include at least one line item.")
    .max(25, "An order can have at most 25 line items.")
    .describe("Line items to include in the order (each SKU listed once)."),
});

const createOrderOutputSchema = z.object({
  organizationId: z.string(),
  order: z.object({
    orderId: z.string(),
    orderCode: z.string(),
    orderDate: z.string(),
    status: z.string(),
    customerName: z.string(),
    customerEmail: z.string(),
    items: z.array(
      z.object({
        sku: z.string(),
        productName: z.string(),
        quantity: z.number().int().positive(),
        unitPrice: z.number(),
        lineTotal: z.number(),
      })
    ),
    orderTotal: z.number(),
  }),
});

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members (Admin Only)",
      description:
        "List all team members and their roles in your currently connected Stockroom company. Admin-only tool: regular members receive a 403 Forbidden error.",
      inputSchema: listCompanyMembersInputSchema,
      outputSchema: listCompanyMembersOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const { orgId, role } = getAuthContext();

      if (role !== "admin" && role !== "owner") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: Only company admins can call list_company_members. Your current role is "${role}". Ask a company admin if you need the team roster.`,
            },
          ],
        };
      }

      const org = await env.AUTH_DB.prepare(
        "SELECT id, name FROM organization WHERE id = ? LIMIT 1"
      )
        .bind(orgId)
        .first<{ id: string; name: string }>();

      const result = await env.AUTH_DB.prepare(
        `SELECT m.userId, u.name, u.email, m.role, m.createdAt AS joinedAt
         FROM member m
         INNER JOIN user u ON u.id = m.userId
         WHERE m.organizationId = ?
         ORDER BY m.createdAt ASC`
      )
        .bind(orgId)
        .all<{
          userId: string;
          name: string;
          email: string;
          role: string;
          joinedAt: string;
        }>();

      const members = result.results.map((row) => ({
        userId: row.userId,
        name: row.name,
        email: row.email,
        role: row.role,
        joinedAt: String(row.joinedAt),
      }));

      const organizationName = org?.name ?? orgId;
      const text = [
        `Company "${organizationName}" has ${members.length} member(s):`,
        ...members.map((m) => `- ${m.name} (${m.email}) — ${m.role}`),
      ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: orgId,
          organizationName,
          members,
          totalMembers: members.length,
        },
      };
    }
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Database Schema",
      description:
        "Inspect Stockroom's normalized 3NF sales database schema in Neon Postgres (tables, columns, primary keys, and foreign keys). Use this when the user asks how the sales database is designed, how tables relate, or how multi-tenant keys work.",
      inputSchema: describeSchemaInputSchema,
      outputSchema: describeSchemaOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const { orgId } = getAuthContext();
      const tables = await forTenant(env, orgId, (client) =>
        fetchNormalizedSchema(client)
      );

      const designNotes = [
        "Normalized to 3NF across five tables: customers, categories, products, orders, and order_items.",
        "Every table includes org_id in its primary key and in every composite foreign key so no company can reference another company's rows.",
        "order_items.unit_price is a deliberate copy kept on purpose (breaking strict 3NF) so historical order totals stay unchanged when products.catalog_price changes later.",
      ];

      const text = [
        `Stockroom 3NF Sales Schema (${tables.length} tables, tenant-scoped by org_id):`,
        ...tables.map((t) => {
          const pk = t.primaryKey.join(", ");
          const fks =
            t.foreignKeys.length === 0
              ? "none"
              : t.foreignKeys
                  .map(
                    (fk) =>
                      `(${fk.columns.join(", ")}) -> ${fk.referencesTable}(${fk.referencesColumns.join(", ")})`
                  )
                  .join("; ");
          return `- ${t.table}: ${t.columns.length} columns | PK(${pk}) | FK: ${fks}`;
        }),
        "",
        ...designNotes.map((n) => `Note: ${n}`),
      ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: orgId,
          tables,
          designNotes,
        },
      };
    }
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Sales Business Question",
      description:
        "Answer one of ten named Stockroom sales questions (monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, average_order_value, order_status_summary, repeat_customers, slowest_products, recent_orders) using fixed, parameterized SQL scoped to the signed-in user's company. Never accepts raw SQL.",
      inputSchema: answerBusinessQuestionInputSchema,
      outputSchema: answerBusinessQuestionOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      const { orgId } = getAuthContext();
      const result = await forTenant(env, orgId, (client) =>
        runBusinessQuestion(client, orgId, question, limit)
      );

      const text =
        result.rows.length === 0
          ? `${result.title}: no sales rows found for your company (org_id: ${orgId}). Seed sample sales with \`npm run db:seed -- ${orgId}\`.`
          : [
              `${result.title} (${result.rows.length} row(s)):`,
              ...result.rows.map((r) => `- ${JSON.stringify(r)}`),
            ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: orgId,
          question,
          title: result.title,
          rowCount: result.rows.length,
          rows: result.rows,
        },
      };
    }
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat Spreadsheet vs 3NF Schema",
      description:
        "Run the same sales question against both the legacy flat spreadsheet (staging.flat_sales) and the normalized 3NF tables, and explain the exact anomaly the flat design causes (customer_cities update anomaly, total_paid_revenue 1NF multi-value flaw, or product_catalog_vs_sale_price copy kept on purpose).",
      inputSchema: compareDesignsInputSchema,
      outputSchema: compareDesignsOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ topic }) => {
      const { orgId } = getAuthContext();
      const comparison = await forTenant(env, orgId, (client) =>
        runDesignComparison(client, orgId, topic)
      );

      const text = [
        `Design Comparison — ${topic}:`,
        `Flat spreadsheet (staging.flat_sales): ${JSON.stringify(comparison.flatResult)}`,
        `Normalized 3NF tables (org_id=${orgId}): ${JSON.stringify(comparison.normalizedResult)}`,
        `Why it differs: ${comparison.anomalyExplanation}`,
      ].join("\n\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: orgId,
          ...comparison,
        },
      };
    }
  );

  server.registerTool(
    "list_orders",
    {
      title: "List Sales Orders (Paginated)",
      description:
        "List Stockroom sales orders for your company with optional filters (startDate, endDate, customerName, productSku, status) and cursor pagination. Returns compact order summaries and nextCursor to fetch more pages.",
      inputSchema: listOrdersInputSchema,
      outputSchema: listOrdersOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({
      startDate,
      endDate,
      customerName,
      productSku,
      status,
      limit,
      cursor,
    }) => {
      const { orgId } = getAuthContext();
      try {
        const page = await forTenant(env, orgId, (client) =>
          listOrders(client, orgId, {
            startDate,
            endDate,
            customerName,
            productSku,
            status,
            limit,
            cursor,
          })
        );

        const text =
          page.orders.length === 0
            ? "No matching orders found for your company."
            : [
                `Showing ${page.orders.length} order(s)${page.nextCursor ? " (more available; pass cursor to fetch next page)" : ""}:`,
                ...page.orders.map(
                  (o) =>
                    `- ${o.orderCode} (${o.orderDate}, ${o.status}) — ${o.customerName}: $${o.orderTotal.toFixed(2)} (${o.itemCount} item(s))`
                ),
              ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            organizationId: orgId,
            ...page,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                err instanceof Error
                  ? err.message
                  : "Could not list orders. Check your filters and try again.",
            },
          ],
        };
      }
    }
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Return a compact paid-sales revenue summary grouped by 'month', 'product', or 'customer', along with your company's grand total paid revenue.",
      inputSchema: getSalesSummaryInputSchema,
      outputSchema: getSalesSummaryOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, limit }) => {
      const { orgId } = getAuthContext();
      const summary = await forTenant(env, orgId, (client) =>
        getSalesSummary(client, orgId, groupBy, limit)
      );

      const text =
        summary.rows.length === 0
          ? `${summary.title}: no paid sales found for your company yet.`
          : [
              `${summary.title} (Grand Total Paid Revenue: $${summary.grandTotalPaidRevenue.toFixed(2)}):`,
              ...summary.rows.map((r) => `- ${JSON.stringify(r)}`),
            ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: orgId,
          groupBy: summary.groupBy,
          title: summary.title,
          grandTotalPaidRevenue: summary.grandTotalPaidRevenue,
          rowCount: summary.rows.length,
          rows: summary.rows,
        },
      };
    }
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Sales Order",
      description:
        "Create a new Stockroom sales order and its line items in a single database transaction for your company, copying each product's current catalog_price into unit_price at sale time.",
      inputSchema: createOrderInputSchema,
      outputSchema: createOrderOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerEmail, orderDate, status, items }) => {
      const { orgId } = getAuthContext();
      const result = await forTenant(env, orgId, (client) =>
        createOrder(client, orgId, {
          customerEmail,
          orderDate,
          status,
          items,
        })
      );

      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: result.error }],
        };
      }

      const o = result.order;
      const text = [
        `Created order ${o.orderCode} (${o.status}, ${o.orderDate}) for ${o.customerName} — Total: $${o.orderTotal.toFixed(2)}:`,
        ...o.items.map(
          (i) =>
            `- ${i.productName} (${i.sku}) x ${i.quantity} @ $${i.unitPrice.toFixed(2)} = $${i.lineTotal.toFixed(2)}`
        ),
      ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: orgId,
          order: o,
        },
      };
    }
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
});

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id"
  );
  headers.set(
    "Access-Control-Expose-Headers",
    "WWW-Authenticate, Mcp-Session-Id"
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(
    request: Request,
    workerEnv: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (
      request.method === "OPTIONS" &&
      (pathname === "/mcp" || pathname.startsWith("/.well-known/"))
    ) {
      return withCors(new Response(null, { status: 204 }));
    }

    if (pathname === "/sign-in") {
      return renderSignInPage(url.search);
    }
    if (pathname === "/select-org") {
      return renderSelectOrgPage(url.search);
    }
    if (pathname === "/consent") {
      return renderConsentPage(url);
    }

    const auth = createAuth(workerEnv, url.origin);

    if (pathname === "/.well-known/oauth-authorization-server") {
      return withCors(await oauthProviderAuthServerMetadata(auth)(request));
    }
    if (pathname === "/.well-known/openid-configuration") {
      return withCors(await oauthProviderOpenIdConfigMetadata(auth)(request));
    }
    if (pathname.startsWith("/.well-known/")) {
      return withCors(await auth.handler(request));
    }
    if (pathname.startsWith("/api/auth/")) {
      return auth.handler(request);
    }

    if (pathname === "/mcp") {
      const baseURL = resolveBaseUrl(workerEnv, url.origin);
      const resource = `${baseURL}/mcp`;

      const protectedHandler = requireMcpAuth(
        auth,
        async (authedRequest, claims) => {
          const authCtx = await resolveAuthContext(workerEnv.AUTH_DB, claims);
          if (!authCtx) {
            return new Response(
              JSON.stringify({
                error: "forbidden",
                error_description:
                  "Authenticated user does not have an active company membership for this token.",
              }),
              {
                status: 403,
                headers: { "Content-Type": "application/json" },
              }
            );
          }

          return runWithAuthContext(authCtx, () =>
            mcpHandler(authedRequest, workerEnv, ctx)
          );
        },
        {
          resource,
        }
      );

      return withCors(await protectedHandler(request));
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
