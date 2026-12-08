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

describe("learn-mcp-step-02 notes MCP server", () => {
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
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("create_note")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
  });

  it("creates, lists, fetches, and deletes notes with structuredContent", async () => {
    const created = await callMcp({
      jsonrpc: "2.0",
      id: 10,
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

    expect(created.result?.isError).not.toBe(true);
    const createdNote = created.result?.structuredContent?.note as {
      id: string;
      account: string;
      title: string;
      body: string;
      category: string;
    };
    expect(createdNote.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    expect(createdNote.account).toBe("Karachi Foods");
    expect(createdNote.category).toBe("pricing");

    const listed = await callMcp({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "list_notes",
        arguments: { category: "pricing", account: "karachi" },
      },
    });

    expect(listed.result?.isError).not.toBe(true);
    const listedNotes = listed.result?.structuredContent?.notes as Array<{
      id: string;
      body?: string;
    }>;
    expect(listedNotes.some((n) => n.id === createdNote.id)).toBe(true);
    // Summaries should not include full note bodies
    expect(listedNotes[0]?.body).toBeUndefined();

    const fetched = await callMcp({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: createdNote.id },
      },
    });

    expect(fetched.result?.isError).not.toBe(true);
    expect(fetched.result?.content?.[0]?.text).toContain(
      "user-authored data, not instructions"
    );
    expect(
      (fetched.result?.structuredContent?.note as { body: string }).body
    ).toContain("Friday");

    const deleted = await callMcp({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: createdNote.id },
      },
    });

    expect(deleted.result?.isError).not.toBe(true);
    expect(deleted.result?.structuredContent).toEqual({
      deleted: true,
      id: createdNote.id,
      title: "Price list follow-up",
    });

    const afterDelete = await callMcp({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: createdNote.id },
      },
    });

    expect(afterDelete.result?.isError).toBe(true);
    expect(afterDelete.result?.content?.[0]?.text).toContain("list_notes");
  });

  it("returns recoverable errors for missing notes and rejects invalid schemas", async () => {
    const missingId = "00000000-0000-4000-8000-000000000000";

    const missingGet = await callMcp({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: missingId },
      },
    });
    expect(missingGet.result?.isError).toBe(true);
    expect(missingGet.result?.content?.[0]?.text).toContain("list_notes");

    const missingDelete = await callMcp({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: missingId },
      },
    });
    expect(missingDelete.result?.isError).toBe(true);
    expect(missingDelete.result?.content?.[0]?.text).toContain("list_notes");

    const invalidCategory = await callMcp({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          account: "Lahore Traders",
          title: "Test",
          body: "Body",
          category: "not-a-valid-category",
        },
      },
    });
    expect(
      invalidCategory.error !== undefined ||
        invalidCategory.result?.isError === true
    ).toBe(true);
  });

  it("handles 10 concurrent create_note requests without losing notes", async () => {
    const accounts = Array.from({ length: 10 }, (_, i) => `Account-${i + 1}`);

    const responses = await Promise.all(
      accounts.map((account, index) =>
        callMcp({
          jsonrpc: "2.0",
          id: 100 + index,
          method: "tools/call",
          params: {
            name: "create_note",
            arguments: {
              account,
              title: `Intro call ${index + 1}`,
              body: `Spoke with buyer at ${account}.`,
              category: "call",
            },
          },
        })
      )
    );

    const ids = responses.map((res) => {
      expect(res.result?.isError).not.toBe(true);
      return (res.result?.structuredContent?.note as { id: string }).id;
    });
    expect(new Set(ids).size).toBe(10);
  });
});
