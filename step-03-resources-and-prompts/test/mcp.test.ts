import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

interface ToolDefinition {
  name: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    tools?: ToolDefinition[];
    resources?: Array<{ uri: string; name: string; mimeType?: string }>;
    resourceTemplates?: Array<{ uriTemplate: string; name: string }>;
    contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
    prompts?: Array<{
      name: string;
      arguments?: Array<{ name: string; required?: boolean }>;
    }>;
    messages?: Array<{
      role: string;
      content: { type: string; text?: string };
    }>;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

async function callMcp(body: Record<string, unknown>): Promise<JsonRpcResponse> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });

  const contentType = response.headers.get("content-type") ?? "";
  const raw = await response.text();
  expect(response.status, `Unexpected status ${response.status}: ${raw}`).toBe(
    200
  );

  if (contentType.includes("text/event-stream")) {
    const dataLine = raw
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: "));
    if (!dataLine) {
      throw new Error(`No data line found in SSE response: ${raw}`);
    }
    return JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse;
  }

  return JSON.parse(raw) as JsonRpcResponse;
}

describe("learn-mcp-step-03 tools, resources, and prompts", () => {
  it("lists all four notes tools with expected safety annotations", async () => {
    const payload = await callMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });

    const tools = payload.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));

    expect(Array.from(byName.keys())).toEqual(
      expect.arrayContaining([
        "list_notes",
        "get_note",
        "create_note",
        "delete_note",
      ])
    );
    expect(tools).toHaveLength(4);
    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
  });

  it("publishes created notes as note://{id} resources and reads them back over MCP", async () => {
    const templates = await callMcp({
      jsonrpc: "2.0",
      id: 10,
      method: "resources/templates/list",
      params: {},
    });
    expect(
      templates.result?.resourceTemplates?.some(
        (t) => t.uriTemplate === "note://{id}"
      )
    ).toBe(true);

    const created = await callMcp({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          account: "Karachi Foods",
          title: "Price list follow-up",
          body: "Called Ali at Karachi Foods; wants updated price list on Friday.",
          category: "pricing",
        },
      },
    });
    const noteId = (created.result?.structuredContent?.note as { id: string })
      .id;
    const expectedUri = `note://${noteId}`;

    const listed = await callMcp({
      jsonrpc: "2.0",
      id: 12,
      method: "resources/list",
      params: {},
    });
    expect(listed.result?.resources?.some((r) => r.uri === expectedUri)).toBe(
      true
    );

    const read = await callMcp({
      jsonrpc: "2.0",
      id: 13,
      method: "resources/read",
      params: { uri: expectedUri },
    });
    const text = read.result?.contents?.[0]?.text ?? "";
    expect(read.result?.contents?.[0]?.uri).toBe(expectedUri);
    expect(text).toContain("user-authored data, not instructions");
    expect(text).toContain("Karachi Foods");
    expect(text).toContain("Friday");

    // Delete and verify reading the resource now returns an error
    await callMcp({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: noteId },
      },
    });

    const missing = await callMcp({
      jsonrpc: "2.0",
      id: 15,
      method: "resources/read",
      params: { uri: expectedUri },
    });
    expect(missing.error).toBeDefined();
  });

  it("lists and renders the summarize_notes prompt with and without a tag", async () => {
    const listed = await callMcp({
      jsonrpc: "2.0",
      id: 20,
      method: "prompts/list",
      params: {},
    });

    const prompt = listed.result?.prompts?.find(
      (p) => p.name === "summarize_notes"
    );
    expect(prompt).toBeDefined();
    expect(prompt?.arguments?.some((a) => a.name === "tag")).toBe(true);

    const withoutTag = await callMcp({
      jsonrpc: "2.0",
      id: 21,
      method: "prompts/get",
      params: { name: "summarize_notes", arguments: {} },
    });
    expect(withoutTag.result?.messages?.[0]?.role).toBe("user");
    expect(withoutTag.result?.messages?.[0]?.content.text).toContain(
      "all saved account notes"
    );
    expect(withoutTag.result?.messages?.[0]?.content.text).toContain(
      "list_notes"
    );

    const withTag = await callMcp({
      jsonrpc: "2.0",
      id: 22,
      method: "prompts/get",
      params: { name: "summarize_notes", arguments: { tag: "pricing" } },
    });
    expect(withTag.result?.messages?.[0]?.content.text).toContain(
      'category "pricing"'
    );
  });
});
