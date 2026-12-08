import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Deliberately badly designed tool for Step 02 comparison.
 * NOT registered on the live server — see TOOL-DESIGN-COMPARISON.md.
 */
export function registerBadNoteTool(
  server: McpServer,
  kv: KVNamespace
): void {
  server.registerTool(
    "do_note",
    {
      // Problem 1: No title, no description, no annotations.
      // Problem 2: Loose schema mixing read, create, and delete in one tool.
      inputSchema: z.object({
        action: z.string(),
        data: z.record(z.string(), z.unknown()).optional(),
      }),
    },
    async ({ action, data }) => {
      if (action === "add") {
        const id = crypto.randomUUID();
        await kv.put(`note:${id}`, JSON.stringify(data ?? {}));
        // Problem 3: Bare "ok" — omits the ID and returns no structuredContent.
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (action === "rm") {
        const id = String(data?.id ?? "");
        // Problem 4: Deletes silently without checking existence or destructiveHint.
        await kv.delete(`note:${id}`);
        return { content: [{ type: "text", text: "done" }] };
      }

      if (action === "get") {
        const raw = await kv.get(`note:${String(data?.id ?? "")}`);
        if (!raw) {
          // Problem 5: Opaque error with no recovery hint and no isError flag.
          return { content: [{ type: "text", text: "ERR_404" }] };
        }
        return { content: [{ type: "text", text: raw }] };
      }

      // Problem 6: Throws an unhandled exception instead of a recoverable tool error.
      throw new Error("bad action");
    }
  );
}
