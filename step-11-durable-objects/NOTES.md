Live MCP URL: https://learn-mcp-step-11.naqeebkns.workers.dev/mcp

Demo Video: https://youtu.be/y34CrIvaucg

# Step 11 — Per-User State with Durable Objects

## What Was Built

- **SQLite-Backed `UserState` Durable Object (`src/user-state.ts`):**
  - Defined `UserState extends DurableObject<Env>` bound as `USER_STATE` in `wrangler.jsonc` (`new_sqlite_classes: ["UserState"]`) and exported from `src/index.ts`, while keeping `/mcp` stateless via `createMcpHandler`.
  - Every instance is named strictly from the verified OAuth tenant context using `tenantObjectName(tenant, "user")` → `org:<orgId>:user:<userId>` (never from tool input).
  - **Draft Order Storage + 24-Hour Alarm:** `addToDraft`, `getDraft`, `clearDraft`, and `alarm()` store multi-call draft orders in `ctx.storage` and automatically clear any draft left untouched for 24 hours.
  - **Exact Per-User Write Rate Limit:** `checkWriteRateLimit` enforces at most **20 write-tool calls per 60-second sliding window** per user with strong consistency, returning a clear recoverable error telling the model how many seconds to wait and not to retry immediately.
- **Draft Order Tools & Rate-Limit Enforcement (`src/index.ts`):**
  - Added `add_to_draft`, `view_draft`, `clear_draft`, and `submit_draft` (validates draft → creates real order in Neon Postgres via `createOrder` → clears draft **only after** Neon confirms the save).
  - Enforced `enforceWriteRateLimit(env, tenant)` at the start of every write tool (`create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `update_company_playbook`, `add_policy_document`, `invite_member`, `remove_member`).

## Automated Tests (`test/durable-objects.test.ts`)

- **`test/durable-objects.test.ts` — 3/3 passed:**
  1. Proved two users with the exact same `userId` in different companies (`orgA` vs `orgB`) route to separate `UserState` Durable Objects with zero cross-tenant leakage.
  2. Proved the full multi-call draft lifecycle over `/mcp`: `add_to_draft` (quantity merging) → `view_draft` → `submit_draft` writes the real order to Neon Postgres and clears the draft only after save.
  3. Proved **25 truly simultaneous `Promise.all` write calls** allow **exactly 20** and reject **5** with positive `retryAfterSeconds`, both directly on `UserState` and through `/mcp`.

## Live Testing & Screenshots

- Deployed to `https://learn-mcp-step-11.naqeebkns.workers.dev/mcp` and tested live in both **Claude** (`claude1.png`–`claude6.png`) and **ChatGPT** (`chatgpt1.png`–`chatgpt7.png`).
- Verified multi-message draft building, draft preservation when an invalid SKU was submitted, successful order creation after fixing the SKU, and exact rate-limit enforcement on call 21/20 where Claude respected the wait-time error and stopped retrying.

## Practice Questions

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 D, 7 A, 8 B, 9 C, 10 C, 11 D, 12 B, 13 A, 14 C, 15 D

## Reflection

- **What I learned:** I learned how to keep my `/mcp` handler stateless while storing strongly consistent per-user state in a SQLite-backed Cloudflare Durable Object (`UserState`), routed strictly by `org:<orgId>:user:<userId>` from the verified OAuth token, supporting multi-message draft orders (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`), a 24-hour cleanup alarm, and an exact 20/min per-user write rate limit with clear recoverable errors.
- **What was hard and how I got past it:** While testing live, I ran into a realistic SKU typo (`SKU-OIL-5L` instead of `SKU-OIL-5`) and also hit Neon's free 10-branch project limit so I had to plan my branching carefully. Seeing `submit_draft` keep my draft intact on failure instead of losing items — and seeing Claude stop automatically on call 21 when my rate-limit error told it to wait 28 seconds — confirmed both safety rails worked end to end, and my `Promise.all` test proved exact concurrency safety under 25 simultaneous calls.
- **What I will learn next on my own:** Next, I want to learn how to offload heavy bulk work like CSV/order imports to Cloudflare Queues in Step 12 so tool calls stay fast while background consumers process batches reliably.
