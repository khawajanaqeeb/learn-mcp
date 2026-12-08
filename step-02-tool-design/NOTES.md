Live `/mcp` URL: `https://learn-mcp-step-02.naqeebkns.workers.dev/mcp`

# Step 02 Notes: Designing Good Tools

## What this server does
A stateless remote MCP server on Cloudflare Workers (`learn-mcp-step-02`) over Streamable HTTP at `/mcp` that exposes four Stockroom account notes tools backed by Cloudflare Workers KV (`NOTES` binding, namespace `learn-mcp-step-02-notes`):

- **`list_notes`** (`readOnlyHint: true`) — Returns paged summaries (`id`, `account`, `title`, `category`, `createdAt`) with optional `category` enum, `account` filter, `limit`, and `cursor`.
- **`get_note`** (`readOnlyHint: true`) — Fetches one full note by UUID and frames the body as user-authored data (not instructions).
- **`create_note`** (`readOnlyHint: false`, `destructiveHint: false`) — Validates inputs with Zod 4 (`account`, `title`, `body`, `category` enum), writes to KV with summary metadata, and returns the created note + UUID.
- **`delete_note`** (`readOnlyHint: false`, `destructiveHint: true`) — Verifies the note exists, deletes it from KV, and returns a recoverable `isError` hint (`list_notes`) if not found.

All four tools define an `outputSchema` and return both `structuredContent` and a short human-readable text summary. See [TOOL-DESIGN-COMPARISON.md](TOOL-DESIGN-COMPARISON.md) and [src/bad-tool-example.ts](src/bad-tool-example.ts) for the before/after comparison.

## Run locally
```bash
cd step-02-tool-design
npm install
npm run dev
```
Local MCP endpoint: `http://localhost:8787/mcp` (inspectable with `npx @modelcontextprotocol/inspector`).

## Type-check and test
```bash
npm run typecheck   # runs wrangler types && tsc
npm test            # runs Vitest in the Workers runtime (@cloudflare/vitest-plugin)
```

## Deploy
```bash
npx wrangler kv namespace create learn-mcp-step-02-notes
npm run deploy
```
Deployed Worker URL: `https://learn-mcp-step-02.naqeebkns.workers.dev`
MCP endpoint: `https://learn-mcp-step-02.naqeebkns.workers.dev/mcp`

## Reflection
- **What I learned:** Splitting reads, creates, and deletes into separate tools with tight Zod 4 schemas, `structuredContent`, and annotations (`readOnlyHint` and `destructiveHint`) makes Claude and ChatGPT pick the right tool reliably instead of guessing, and storing notes in Workers KV keeps them shared across every copy of the Worker.
- **What was hard and how I got past it:** At first I wondered if something was broken when opening `/mcp` in the browser returned `Method not allowed`, and when my `pricing` filter didn't show the Karachi Foods note I had just saved. Checking the response showed that browsers send `GET` while MCP expects `POST`, and the model had actually saved that note under `follow-up` from my enum — which proved the schema and filtering were working as designed.
- **What I will learn next on my own:** Read the Cloudflare Workers KV docs (`developers.cloudflare.com/kv/`) on eventual consistency and metadata limits, and review MCP resources and prompts in the 2026-07-28 spec before starting Step 03.
