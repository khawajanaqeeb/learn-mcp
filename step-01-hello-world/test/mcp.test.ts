import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    tools?: Array<{ name: string }>;
    content?: Array<{ type: string; text: string }>;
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

describe("learn-mcp-step-01 stateless MCP server", () => {
  it("lists both greet and get_time tools", async () => {
    const payload = await callMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });

    const toolNames = payload.result?.tools?.map((t) => t.name) ?? [];
    expect(toolNames).toEqual(expect.arrayContaining(["greet", "get_time"]));
    expect(toolNames).toHaveLength(2);
  });

  it("handles 20 concurrent greet calls without leaking state between requests", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User-${i + 1}`);

    const responses = await Promise.all(
      names.map((name, index) =>
        callMcp({
          jsonrpc: "2.0",
          id: index + 1,
          method: "tools/call",
          params: {
            name: "greet",
            arguments: { name },
          },
        })
      )
    );

    responses.forEach((payload, index) => {
      const expectedName = names[index];
      const text = payload.result?.content?.[0]?.text ?? "";
      expect(payload.id).toBe(index + 1);
      expect(payload.result?.isError).not.toBe(true);
      expect(text).toBe(
        `Hello, ${expectedName}! Welcome to Stockroom's MCP server.`
      );
    });
  });

  it("returns formatted time for a valid timezone and isError for an invalid one", async () => {
    const valid = await callMcp({
      jsonrpc: "2.0",
      id: 100,
      method: "tools/call",
      params: {
        name: "get_time",
        arguments: { timezone: "Asia/Karachi" },
      },
    });

    expect(valid.result?.isError).not.toBe(true);
    expect(valid.result?.content?.[0]?.text).toContain(
      "Current time in Asia/Karachi:"
    );

    const invalid = await callMcp({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: {
        name: "get_time",
        arguments: { timezone: "Invalid/Zone" },
      },
    });

    expect(invalid.result?.isError).toBe(true);
    expect(invalid.result?.content?.[0]?.text).toContain(
      'Invalid IANA timezone: "Invalid/Zone"'
    );
  });
});
