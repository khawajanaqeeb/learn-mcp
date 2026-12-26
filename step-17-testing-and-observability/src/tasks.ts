import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import { getTenantContext, isAdminRole } from "./tenant";
import {
  cancelTaskRun,
  getSalesReportFromDb,
  listSalesReportsForOrg,
  verifyAndHandleLargeReportInput,
  type SalesReportRecord,
} from "./workflows";

const TaskIdParamsSchema = z.object({
  taskId: z.string().min(1),
});

const TasksListParamsSchema = z
  .object({
    cursor: z.string().optional(),
  })
  .optional();

const TasksCancelParamsSchema = z.object({
  taskId: z.string().min(1),
  reason: z.string().optional(),
});

const TasksUpdateParamsSchema = z.object({
  taskId: z.string().min(1),
  input: z
    .object({
      confirmed: z.boolean(),
    })
    .optional(),
  confirmed: z.boolean().optional(),
});

function formatTaskObject(report: SalesReportRecord) {
  const statusMessage =
    report.status === "input_required"
      ? (report.inputPrompt ?? "Confirmation required before continuing.")
      : report.status === "awaiting_approval"
        ? `Summary ready (${report.progressPct}%). Waiting for company admin approval via approve_report.`
        : report.status === "published"
          ? `Published at ${report.publishedAt ?? report.updatedAt}`
          : report.status === "cancelled"
            ? (report.cancelledReason ?? "Cancelled.")
            : report.status === "refused"
              ? (report.refusedReason ?? "Refused.")
              : report.status === "failed"
                ? (report.errorMessage ?? "Failed.")
                : `Running step: ${report.currentStep} (${report.progressPct}%)`;

  return {
    taskId: report.runId,
    status: report.mcpStatus,
    statusMessage,
    createdAt: report.createdAt,
    lastUpdatedAt: report.updatedAt,
    ttl: null,
    pollInterval: 3000,
    _meta: {
      progress: {
        current: report.progressPct,
        total: 100,
        step: report.currentStep,
      },
      ...(report.status === "input_required"
        ? {
            elicitation: {
              message: report.inputPrompt,
              requestedSchema: {
                type: "object",
                properties: {
                  confirmed: {
                    type: "boolean",
                    title: "Confirm large report",
                    description:
                      "Check to run this multi-year report, or uncheck to cancel.",
                  },
                },
                required: ["confirmed"],
              },
            },
          }
        : {}),
    },
  };
}

/**
 * Registers standard MCP Tasks extension JSON-RPC handlers (`tasks/get`,
 * `tasks/list`, `tasks/result`, `tasks/cancel`, `tasks/update`) backed by
 * Cloudflare Workflows + Neon `public.sales_reports` (Forced RLS).
 */
export function attachTasksHandlers(server: McpServer, workerEnv: Env): void {
  const lowLevel = server.server;

  lowLevel.setRequestHandler(
    "tasks/get",
    { params: TaskIdParamsSchema },
    async ({ taskId }) => {
      const tenant = getTenantContext();
      const report = await forTenant(workerEnv, tenant, (client) =>
        getSalesReportFromDb(client, tenant.orgId, taskId),
      );
      if (!report) {
        throw new Error(`Task "${taskId}" was not found.`);
      }
      return formatTaskObject(report);
    },
  );

  lowLevel.setRequestHandler(
    "tasks/list",
    { params: TasksListParamsSchema },
    async () => {
      const tenant = getTenantContext();
      const reports = await forTenant(workerEnv, tenant, (client) =>
        listSalesReportsForOrg(
          client,
          tenant.orgId,
          tenant.userId,
          isAdminRole(tenant.role),
          20,
        ),
      );
      return {
        tasks: reports.map(formatTaskObject),
      };
    },
  );

  lowLevel.setRequestHandler(
    "tasks/result",
    { params: TaskIdParamsSchema },
    async ({ taskId }) => {
      const tenant = getTenantContext();
      const report = await forTenant(workerEnv, tenant, (client) =>
        getSalesReportFromDb(client, tenant.orgId, taskId),
      );
      if (!report) {
        throw new Error(`Task "${taskId}" was not found.`);
      }
      if (report.mcpStatus === "cancelled") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Task "${taskId}" was cancelled: ${report.cancelledReason ?? "Cancelled by user."}`,
            },
          ],
        };
      }
      if (report.mcpStatus === "failed") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Task "${taskId}" failed: ${report.refusedReason ?? report.errorMessage ?? "Unknown error."}`,
            },
          ],
        };
      }
      if (!report.summary) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Task "${taskId}" is still ${report.status} (${report.progressPct}%). Poll tasks/get until completed.`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `Sales Report ${report.runId} (${report.reportYear}, ${report.monthsSpan} months) — ${report.status}: ${report.summary.totalPaidOrders} paid order(s), Grand Total Paid Revenue $${report.summary.grandTotalPaidRevenue.toFixed(2)}.`,
          },
        ],
        structuredContent: {
          organizationId: tenant.orgId,
          runId: report.runId,
          status: report.status,
          mcpStatus: report.mcpStatus,
          summary: report.summary,
          publishedAt: report.publishedAt,
        },
      };
    },
  );

  lowLevel.setRequestHandler(
    "tasks/cancel",
    { params: TasksCancelParamsSchema },
    async ({ taskId, reason }) => {
      const tenant = getTenantContext();
      const report = await forTenant(workerEnv, tenant, (client) =>
        getSalesReportFromDb(client, tenant.orgId, taskId),
      );
      if (!report) {
        throw new Error(`Task "${taskId}" was not found.`);
      }
      if (report.startedByUserId !== tenant.userId && !isAdminRole(tenant.role)) {
        throw new Error(
          `403 Forbidden: Only the user who started task "${taskId}" or a company admin may cancel it.`,
        );
      }

      await cancelTaskRun(workerEnv, {
        orgId: tenant.orgId,
        runId: taskId,
        reason: reason ?? "Cancelled by user via tasks/cancel.",
      });

      const updated = await forTenant(workerEnv, tenant, (client) =>
        getSalesReportFromDb(client, tenant.orgId, taskId),
      );
      return formatTaskObject(
        updated ?? { ...report, status: "cancelled", mcpStatus: "cancelled" },
      );
    },
  );

  lowLevel.setRequestHandler(
    "tasks/update",
    { params: TasksUpdateParamsSchema },
    async (params) => {
      const tenant = getTenantContext();
      const { taskId } = params;
      const confirmed = params.input?.confirmed ?? params.confirmed ?? false;

      const report = await forTenant(workerEnv, tenant, (client) =>
        getSalesReportFromDb(client, tenant.orgId, taskId),
      );
      if (!report) {
        throw new Error(`Task "${taskId}" was not found.`);
      }
      if (report.status !== "input_required") {
        throw new Error(
          `Task "${taskId}" is not waiting for input (current status: ${report.status}).`,
        );
      }

      await verifyAndHandleLargeReportInput(workerEnv, {
        orgId: tenant.orgId,
        runId: taskId,
        startedByUserId: report.startedByUserId,
        responderUserId: tenant.userId,
        confirmed,
      });

      const updated = await forTenant(workerEnv, tenant, (client) =>
        getSalesReportFromDb(client, tenant.orgId, taskId),
      );
      return formatTaskObject(updated ?? report);
    },
  );
}
