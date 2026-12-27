/**
 * Step 17: Two-part Automated MCP Eval Runner (`npm run evals`)
 *
 * Part A (Choice-Only):
 *   Reads `tools/list` from EVAL_MCP_URL, sends all 30 prompts from
 *   `evals/prompts.json` to the Claude Messages API with those tool definitions,
 *   and scores whether Claude picks the expected tool and key arguments WITHOUT
 *   executing any tool.
 *
 * Part B (Read-Only MCP Connector):
 *   Runs the read-only subset (`readOnly: true`) with EVAL_MCP_URL attached
 *   through the Claude API MCP connector so real read-only tool calls execute
 *   end to end (never running write/destructive tools automatically).
 *
 * Zero-Cost fallback:
 *   If ANTHROPIC_API_KEY is unset, validates `evals/prompts.json` cleanly and
 *   prints instructions for recording the 30-prompt manual pass in `evals/results.md`.
 */
import fs from "node:fs";
import path from "node:path";

interface EvalCase {
  id: string;
  role: string;
  prompt: string;
  expectedTool: string;
  expectedArgs: Record<string, unknown>;
  expectedWidget: string | null;
  readOnly: boolean;
}

interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

function loadDevVars(rootDir: string): Record<string, string> {
  const vars: Record<string, string> = {};
  const devVarsPath = path.join(rootDir, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return vars;
  for (const line of fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      vars[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }
  return vars;
}

async function fetchToolsList(
  mcpUrl: string,
  accessToken: string,
): Promise<McpToolDef[]> {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
  });
  if (!res.ok) {
    throw new Error(`tools/list failed with HTTP ${res.status}`);
  }
  const text = await res.text();
  const payload = text.trim().startsWith("{")
    ? JSON.parse(text)
    : JSON.parse(
        text
          .split(/\r?\n/)
          .find((l) => l.startsWith("data: "))!
          .slice(6),
      );
  return (payload.result?.tools ?? []) as McpToolDef[];
}

function matchesExpectedArgs(
  actual: Record<string, unknown> | undefined,
  expected: Record<string, unknown>,
): boolean {
  if (!actual) return Object.keys(expected).length === 0;
  for (const [k, v] of Object.entries(expected)) {
    const got = actual[k];
    if (typeof v === "string" && typeof got === "string") {
      if (!got.toLowerCase().includes(v.toLowerCase())) return false;
    } else if (Array.isArray(v) && Array.isArray(got)) {
      if (!v.every((item) => got.includes(item))) return false;
    } else if (got !== v) {
      return false;
    }
  }
  return true;
}

async function runChoiceOnlyCase(
  apiKey: string,
  tools: McpToolDef[],
  evalCase: EvalCase,
): Promise<{ chosenTool: string | null; chosenArgs: Record<string, unknown>; pass: boolean }> {
  const anthropicTools = tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema ?? { type: "object", properties: {} },
  }));

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: 512,
      tools: anthropicTools,
      messages: [{ role: "user", content: evalCase.prompt }],
    }),
  });
  if (!res.ok) {
    throw new Error(`Claude API returned HTTP ${res.status}: ${await res.text()}`);
  }
  const body = (await res.json()) as {
    content?: Array<{ type: string; name?: string; input?: Record<string, unknown> }>;
  };
  const toolUse = (body.content ?? []).find((b) => b.type === "tool_use");
  const chosenTool = toolUse?.name ?? null;
  const chosenArgs = toolUse?.input ?? {};
  const pass =
    chosenTool === evalCase.expectedTool &&
    matchesExpectedArgs(chosenArgs, evalCase.expectedArgs);
  return { chosenTool, chosenArgs, pass };
}

async function runReadOnlyMcpConnectorCase(
  apiKey: string,
  mcpUrl: string,
  accessToken: string,
  evalCase: EvalCase,
): Promise<{ calledTools: string[]; pass: boolean }> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "mcp-client-2025-11-20",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: 512,
      mcp_servers: [
        {
          type: "url",
          url: mcpUrl,
          name: "stockroom",
          authorization_token: accessToken,
        },
      ],
      messages: [{ role: "user", content: evalCase.prompt }],
    }),
  });
  if (!res.ok) {
    throw new Error(`MCP connector eval HTTP ${res.status}: ${await res.text()}`);
  }
  const body = (await res.json()) as {
    content?: Array<{ type: string; name?: string }>;
  };
  const calledTools = (body.content ?? [])
    .filter((b) => b.type === "mcp_tool_use" || b.type === "tool_use")
    .map((b) => b.name ?? "")
    .filter(Boolean);
  return {
    calledTools,
    pass: calledTools.includes(evalCase.expectedTool),
  };
}

async function main() {
  const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const promptsPath = path.join(rootDir, "evals", "prompts.json");
  const cases = JSON.parse(fs.readFileSync(promptsPath, "utf8")) as EvalCase[];

  // Validate dataset integrity
  const ids = new Set<string>();
  for (const c of cases) {
    if (!c.id || !c.prompt || !c.expectedTool) {
      throw new Error(`Invalid eval case: ${JSON.stringify(c)}`);
    }
    if (ids.has(c.id)) {
      throw new Error(`Duplicate eval ID: ${c.id}`);
    }
    ids.add(c.id);
  }
  console.log(`Validated ${cases.length} eval prompts (${cases.filter((c) => c.readOnly).length} read-only, ${cases.filter((c) => !c.readOnly).length} write/admin).`);

  const devVars = loadDevVars(rootDir);
  const apiKey = process.env.ANTHROPIC_API_KEY ?? devVars.ANTHROPIC_API_KEY ?? "";
  const mcpUrl =
    process.env.EVAL_MCP_URL ??
    devVars.EVAL_MCP_URL ??
    "https://learn-mcp-step-17.naqeebkns.workers.dev/mcp";
  const accessToken =
    process.env.EVAL_ACCESS_TOKEN ?? devVars.EVAL_ACCESS_TOKEN ?? "";

  if (!apiKey || apiKey.startsWith("sk-ant-replace")) {
    console.log(
      "ANTHROPIC_API_KEY not configured — skipping paid Claude API run (Quratulain Zero-Cost workflow). Use evals/results.md for your manual pass in claude.ai and ChatGPT.",
    );
    return;
  }

  if (!accessToken) {
    throw new Error("Set EVAL_ACCESS_TOKEN in .dev.vars to fetch tools/list and run MCP connector evals.");
  }

  console.log(`Fetching tools/list from ${mcpUrl}...`);
  const tools = await fetchToolsList(mcpUrl, accessToken);
  console.log(`Loaded ${tools.length} tool definitions.`);

  let partAPassed = 0;
  const rows: string[] = [];
  for (const c of cases) {
    const res = await runChoiceOnlyCase(apiKey, tools, c);
    if (res.pass) partAPassed += 1;
    rows.push(
      `| ${c.id} | ${c.expectedTool} | ${res.chosenTool ?? "(none)"} | ${c.expectedWidget ?? "—"} | ${res.pass ? "PASS" : "FAIL"} |`,
    );
  }

  const readOnlySample = cases.filter((c) => c.readOnly).slice(0, 5);
  let partBPassed = 0;
  for (const c of readOnlySample) {
    const res = await runReadOnlyMcpConnectorCase(apiKey, mcpUrl, accessToken, c);
    if (res.pass) partBPassed += 1;
  }

  console.log(`Part A (Choice-Only): ${partAPassed}/${cases.length} passed`);
  console.log(`Part B (Read-Only MCP Connector): ${partBPassed}/${readOnlySample.length} passed`);

  const report = [
    `# Automated Eval Run (${new Date().toISOString()})`,
    "",
    `- **Part A (Choice-Only):** ${partAPassed}/${cases.length}`,
    `- **Part B (Read-Only MCP Connector):** ${partBPassed}/${readOnlySample.length}`,
    "",
    "| ID | Expected Tool | Chosen Tool | Expected Widget | Result |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");

  fs.writeFileSync(path.join(rootDir, "evals", "automated-results.md"), report, "utf8");
  console.log("Wrote evals/automated-results.md");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
