Live `/mcp` URL: `https://learn-mcp-step-01.naqeebkns.workers.dev/mcp`

# Step 01 Notes: Minimal Remote MCP Server on Cloudflare

## What this server does
A stateless remote MCP server running on Cloudflare Workers (`learn-mcp-step-01`) over Streamable HTTP at `/mcp`, built with `createMcpHandler` (`agents/mcp/server`), MCP SDK v2 (`@modelcontextprotocol/server`), and Zod 4.

- **`greet`** — Takes a required `name` string and returns a greeting.
- **`get_time`** — Takes an optional IANA `timezone` (defaults to `UTC`) and returns the formatted date/time and ISO timestamp (or a clean `isError: true` response for invalid timezones).

`createMcpHandler` is initialized once at module level with a `createServer()` factory that builds a fresh `McpServer` for every incoming request, keeping no per-request state in module scope.

## Run locally
```bash
cd step-01-hello-world
npm install
npm run dev
```
The local MCP endpoint is available at `http://localhost:8787/mcp`.

To inspect and call tools interactively with the MCP Inspector:
```bash
npx @modelcontextprotocol/inspector
```
Connect using **Streamable HTTP** to `http://localhost:8787/mcp`.

## Type-check and test
```bash
npm run typecheck   # runs wrangler types && tsc
npm test            # runs Vitest in the Workers runtime (@cloudflare/vitest-plugin)
```
`test/mcp.test.ts` verifies tool discovery (`tools/list`), `get_time` valid/invalid timezone handling, and 20 concurrent `greet` calls to prove no state leaks between requests.

## Deploy
```bash
npx wrangler login
npm run deploy
```
Deployed Worker URL: `https://learn-mcp-step-01.naqeebkns.workers.dev`
MCP endpoint for clients (Claude & ChatGPT): `https://learn-mcp-step-01.naqeebkns.workers.dev/mcp`

## Reflection
- **What I learned:** *I learned how a stateless HTTP MCP endpoint handles each request independently without storing data in memory, and how to deploy a Cloudflare Worker and connect it to Claude and ChatGPT.*
- **What was hard and how I got past it:** *Connecting my server in MCP Inspector, claiming my Cloudflare workers.dev subdomain, and configuring ChatGPT's authentication were tricky at first. I got past them step by step by switching MCP Inspector to my local /mcp URL, setting up my naqeebkns.workers.dev subdomain in the Cloudflare dashboard, and changing ChatGPT's auth setting to No Auth.*
- **What I will learn next on my own:** *Study Zod v4 schema validation in depth in the official Zod docs (zod.dev) and explore Cloudflare Workers bindings and configuration in the Cloudflare Workers docs (developers.cloudflare.com/workers/).*
