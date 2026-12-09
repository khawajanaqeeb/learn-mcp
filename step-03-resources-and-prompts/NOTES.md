Live `/mcp` URL: `https://learn-mcp-step-03.naqeebkns.workers.dev/mcp`

# Step 03 Notes: Resources and Prompts

## What this server does
Extends the Step 02 KV-backed Stockroom account notes server (`learn-mcp-step-03`, dedicated KV namespace `learn-mcp-step-03-notes` bound as `NOTES`) with the other two MCP primitives:

- **Tools (model-controlled):** `list_notes`, `get_note`, `create_note`, `delete_note`
- **Resources (app/user-controlled):** `note://{id}` resource template (`resources/list`, `resources/read`) with `capabilities.resources.listChanged: true` and `mcpHandler.notify.resourcesChanged()` called when notes are created or deleted
- **Prompt (user-controlled):** `summarize_notes` with an optional `tag` category argument (`call`, `follow-up`, `pricing`, `issue`, `general`)

## Tool, resource, or prompt? (Design review)
| Feature | Primitive | Who controls it | Why it belongs here |
| --- | --- | --- | --- |
| `list_notes` | Tool | Model | Needs dynamic filtering (`category`, `account`, `limit`, `cursor`) that the model chooses at runtime. |
| `get_note` | Tool | Model | Lets the model fetch a specific note's full body on demand, even in clients that do not expose resource pickers. |
| `create_note` | Tool | Model | Has side effects (writes to KV and emits `resourcesChanged`); resources and prompts must stay read-only. |
| `delete_note` | Tool | Model | Destructive side effect (`destructiveHint: true`); must be a separate tool so the host can ask for confirmation. |
| `note://{id}` | Resource template | App / User | Read-only data at a stable URI that a rep or host app can attach directly as context. |
| `summarize_notes` | Prompt | User | A repeatable manager workflow triggered on demand with an optional `tag` argument. |

**What should move later:** `summarize_notes` is a great candidate to become a **Skill served over MCP (`skill://`)** in Step 10, while keeping `list_notes` / `get_note` as tools so clients without resource pickers can still access the same notes.

## Why MCP prompts are rarely used today vs. Skills over MCP (Step 10)
- **Who picks it:** A **prompt** is user-triggered (the user has to know it exists and pick it from a menu). A **skill** is model-discovered and loaded automatically whenever the user's request matches the procedure.
- **When it loads:** Prompts expand into a fixed message template only when clicked. Skills travel as `skill://` resources and load progressively on demand when the task needs them.
- **Why skills work better across clients:** Prompt UI menus vary widely across MCP clients (and some clients don't surface prompts at all), whereas skills work naturally through standard `resources/read` and tool workflows in any client.

## Client testing notes (Claude, ChatGPT, MCP Inspector)
- **Claude Desktop:** Connected to `https://learn-mcp-step-03.naqeebkns.workers.dev/mcp`, saved the `Karachi Foods` pricing note via `create_note`, and surfaced **`Summarize Account Notes`** (`summarize_notes`) in the Plugins menu — running it produced the grouped weekly pricing summary.
- **ChatGPT (custom MCP server, No Auth):** Connected to the same live `/mcp` URL and read the exact `Karachi Foods` note created in Claude via the shared KV namespace. ChatGPT surfaced the notes **tools** rather than a separate resources/prompts picker, confirming why keeping tool access alongside resources and prompts is essential for portability.
- **Notifications note:** `mcpHandler.notify.resourcesChanged()` delivers `notifications/resources/list_changed` to clients holding an open `subscriptions/listen` stream on the same Worker isolate (which is sufficient for Step 03; cross-isolate push fan-out arrives with Durable Objects / Events in later steps).

## Run, test, and deploy
```bash
cd step-03-resources-and-prompts
npm install
npm run dev         # local server at http://127.0.0.1:8787/mcp
npm run typecheck   # wrangler types && tsc
npm test            # Vitest in Workers runtime (@cloudflare/vitest-plugin)
npm run deploy      # deploys learn-mcp-step-03 to Cloudflare Workers
```

## Reflection
- **What I learned:** I learned the difference between the three MCP primitives — the model picks tools, the app or user attaches resources (`note://{id}`), and the user triggers prompts (`summarize_notes`) — and saw firsthand that notes saved from Claude in Workers KV are immediately readable from ChatGPT through the same remote server.
- **What was hard and how I got past it:** Testing `subscriptions/listen` with `curl` locally gave `406` and `400` errors at first until i checked the MCP 2026-07-28 schema and included both MIME types in `Accept` plus `resourcesListChanged: true` and `_meta.protocolVersion`. Also, finding where Claude Desktop shows MCP prompts took a moment until we spotted `Summarize Account Notes` under the `+` → Plugins menu.
- **What I will learn next on my own:** Read the MCP 2026-07-28 Resources specification (`modelcontextprotocol.io/specification/2026-07-28/server/resources`) and review Better Auth + Cloudflare D1 basics before starting Step 04.
