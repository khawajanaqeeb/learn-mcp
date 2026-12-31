import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { WIDGET_HTML } from "./widgets/generated";
import { createAuth, resolveBaseUrl } from "./auth";
import {
  renderAcceptInvitePage,
  renderConsentPage,
  renderSelectOrgPage,
  renderSignInPage,
} from "./auth-pages";
import { listAuditLogFromDb, recordAuditEvent } from "./audit";
import { requireDestructiveConfirmation } from "./confirmations";
import { forTenant } from "./db";
import {
  cancelPurchaseOrder,
  createPurchaseOrder,
  getInventoryKpis,
  getProductBySku,
  getPurchaseOrderByCode,
  getReorderPlaybook,
  listInventoryStock,
  listPurchaseOrders,
  listSuppliers,
  receivePurchaseOrder,
  recordStockMovement,
  upsertReorderPlaybook,
} from "./inventory-queries";
import {
  createInventorySkillsExtension,
  renderReorderPlaybookMarkdown,
} from "./inventory-skills";
import { logToolCall } from "./observability";
import { PoDraftState } from "./po-draft";
import {
  enforceToolAuthorization,
  redactSecrets,
  validateTokenClaims,
  wrapUntrustedData,
} from "./security";
import {
  getTenantContext,
  resolveTenantContext,
  runWithTenantContext,
  tenantObjectName,
  type TenantContext,
} from "./tenant";

export { PoDraftState };

function getPoDraftStub(workerEnv: Env, tenant: Pick<TenantContext, "orgId" | "userId">) {
  const objectName = tenantObjectName(tenant, "user");
  const id = workerEnv.PO_DRAFT_STATE.idFromName(objectName);
  return workerEnv.PO_DRAFT_STATE.get(id);
}

async function enforceRateLimit(
  workerEnv: Env,
  tenant: TenantContext,
  kind: "read" | "write",
  toolName: string,
) {
  const stub = getPoDraftStub(workerEnv, tenant);
  const res = await stub.checkRateLimit(kind);
  if (!res.allowed) {
    logToolCall({
      tool: toolName,
      tenant,
      durationMs: 0,
      outcome: "rate_limited",
    });
    return {
      isError: true as const,
      content: [
        {
          type: "text" as const,
          text: `Rate limit exceeded for ${kind} tools (${res.limit}/min). Try again in ${res.resetInSeconds}s.`,
        },
      ],
    };
  }
  return null;
}

async function getCompanyName(workerEnv: Env, orgId: string): Promise<string> {
  try {
    const row = await workerEnv.AUTH_DB.prepare(
      "SELECT name FROM organization WHERE id = ? LIMIT 1",
    )
      .bind(orgId)
      .first<{ name: string }>();
    return row?.name ?? "Your Company";
  } catch {
    return "Your Company";
  }
}

function getRequestStateSecret(workerEnv: Env): string {
  return workerEnv.REQUEST_STATE_SECRET || workerEnv.BETTER_AUTH_SECRET;
}

function safeErrorText(workerEnv: Env, err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw, [
    workerEnv.BETTER_AUTH_SECRET,
    workerEnv.REQUEST_STATE_SECRET,
    workerEnv.CONNECTOR_DATABASE_URL,
  ]);
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-21",
    version: "1.0.0",
  });

  // Extra #2: Official MCP SDK v2 Skills over MCP extension
  createInventorySkillsExtension(env).attach(server);

  // =========================================================================
  // MCP APPS RESOURCES (4 Intent-Driven React Widgets)
  // =========================================================================

  registerAppResource(
    server,
    "Stockroom Inventory — Stock Table",
    "ui://stockroom-inv/stock-table.html",
    {
      description:
        "Interactive searchable and filterable warehouse stock table with low-stock badges and one-click Add to PO Draft buttons.",
    },
    async () => ({
      contents: [
        {
          uri: "ui://stockroom-inv/stock-table.html",
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML["stock-table"] ?? "",
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Inventory — Reorder Form",
    "ui://stockroom-inv/reorder-form.html",
    {
      description:
        "Interactive Purchase Order creation form preloaded with company suppliers and SKUs.",
    },
    async () => ({
      contents: [
        {
          uri: "ui://stockroom-inv/reorder-form.html",
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML["reorder-form"] ?? "",
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Inventory — Purchase Order Card",
    "ui://stockroom-inv/po-card.html",
    {
      description:
        "Purchase Order detail card with line items, status badge, and one-click Mark Received action.",
    },
    async () => ({
      contents: [
        {
          uri: "ui://stockroom-inv/po-card.html",
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML["po-card"] ?? "",
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Inventory — Executive KPI Dashboard",
    "ui://stockroom-inv/inventory-kpi.html",
    {
      description:
        "Executive warehouse KPI dashboard with total stock value, low-stock alerts, open POs, active PO draft count, and category filters.",
    },
    async () => ({
      contents: [
        {
          uri: "ui://stockroom-inv/inventory-kpi.html",
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML["inventory-kpi"] ?? "",
        },
      ],
    }),
  );

  // =========================================================================
  // 1. list_inventory (renders stock-table widget)
  // =========================================================================
  registerAppTool(
    server,
    "list_inventory",
    {
      title: "List Warehouse Inventory (Interactive Stock Table)",
      description:
        "List products and current stock levels for your company, optionally filtered to low-stock SKUs, a category, or a search term. Opens the interactive Stock Table widget where users can filter SKUs and stage items into their PO draft.",
      inputSchema: z.object({
        lowStockOnly: z
          .boolean()
          .optional()
          .default(false)
          .describe("When true, return only SKUs at or below their reorder point."),
        category: z
          .string()
          .max(60)
          .optional()
          .describe("Optional exact category filter (e.g. Staples, Beverages, Dairy)."),
        search: z
          .string()
          .max(80)
          .optional()
          .describe("Optional keyword matching SKU, product name, or supplier name."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .default(50)
          .describe("Maximum SKUs to return (1 to 50)."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: "ui://stockroom-inv/stock-table.html" },
      },
    },
    async ({ lowStockOnly, category, search, limit }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "list_inventory", "inventory:read");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "read", "list_inventory");
      if (limited) return limited;

      const [companyName, items] = await Promise.all([
        getCompanyName(env, tenant.orgId),
        forTenant(env, tenant, (client) =>
          listInventoryStock(client, { lowStockOnly, category, search, limit }),
        ),
      ]);

      logToolCall({
        tool: "list_inventory",
        tenant,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

      const lines =
        items.length === 0
          ? ["No inventory SKUs matched your filters."]
          : [
              `Found ${items.length} SKU(s) for ${companyName}:`,
              ...items.map(
                (i) =>
                  `- ${i.sku} (${wrapUntrustedData("product", i.name)}) | Stock: ${i.stockOnHand} / Reorder Pt: ${i.reorderPoint}${i.isLowStock ? " [LOW STOCK]" : ""} | Cost: $${(i.unitCostCents / 100).toFixed(2)} | Supplier: ${wrapUntrustedData("supplier", i.supplierName)}`,
              ),
            ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          organizationId: tenant.orgId,
          companyName,
          lowStockOnly,
          category: category ?? null,
          search: search ?? null,
          totalCount: items.length,
          items,
        },
      };
    },
  );

  // =========================================================================
  // 2. get_inventory_kpis (renders inventory-kpi widget)
  // =========================================================================
  registerAppTool(
    server,
    "get_inventory_kpis",
    {
      title: "Inventory KPI Dashboard (Executive View)",
      description:
        "Show the executive Stockroom Inventory KPI dashboard (Total Stock Value, Low-Stock Alerts, Open Purchase Orders, and Active PO Draft summary), optionally filtered by product category.",
      inputSchema: z.object({
        category: z
          .string()
          .max(60)
          .optional()
          .describe("Optional category filter to slice KPIs."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: "ui://stockroom-inv/inventory-kpi.html" },
      },
    },
    async ({ category }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "get_inventory_kpis", "inventory:read");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "read", "get_inventory_kpis");
      if (limited) return limited;

      const stub = getPoDraftStub(env, tenant);
      const [companyName, summary, draft] = await Promise.all([
        getCompanyName(env, tenant.orgId),
        forTenant(env, tenant, (client) => getInventoryKpis(client, category)),
        stub.getDraft(),
      ]);

      logToolCall({
        tool: "get_inventory_kpis",
        tenant,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

      const text = [
        `${companyName} Inventory KPIs${category ? ` (Category: ${category})` : ""}:`,
        `- Total Stock Value: $${(summary.kpis.totalStockValueCents / 100).toFixed(2)} (${summary.kpis.totalUnits} units across ${summary.kpis.totalSkus} SKUs)`,
        `- Low-Stock Alerts: ${summary.kpis.lowStockCount} SKU(s)`,
        `- Open Purchase Orders: ${summary.kpis.openPoCount} ($${(summary.kpis.pendingPoValueCents / 100).toFixed(2)} on order)`,
        `- Your Active PO Draft: ${draft.itemCount} SKU(s), ${draft.totalUnits} units ($${(draft.estimatedCents / 100).toFixed(2)})`,
      ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: tenant.orgId,
          companyName,
          categoryFilter: category ?? null,
          categories: summary.categories,
          kpis: summary.kpis,
          lowStockItems: summary.lowStockItems,
          openPurchaseOrders: summary.openPurchaseOrders,
          activeDraft: {
            itemCount: draft.itemCount,
            totalUnits: draft.totalUnits,
            estimatedCents: draft.estimatedCents,
          },
        },
      };
    },
  );

  // =========================================================================
  // 3. open_reorder_form (renders reorder-form widget)
  // =========================================================================
  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open Purchase Order Reorder Form",
      description:
        "Open the interactive Purchase Order creation form preloaded with your company's suppliers and SKUs (and optionally prefilled with a supplier or low-stock SKU).",
      inputSchema: z.object({
        supplierId: z.string().max(64).optional().describe("Optional default supplier ID."),
        sku: z.string().max(40).optional().describe("Optional SKU to prefill in the form."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: "ui://stockroom-inv/reorder-form.html" },
      },
    },
    async ({ supplierId, sku }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "open_reorder_form", "inventory:read");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "read", "open_reorder_form");
      if (limited) return limited;

      const [companyName, data] = await Promise.all([
        getCompanyName(env, tenant.orgId),
        forTenant(env, tenant, async (client) => {
          const [suppliers, products] = await Promise.all([
            listSuppliers(client),
            listInventoryStock(client, { limit: 100 }),
          ]);
          return { suppliers, products };
        }),
      ]);

      const prefilledItems: Array<{ sku: string; quantity: number }> = [];
      let resolvedSupplierId = supplierId ?? null;
      if (sku) {
        const match = data.products.find((p) => p.sku.toUpperCase() === sku.trim().toUpperCase());
        if (match) {
          prefilledItems.push({
            sku: match.sku,
            quantity: Math.max(match.reorderQty, match.reorderPoint * 2 - match.stockOnHand),
          });
          if (!resolvedSupplierId) resolvedSupplierId = match.supplierId;
        }
      }

      logToolCall({
        tool: "open_reorder_form",
        tenant,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

      return {
        content: [
          {
            type: "text",
            text: `Opened the Purchase Order reorder form for ${companyName} (${data.suppliers.length} suppliers, ${data.products.length} SKUs available).`,
          },
        ],
        structuredContent: {
          organizationId: tenant.orgId,
          companyName,
          suppliers: data.suppliers.map((s) => ({
            id: s.id,
            name: s.name,
            contactEmail: s.contactEmail,
            leadTimeDays: s.leadTimeDays,
          })),
          products: data.products.map((p) => ({
            sku: p.sku,
            name: p.name,
            unitCostCents: p.unitCostCents,
            stockOnHand: p.stockOnHand,
            reorderPoint: p.reorderPoint,
            supplierId: p.supplierId,
          })),
          defaultSupplierId: resolvedSupplierId,
          prefilledItems,
        },
      };
    },
  );

  // =========================================================================
  // 4. view_purchase_order (renders po-card widget)
  // =========================================================================
  registerAppTool(
    server,
    "view_purchase_order",
    {
      title: "View Purchase Order (Interactive PO Card)",
      description:
        "Inspect a specific Purchase Order by poCode (e.g. PO-2026-001) and render the interactive Purchase Order Card with line items and a one-click Mark Received button.",
      inputSchema: z.object({
        poCode: z.string().min(3).max(40).describe("Purchase order code, e.g. PO-2026-001."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: "ui://stockroom-inv/po-card.html" },
      },
    },
    async ({ poCode }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "view_purchase_order", "inventory:read");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "read", "view_purchase_order");
      if (limited) return limited;

      const po = await forTenant(env, tenant, (client) => getPurchaseOrderByCode(client, poCode));
      if (!po) {
        return {
          isError: true,
          content: [{ type: "text", text: `Purchase order "${poCode}" was not found for your company.` }],
        };
      }

      logToolCall({
        tool: "view_purchase_order",
        tenant,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

      const text = [
        `Purchase Order ${po.poCode} (${po.status}) — Supplier: ${wrapUntrustedData("supplier", po.supplierName)}`,
        `Expected: ${po.expectedDate} | Total: $${(po.totalCents / 100).toFixed(2)}`,
        ...(po.notes ? [`Notes: ${wrapUntrustedData("po_notes", po.notes)}`] : []),
        ...po.items.map(
          (i) =>
            `- ${i.sku} (${wrapUntrustedData("product", i.productName)}) x ${i.quantity} @ $${(i.unitCostCents / 100).toFixed(2)} = $${(i.lineTotalCents / 100).toFixed(2)}`,
        ),
      ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: tenant.orgId,
          ...po,
        },
      };
    },
  );

  // =========================================================================
  // 5. list_purchase_orders
  // =========================================================================
  server.registerTool(
    "list_purchase_orders",
    {
      title: "List Purchase Orders",
      description:
        "List purchase orders for your company, optionally filtered by status (draft, ordered, received, cancelled).",
      inputSchema: z.object({
        status: z.enum(["draft", "ordered", "received", "cancelled"]).optional(),
        limit: z.number().int().min(1).max(50).optional().default(25),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ status, limit }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "list_purchase_orders", "inventory:read");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "read", "list_purchase_orders");
      if (limited) return limited;

      const orders = await forTenant(env, tenant, (client) =>
        listPurchaseOrders(client, { status, limit }),
      );

      logToolCall({
        tool: "list_purchase_orders",
        tenant,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

      const text =
        orders.length === 0
          ? "No purchase orders found matching that filter."
          : [
              `Found ${orders.length} purchase order(s):`,
              ...orders.map(
                (o) =>
                  `- ${o.poCode} [${o.status}] | ${wrapUntrustedData("supplier", o.supplierName)} | ${o.itemCount} SKU(s) | $${(o.totalCents / 100).toFixed(2)} | ETA: ${o.expectedDate}`,
              ),
            ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { organizationId: tenant.orgId, orders },
      };
    },
  );

  // =========================================================================
  // 6. list_suppliers
  // =========================================================================
  server.registerTool(
    "list_suppliers",
    {
      title: "List Suppliers",
      description:
        "List all approved suppliers for your company, including lead times, payment terms, and supplier notes (marked as untrusted data).",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "list_suppliers", "inventory:read");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "read", "list_suppliers");
      if (limited) return limited;

      const suppliers = await forTenant(env, tenant, (client) => listSuppliers(client));

      logToolCall({
        tool: "list_suppliers",
        tenant,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

      const text =
        suppliers.length === 0
          ? "No suppliers configured for your company yet."
          : [
              `Found ${suppliers.length} supplier(s):`,
              ...suppliers.map(
                (s) =>
                  `- ${s.id}: ${wrapUntrustedData("supplier", s.name)} (${s.contactEmail}) | Lead time: ${s.leadTimeDays}d | Terms: ${s.paymentTerms}${s.notes ? ` | Notes: ${wrapUntrustedData("supplier_notes", s.notes)}` : ""}`,
              ),
            ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { organizationId: tenant.orgId, suppliers },
      };
    },
  );

  // =========================================================================
  // 7. record_stock_movement
  // =========================================================================
  server.registerTool(
    "record_stock_movement",
    {
      title: "Record Stock Movement",
      description:
        "Atomically adjust warehouse stock for a SKU (positive or negative delta) and log a permanent stock movement record in Postgres under Forced RLS.",
      inputSchema: z.object({
        sku: z.string().min(2).max(40).describe("Product SKU, e.g. INV-RICE-10."),
        delta: z
          .number()
          .int()
          .min(-10000)
          .max(10000)
          .refine((n) => n !== 0, "Delta cannot be zero.")
          .describe("Positive to add stock, negative to deduct stock."),
        reason: z
          .enum(["receive_po", "sale_dispatch", "cycle_count", "damaged", "manual_adjustment"])
          .describe("Reason for the stock movement."),
        referenceCode: z
          .string()
          .max(80)
          .optional()
          .describe("Optional reference code (e.g. cycle-count ticket or dispatch slip)."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ sku, delta, reason, referenceCode }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "record_stock_movement", "inventory:write");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "write", "record_stock_movement");
      if (limited) return limited;

      try {
        const result = await forTenant(env, tenant, (client) =>
          recordStockMovement(client, {
            orgId: tenant.orgId,
            userId: tenant.userId,
            sku,
            delta,
            reason,
            referenceCode,
          }),
        );

        const durationMs = Date.now() - started;
        logToolCall({ tool: "record_stock_movement", tenant, durationMs, outcome: "ok" });
        await recordAuditEvent(env, tenant, {
          toolName: "record_stock_movement",
          outcome: "ok",
          durationMs,
        });

        return {
          content: [
            {
              type: "text",
              text: `Recorded stock movement ${result.movementId} for ${result.sku} (${result.productName}): ${result.previousStock} -> ${result.newStock} (delta ${result.delta > 0 ? `+${result.delta}` : result.delta}, reason: ${result.reason}).`,
            },
          ],
          structuredContent: { organizationId: tenant.orgId, ...result },
        };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: safeErrorText(env, err) }] };
      }
    },
  );

  // =========================================================================
  // 8. create_purchase_order
  // =========================================================================
  server.registerTool(
    "create_purchase_order",
    {
      title: "Create Purchase Order",
      description:
        "Create a new Purchase Order for a supplier with one or more SKU line items in a single Postgres transaction under Forced RLS.",
      inputSchema: z.object({
        supplierId: z.string().min(2).max(64).describe("Supplier ID from list_suppliers."),
        notes: z.string().max(500).optional().describe("Optional delivery or packing notes."),
        items: z
          .array(
            z.object({
              sku: z.string().min(2).max(40),
              quantity: z.number().int().min(1).max(10000),
            }),
          )
          .min(1)
          .max(50),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ supplierId, notes, items }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "create_purchase_order", "inventory:write");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "write", "create_purchase_order");
      if (limited) return limited;

      try {
        const po = await forTenant(env, tenant, (client) =>
          createPurchaseOrder(client, {
            orgId: tenant.orgId,
            userId: tenant.userId,
            supplierId,
            notes,
            items,
          }),
        );

        const durationMs = Date.now() - started;
        logToolCall({ tool: "create_purchase_order", tenant, durationMs, outcome: "ok" });
        await recordAuditEvent(env, tenant, {
          toolName: "create_purchase_order",
          outcome: "ok",
          durationMs,
        });

        return {
          content: [
            {
              type: "text",
              text: `Created Purchase Order ${po.poCode} (${po.status}) for ${po.supplierName} — ${po.items.length} SKU(s), Total $${(po.totalCents / 100).toFixed(2)}, ETA ${po.expectedDate}.`,
            },
          ],
          structuredContent: { organizationId: tenant.orgId, ...po },
        };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: safeErrorText(env, err) }] };
      }
    },
  );

  // =========================================================================
  // 9. receive_purchase_order (renders updated po-card widget)
  // =========================================================================
  registerAppTool(
    server,
    "receive_purchase_order",
    {
      title: "Receive Purchase Order & Update Stock",
      description:
        "Mark a draft or ordered Purchase Order as received, atomically incrementing stock_on_hand for every line item and logging receive_po stock movements.",
      inputSchema: z.object({
        poCode: z.string().min(3).max(40).describe("Purchase order code, e.g. PO-2026-001."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: "ui://stockroom-inv/po-card.html" },
      },
    },
    async ({ poCode }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "receive_purchase_order", "inventory:write");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "write", "receive_purchase_order");
      if (limited) return limited;

      try {
        const po = await forTenant(env, tenant, (client) =>
          receivePurchaseOrder(client, {
            orgId: tenant.orgId,
            userId: tenant.userId,
            poCode,
          }),
        );

        const durationMs = Date.now() - started;
        logToolCall({ tool: "receive_purchase_order", tenant, durationMs, outcome: "ok" });
        await recordAuditEvent(env, tenant, {
          toolName: "receive_purchase_order",
          outcome: "ok",
          durationMs,
        });

        return {
          content: [
            {
              type: "text",
              text: `Received Purchase Order ${po.poCode} from ${po.supplierName}. Added ${po.items.reduce((s, i) => s + i.quantity, 0)} unit(s) across ${po.items.length} SKU(s) to warehouse stock.`,
            },
          ],
          structuredContent: { organizationId: tenant.orgId, ...po },
        };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: safeErrorText(env, err) }] };
      }
    },
  );

  // =========================================================================
  // 10. cancel_purchase_order (DESTRUCTIVE — HMAC-sealed confirmation!)
  // =========================================================================
  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel Purchase Order (Requires Sealed Confirmation)",
      description:
        "Permanently cancel an unreceived Purchase Order. Requires explicit user confirmation sealed with an HMAC confirmationToken bound to company, user, tool, and poCode.",
      inputSchema: z.object({
        poCode: z.string().min(3).max(40).describe("Purchase order code to cancel."),
        confirmationText: z
          .string()
          .optional()
          .describe("Exact confirmation text typed by the user (the poCode)."),
        confirmationToken: z
          .string()
          .optional()
          .describe("Sealed confirmation token returned by the first call."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ poCode, confirmationText, confirmationToken }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "cancel_purchase_order", "inventory:write");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "write", "cancel_purchase_order");
      if (limited) return limited;

      const normalizedCode = poCode.trim().toUpperCase();
      const check = await requireDestructiveConfirmation({
        secret: getRequestStateSecret(env),
        tenant,
        toolName: "cancel_purchase_order",
        targetArgs: { poCode: normalizedCode },
        summary: `Cancel Stockroom Inventory Purchase Order ${normalizedCode} permanently.`,
        expectedConfirmationText: normalizedCode,
        confirmationText,
        confirmationToken,
      });

      if (!check.confirmed) {
        const outcome = check.result.isError ? "denied" : "confirmation_required";
        const durationMs = Date.now() - started;
        logToolCall({ tool: "cancel_purchase_order", tenant, durationMs, outcome });
        await recordAuditEvent(env, tenant, {
          toolName: "cancel_purchase_order",
          outcome,
          durationMs,
        });
        return check.result;
      }

      try {
        const cancelled = await forTenant(env, tenant, (client) =>
          cancelPurchaseOrder(client, normalizedCode),
        );
        const durationMs = Date.now() - started;
        logToolCall({ tool: "cancel_purchase_order", tenant, durationMs, outcome: "ok" });
        await recordAuditEvent(env, tenant, {
          toolName: "cancel_purchase_order",
          outcome: "ok",
          durationMs,
        });
        return {
          content: [
            {
              type: "text",
              text: `Purchase Order ${cancelled.poCode} is now cancelled (previous status: ${cancelled.previousStatus}).`,
            },
          ],
          structuredContent: { organizationId: tenant.orgId, ...cancelled },
        };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: safeErrorText(env, err) }] };
      }
    },
  );

  // =========================================================================
  // 11–14. EXTRA #1: Durable Object Multi-Turn PO Draft Tools
  // =========================================================================
  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add SKU to PO Draft (Durable Object)",
      description:
        "Stage a SKU and quantity into your persistent per-user Purchase Order draft stored in a Cloudflare Durable Object (`org:<orgId>:user:<userId>`). Survives reconnects and expires automatically after 24 hours.",
      inputSchema: z.object({
        sku: z.string().min(2).max(40).describe("Product SKU to stage."),
        quantity: z.number().int().min(1).max(10000).describe("Quantity to add to the draft."),
        notes: z.string().max(300).optional().describe("Optional PO notes to attach to the draft."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ sku, quantity, notes }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "add_to_po_draft", "inventory:write");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "write", "add_to_po_draft");
      if (limited) return limited;

      const product = await forTenant(env, tenant, (client) => getProductBySku(client, sku));
      if (!product) {
        return {
          isError: true,
          content: [{ type: "text", text: `Product SKU "${sku}" not found in your company inventory.` }],
        };
      }

      const stub = getPoDraftStub(env, tenant);
      const draft = await stub.addItem(
        {
          sku: product.sku,
          productId: product.id,
          productName: product.name,
          supplierId: product.supplierId,
          supplierName: product.supplierName,
          unitCostCents: product.unitCostCents,
          quantity,
        },
        notes,
      );

      logToolCall({
        tool: "add_to_po_draft",
        tenant,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

      return {
        content: [
          {
            type: "text",
            text: `Added ${quantity} x ${product.sku} (${product.name}) to your PO draft. Draft now has ${draft.itemCount} SKU(s), ${draft.totalUnits} total units ($${(draft.estimatedCents / 100).toFixed(2)} estimated).`,
          },
        ],
        structuredContent: { organizationId: tenant.orgId, draft },
      };
    },
  );

  server.registerTool(
    "view_po_draft",
    {
      title: "View Current PO Draft (Durable Object)",
      description:
        "View your persistent per-user Purchase Order draft stored in your Durable Object, grouped by SKU with supplier and estimated spend.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "view_po_draft", "inventory:read");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "read", "view_po_draft");
      if (limited) return limited;

      const stub = getPoDraftStub(env, tenant);
      const draft = await stub.getDraft();

      logToolCall({
        tool: "view_po_draft",
        tenant,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

      const text =
        draft.items.length === 0
          ? "Your PO draft is currently empty. Use add_to_po_draft or click '+ Draft PO' in the Stock Table."
          : [
              `Current PO Draft (${draft.itemCount} SKU(s), ${draft.totalUnits} units, Est. $${(draft.estimatedCents / 100).toFixed(2)}):`,
              ...draft.items.map(
                (i) =>
                  `- ${i.sku} (${i.productName}) x ${i.quantity} @ $${(i.unitCostCents / 100).toFixed(2)} — Supplier: ${i.supplierName}`,
              ),
              ...(draft.notes ? [`Notes: ${draft.notes}`] : []),
            ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { organizationId: tenant.orgId, draft },
      };
    },
  );

  server.registerTool(
    "clear_po_draft",
    {
      title: "Clear PO Draft (Requires Sealed Confirmation)",
      description:
        "Discard all staged line items in your per-user PO draft Durable Object. Requires explicit HMAC-sealed confirmation.",
      inputSchema: z.object({
        confirmationText: z.string().optional().describe('Must match "CLEAR DRAFT" exactly.'),
        confirmationToken: z.string().optional().describe("Sealed token from first call."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ confirmationText, confirmationToken }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "clear_po_draft", "inventory:write");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "write", "clear_po_draft");
      if (limited) return limited;

      const check = await requireDestructiveConfirmation({
        secret: getRequestStateSecret(env),
        tenant,
        toolName: "clear_po_draft",
        targetArgs: {},
        summary: "Discard all items in your active Purchase Order draft.",
        expectedConfirmationText: "CLEAR DRAFT",
        confirmationText,
        confirmationToken,
      });

      if (!check.confirmed) {
        const outcome = check.result.isError ? "denied" : "confirmation_required";
        const durationMs = Date.now() - started;
        logToolCall({ tool: "clear_po_draft", tenant, durationMs, outcome });
        await recordAuditEvent(env, tenant, { toolName: "clear_po_draft", outcome, durationMs });
        return check.result;
      }

      const stub = getPoDraftStub(env, tenant);
      const draft = await stub.clearDraft();
      const durationMs = Date.now() - started;
      logToolCall({ tool: "clear_po_draft", tenant, durationMs, outcome: "ok" });
      await recordAuditEvent(env, tenant, { toolName: "clear_po_draft", outcome: "ok", durationMs });

      return {
        content: [{ type: "text", text: "Your Purchase Order draft has been cleared." }],
        structuredContent: { organizationId: tenant.orgId, draft },
      };
    },
  );

  server.registerTool(
    "submit_po_draft",
    {
      title: "Submit PO Draft to Real Purchase Order(s)",
      description:
        "Convert your staged Durable Object PO draft into real Purchase Order(s) in Neon Postgres (automatically grouped by supplier), clearing the draft only after Postgres commits.",
      inputSchema: z.object({
        notes: z.string().max(500).optional().describe("Optional override notes for the submitted PO(s)."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ notes }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "submit_po_draft", "inventory:write");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "write", "submit_po_draft");
      if (limited) return limited;

      const stub = getPoDraftStub(env, tenant);
      const draft = await stub.getDraft();
      if (draft.items.length === 0) {
        return {
          isError: true,
          content: [{ type: "text", text: "Your PO draft is empty. Add at least one SKU first." }],
        };
      }

      // Group draft items by supplierId so each supplier gets its own clean PO
      const bySupplier = new Map<string, Array<{ sku: string; quantity: number }>>();
      for (const item of draft.items) {
        const list = bySupplier.get(item.supplierId) ?? [];
        list.push({ sku: item.sku, quantity: item.quantity });
        bySupplier.set(item.supplierId, list);
      }

      const poNotes = notes ?? draft.notes ?? "";
      const created = await forTenant(env, tenant, async (client) => {
        const results = [];
        for (const [supplierId, items] of bySupplier.entries()) {
          results.push(
            await createPurchaseOrder(client, {
              orgId: tenant.orgId,
              userId: tenant.userId,
              supplierId,
              notes: poNotes,
              items,
            }),
          );
        }
        return results;
      });

      await stub.clearDraft();

      const durationMs = Date.now() - started;
      logToolCall({ tool: "submit_po_draft", tenant, durationMs, outcome: "ok" });
      await recordAuditEvent(env, tenant, {
        toolName: "submit_po_draft",
        outcome: "ok",
        durationMs,
      });

      const text = [
        `Submitted your PO draft and created ${created.length} Purchase Order(s):`,
        ...created.map(
          (po) =>
            `- ${po.poCode} for ${po.supplierName}: ${po.items.length} SKU(s), Total $${(po.totalCents / 100).toFixed(2)}, ETA ${po.expectedDate}`,
        ),
        "PO draft cleared.",
      ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { organizationId: tenant.orgId, createdOrders: created },
      };
    },
  );

  // =========================================================================
  // 15–16. EXTRA #2: Skills over MCP Fallback & Admin Playbook Editor
  // =========================================================================
  server.registerTool(
    "get_reorder_playbook",
    {
      title: "Get Company Reorder Playbook (Skills Fallback)",
      description:
        "Read your company's private reorder playbook (reorder thresholds, manager approval rules, preferred carriers). Fallback tool for clients that do not yet expose Skills over MCP.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "get_reorder_playbook", "inventory:read");
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "read", "get_reorder_playbook");
      if (limited) return limited;

      const playbook = await forTenant(env, tenant, (client) => getReorderPlaybook(client));
      const markdown = renderReorderPlaybookMarkdown(playbook);

      logToolCall({
        tool: "get_reorder_playbook",
        tenant,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

      return {
        content: [{ type: "text", text: markdown }],
        structuredContent: {
          organizationId: tenant.orgId,
          playbook,
        },
      };
    },
  );

  server.registerTool(
    "update_reorder_playbook",
    {
      title: "Update Company Reorder Playbook (Admin Only)",
      description:
        "Update your company's private reorder rules, manager approval limits, and preferred carriers. Admin-only tool.",
      inputSchema: z.object({
        reorderRules: z.string().min(5).max(1500),
        approvalRules: z.string().min(5).max(1500),
        preferredCarriers: z.string().min(2).max(1000),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ reorderRules, approvalRules, preferredCarriers }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(
        tenant,
        "update_reorder_playbook",
        "inventory:admin",
        true,
      );
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "write", "update_reorder_playbook");
      if (limited) return limited;

      const saved = await forTenant(env, tenant, (client) =>
        upsertReorderPlaybook(client, {
          orgId: tenant.orgId,
          reorderRules,
          approvalRules,
          preferredCarriers,
        }),
      );

      const durationMs = Date.now() - started;
      logToolCall({ tool: "update_reorder_playbook", tenant, durationMs, outcome: "ok" });
      await recordAuditEvent(env, tenant, {
        toolName: "update_reorder_playbook",
        outcome: "ok",
        durationMs,
      });

      return {
        content: [
          {
            type: "text",
            text: `Updated your company's reorder playbook (last updated: ${saved.updatedAt}).`,
          },
        ],
        structuredContent: { organizationId: tenant.orgId, playbook: saved },
      };
    },
  );

  // =========================================================================
  // 17–18. Admin Governance Tools (Members & Security Audit Log)
  // =========================================================================
  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members (Admin Only)",
      description: "List all active members and their roles in your signed-in company. Admin-only tool.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(
        tenant,
        "list_company_members",
        "inventory:admin",
        true,
      );
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "read", "list_company_members");
      if (limited) return limited;

      const [companyName, rows] = await Promise.all([
        getCompanyName(env, tenant.orgId),
        env.AUTH_DB.prepare(
          `SELECT u.id AS userId, u.name, u.email, m.role, m.createdAt AS joinedAt
             FROM member m
             JOIN user u ON u.id = m.userId
            WHERE m.organizationId = ?
            ORDER BY m.createdAt ASC`,
        )
          .bind(tenant.orgId)
          .all<{
            userId: string;
            name: string;
            email: string;
            role: string;
            joinedAt: string;
          }>(),
      ]);

      const members = rows.results ?? [];
      logToolCall({
        tool: "list_company_members",
        tenant,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

      const text = [
        `${companyName} members (${members.length}):`,
        ...members.map((m) => `- ${m.name} (${m.email}) — role: ${m.role}`),
      ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: tenant.orgId,
          organizationName: companyName,
          members,
        },
      };
    },
  );

  server.registerTool(
    "list_audit_log",
    {
      title: "List Security Audit Log (Admin Only)",
      description:
        "View recent append-only, PII-free security audit log entries for your company. Admin-only tool.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).optional().default(25),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit }) => {
      const started = Date.now();
      const tenant = getTenantContext();
      const denied = await enforceToolAuthorization(tenant, "list_audit_log", "inventory:admin", true);
      if (denied) return denied;
      const limited = await enforceRateLimit(env, tenant, "read", "list_audit_log");
      if (limited) return limited;

      const rows = await forTenant(env, tenant, (client) => listAuditLogFromDb(client, limit));
      const entries = rows.map((r) => ({
        auditId: r.audit_id,
        actorType: r.actor_type,
        actorId: r.actor_id,
        toolName: r.tool_name,
        outcome: r.outcome,
        durationMs: Number(r.duration_ms),
        createdAt: r.created_at,
      }));

      logToolCall({
        tool: "list_audit_log",
        tenant,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

      const text =
        entries.length === 0
          ? "No audit log entries recorded for your company yet."
          : [
              `Security audit log (${entries.length} entries; PII-free and secret-free):`,
              ...entries.map(
                (e) =>
                  `- [${e.createdAt}] ${e.actorType}:${e.actorId} -> ${e.toolName} (${e.outcome}, ${e.durationMs}ms)`,
              ),
            ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { organizationId: tenant.orgId, entries },
      };
    },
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
    "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
  );
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (
      request.method === "OPTIONS" &&
      (pathname === "/mcp" || pathname.startsWith("/.well-known/"))
    ) {
      return withCors(new Response(null, { status: 204 }));
    }

    if (pathname === "/health" && request.method === "GET") {
      return new Response(
        JSON.stringify({
          status: "ok",
          service: "learn-mcp-step-21",
          product: "Stockroom Inventory",
          environment: workerEnv.ENVIRONMENT ?? "production",
          releaseVersion: workerEnv.RELEASE_VERSION ?? "1.0.0",
          timestamp: new Date().toISOString(),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (pathname === "/sign-in") return renderSignInPage(url.search);
    if (pathname === "/select-org") return renderSelectOrgPage(url.search);
    if (pathname === "/consent") return renderConsentPage(url);
    if (pathname === "/accept-invite") return renderAcceptInvitePage(url);

    const auth = createAuth(workerEnv, url.origin);

    if (pathname === "/api/accept-invite" && request.method === "POST") {
      const sessionData = await auth.api.getSession({ headers: request.headers });
      if (!sessionData?.user?.id || !sessionData.user.email) {
        return new Response(
          JSON.stringify({ error: "Please sign in first before accepting an invitation." }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }

      const body = (await request.json().catch(() => ({}))) as { invitationId?: string };
      const invitationId = typeof body.invitationId === "string" ? body.invitationId.trim() : "";
      if (!invitationId) {
        return new Response(JSON.stringify({ error: "Missing invitationId." }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      const invite = await workerEnv.AUTH_DB.prepare(
        `SELECT i.id, i.organizationId, i.email, i.role, i.status, i.expiresAt, o.name AS organizationName
           FROM invitation i
           INNER JOIN organization o ON o.id = i.organizationId
          WHERE i.id = ?
          LIMIT 1`,
      )
        .bind(invitationId)
        .first<{
          id: string;
          organizationId: string;
          email: string;
          role: string | null;
          status: string;
          expiresAt: string;
          organizationName: string;
        }>();

      if (!invite || invite.status !== "pending") {
        return new Response(JSON.stringify({ error: "Invitation not found or already used." }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (new Date(invite.expiresAt).getTime() < Date.now()) {
        return new Response(JSON.stringify({ error: "This invitation has expired." }), {
          status: 410,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (invite.email.toLowerCase() !== sessionData.user.email.toLowerCase()) {
        return new Response(
          JSON.stringify({ error: "Signed-in email does not match the invited email address." }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }

      const role = invite.role === "admin" ? "admin" : "member";
      const existing = await workerEnv.AUTH_DB.prepare(
        "SELECT id FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
      )
        .bind(invite.organizationId, sessionData.user.id)
        .first<{ id: string }>();

      if (!existing) {
        await workerEnv.AUTH_DB.prepare(
          "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
        )
          .bind(
            crypto.randomUUID(),
            invite.organizationId,
            sessionData.user.id,
            role,
            new Date().toISOString(),
          )
          .run();
      }

      await workerEnv.AUTH_DB.prepare("UPDATE invitation SET status = 'accepted' WHERE id = ?")
        .bind(invite.id)
        .run();

      return new Response(
        JSON.stringify({ accepted: true, organizationName: invite.organizationName, role }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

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
          const tokenCheck = validateTokenClaims(
            claims,
            [baseURL, `${baseURL}/api/auth`],
            resource,
          );
          if (!tokenCheck.ok) {
            return new Response(
              JSON.stringify({
                error: tokenCheck.error ?? "invalid_token",
                error_description: tokenCheck.errorDescription ?? "Invalid access token.",
              }),
              {
                status: 401,
                headers: {
                  "Content-Type": "application/json",
                  "WWW-Authenticate": `Bearer error="${tokenCheck.error ?? "invalid_token"}", error_description="${tokenCheck.errorDescription ?? "Invalid access token."}"`,
                },
              },
            );
          }

          const tenantCtx = await resolveTenantContext(workerEnv.AUTH_DB, claims);
          if (!tenantCtx) {
            return new Response(
              JSON.stringify({
                error: "forbidden",
                error_description:
                  "Authenticated user is no longer an active member of this company.",
              }),
              { status: 403, headers: { "Content-Type": "application/json" } },
            );
          }

          return runWithTenantContext(tenantCtx, () =>
            mcpHandler(authedRequest, workerEnv, ctx),
          );
        },
        { resource },
      );

      return withCors(await protectedHandler(request));
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
