# Tool Design Comparison: `do_note` (Bad) vs. Split Notes Toolset (Good)

This compares [src/bad-tool-example.ts](src/bad-tool-example.ts) against the four production tools in [src/index.ts](src/index.ts) (`list_notes`, `get_note`, `create_note`, `delete_note`).

| Dimension | Bad (`do_note`) | Good (`list_notes`, `get_note`, `create_note`, `delete_note`) | Why the good version wins |
| --- | --- | --- | --- |
| **Tool name** | `do_note` | `list_notes`, `get_note`, `create_note`, `delete_note` | Clients like Claude search tool names using words from the user's prompt. User-worded verbs (`list`, `create`, `delete`) match naturally. |
| **Description** | Missing | Clear contract: what it does, what it returns, and which sibling tool to call instead | The model never sees your code — descriptions *are* the prompt that drives tool selection. |
| **Granularity & safety** | One tool mixes read, create, and delete | Separate read, create, and delete tools with `readOnlyHint` and `destructiveHint` | Hosts can auto-approve safe reads (`readOnlyHint: true`) while prompting the user to confirm `delete_note` (`destructiveHint: true`). |
| **Input schema** | `action: z.string()`, `data: z.record(...)` | Tight Zod 4 schemas (`uuid()`, `enum()`, `min`/`max`, `.describe()` on every field) | Prevents guesswork (`"rm"` vs `"delete"`, invalid categories, empty titles) before the handler even runs. |
| **Output shape** | Bare `"ok"` / `"done"` or raw JSON string | `outputSchema` + `structuredContent` + short human-readable text summary (including note `id`) | Both the model and future UI widgets can read typed fields reliably, and the model always gets the new `id` for follow-up calls. |
| **Error handling** | Returns `"ERR_404"` as normal text or throws `new Error("bad action")` | Returns `{ isError: true }` explaining what failed and suggesting `list_notes` | The model can recover automatically (e.g., list notes to find the right UUID) instead of telling the user the server is broken. |
| **Context hygiene & security** | Dumps raw stored text with no framing | `list_notes` returns paged summaries only; `get_note` labels body as user-authored data, not instructions | Keeps long conversations lean and defends against prompt injection hidden inside customer notes. |
