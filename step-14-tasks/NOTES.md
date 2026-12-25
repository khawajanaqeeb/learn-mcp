Live MCP URL: https://learn-mcp-step-14.naqeebkns.workers.dev/mcp

Demo Video: https://youtu.be/WXdGSRZ5mvs

# Step 14 — Long-Running Work with MCP Tasks

## What Was Built

- **Database Schema (`db/migrations/011_tasks_metadata.sql` on `learn-mcp-2` `step-14`):**
  - Extended `public.sales_reports` (under **Forced Row-Level Security**) with `progress_pct` (0–100), `months_span` (1–60), `input_prompt`, `cancelled_at`, `cancelled_reason`, and `'input_required'` / `'cancelled'` statuses.
- **Upgraded Durable Workflow (`src/workflows.ts`):**
  - Reports real step-by-step progress (`10%` queued → `20%` `input_required` → `50%` `load-year-sales` → `85%` `save-draft-report` / `awaiting_approval` → `100%` `published`).
  - When `monthsSpan > 12`, pauses in **`input_required`** (`step.waitForEvent("wait-for-large-report-confirm", { type: "large-report-confirm", timeout: "24 hours" })`) and re-checks live D1 membership when resumed via `tasks/update` — cancelling the task if the starter was removed while waiting.
  - Supports `cancelTaskRun(...)` which terminates the backing Cloudflare Workflow instance (`instance.terminate()`) and marks the Neon row `cancelled`.
- **Standard MCP Tasks Protocol (`src/tasks.ts` & `src/index.ts`):**
  - Registered `tasks/get`, `tasks/list`, `tasks/result`, `tasks/cancel`, and `tasks/update` on `server.server` using MCP SDK v2's `setRequestHandler` API.
  - Enforced strict company + user ownership checks: foreign-company task IDs return the exact same `"not found"` error as nonexistent IDs, and `tasks/cancel` allows only the starter or a company admin.
  - Registered `generate_sales_report` (linked to `TaskStatus` widget) and `cancel_sales_report`, while keeping Step 13's `start_sales_report`, `get_report_status`, and `approve_report` working as fallbacks.
- **Interactive `TaskStatus` React Widget (`widgets/task-status/TaskStatus.tsx`, `ui://stockroom/task-status.html`):**
  - Bundled into a self-contained CSP-safe single-file HTML bundle (`451.0 KB`, zero external CDN tags, zero `window.openai`), showing live progress bar, status badge, **Refresh Status**, **Approve & Publish**, **Cancel Task**, and report summary.

## Automated Tests (`test/tasks.test.ts`)

- **`test/tasks.test.ts` — 3/3 passed:**
  1. Verified `TaskStatus` bundle is self-contained CSP-safe HTML and linked to `generate_sales_report`.
  2. Verified foreign-company refusal on `tasks/get` and `tasks/cancel` (identical `"not found"` error) and clean cancellation via `tasks/cancel`.
  3. Verified **authority at run time during `input_required`**: removed the starter from D1 while an 18-month task waited for confirmation and proved the task was cancelled instead of continuing.

## Client Support Status & Live Testing

- **Client support status (per MCP Extensions Client Support Matrix, Dec 2026):** `io.modelcontextprotocol/tasks` is GA in Claude and Claude Code for Pro/Max/Ultra (rolling out to Team/Enterprise); ChatGPT support is still rolling out, so our Step 13 fallback tools (`start_sales_report`, `get_report_status`, `approve_report`) plus the interactive `TaskStatus` widget ensure full functionality in both clients.
- Deployed to `https://learn-mcp-step-14.naqeebkns.workers.dev/mcp` and tested live in both **Claude** (`claude1.png`–`claude5.png`) and **ChatGPT** (`chatgpt1.png`–`chatgpt7.png`), verifying `generate_sales_report`, the `TaskStatus` progress widget, approval/publication, and cancellation.

## Practice Questions

Practice: 1 B, 2 D, 3 A, 4 B, 5 C, 6 A, 7 D, 8 C, 9 D, 10 A, 11 D, 12 C, 13 C, 14 B, 15 B

## Reflection

- **What I learned:** I learned how to expose my Step 13 Cloudflare Workflow through the standard MCP Tasks protocol (`tasks/get`, `tasks/list`, `tasks/result`, `tasks/cancel`, `tasks/update`), report real step-by-step progress (`10%` → `20%` → `50%` → `85%` → `100%`) in a `TaskStatus` React widget, pause multi-year reports in `input_required` with live D1 membership re-checks, and terminate the backing Workflow on cancellation while keeping plain fallback tools for clients without Tasks support.
- **What was hard and how I got past it:** When I set up Step 14, I hit Cloudflare's 10-D1 free-plan limit so I reused `learn-mcp-step-13-auth`, and Claude initially failed to connect because Better Auth's `jwks` signing key in that database was encrypted with Step 13's `BETTER_AUTH_SECRET`. Syncing `BETTER_AUTH_SECRET` on `learn-mcp-step-14` fixed the OAuth handshake immediately, and switching `setRequestHandler` in `src/tasks.ts` to MCP SDK v2's `(method, { params }, handler)` signature resolved all TypeScript checks cleanly.
- **What I will learn next on my own:** Next, I want to learn how to stream real-time updates from my server using the MCP Events extension in Step 15 so clients can react to order and report changes without polling.
