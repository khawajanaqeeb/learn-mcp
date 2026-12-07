import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const greetInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name cannot be empty.")
    .describe("The name of the person to greet."),
});

const getTimeInputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Optional IANA timezone name (for example, 'UTC', 'America/New_York', or 'Asia/Karachi'). Defaults to 'UTC'."
    ),
});

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet",
      description: "Return a friendly greeting for the given person's name.",
      inputSchema: greetInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => ({
      content: [
        {
          type: "text",
          text: `Hello, ${name}! Welcome to Stockroom's MCP server.`,
        },
      ],
    })
  );

  server.registerTool(
    "get_time",
    {
      title: "Get Current Time",
      description:
        "Return the current date and time, optionally formatted for an IANA timezone such as 'UTC' or 'America/New_York'.",
      inputSchema: getTimeInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date();

      try {
        const formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);

        return {
          content: [
            {
              type: "text",
              text: `Current time in ${tz}: ${formatted} (ISO: ${now.toISOString()})`,
            },
          ],
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone: "${tz}". Use a valid timezone such as "UTC" or "America/New_York".`,
            },
          ],
        };
      }
    }
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
