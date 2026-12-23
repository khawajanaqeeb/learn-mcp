Live MCP URL: https://learn-mcp-step-13.naqeebkns.workers.dev/mcp

Demo Video: https://youtu.be/qf9Ws8kfiws

# Step 13 — Durable Jobs with Cloudflare Workflows

## What Was Built

- **Database Schema (`db/migrations/010_sales_reports.sql` on `learn-mcp-2` `step-13`):**
  - Created `public.sales_reports` keyed by `PRIMARY KEY (org_id, run_id)` under **Forced Row-Level Security** with least-privilege grants for `stockroom_connector` (`TRUNCATE` revoked).
- **Durable Workflow (`src/workflows.ts` & `wrangler.jsonc`):**
  - Implemented and exported `GenerateSalesReportWorkflow extends WorkflowEntrypoint<Env, SalesReportWorkflowParams>`, bound as `SALES_REPORT_WORKFLOW` (`learn-mcp-step-13-sales-report`).
  - Four fixed-name, idempotent steps:
    1. `load-year-sales` — pure idempotent SQL aggregation via `forTenant` returning compact monthly, product, and customer totals.
    2. `save-draft-report` — idempotent upsert (`ON CONFLICT (org_id, run_id) DO UPDATE`) moving status to `awaiting_approval`.
    3. `wait-for-approval` — durable `step.waitForEvent` (`type: "manager-approval"`, timeout `"7 days"`), pausing with zero CPU across crashes and redeploys.
    4. `publish-report` — re-checks live D1 authority for both the approver (`admin`/`owner`) and starter (active `member`) right before publishing; marks `refused` with a clear reason if either lost access, otherwise marks `published`.
- **MCP Tools (`src/index.ts`):**
  - `start_sales_report` (rate-limited): creates the `sales_reports` row, launches `SALES_REPORT_WORKFLOW.create(...)` with the verified `TenantEnvelope`, and returns `runId` immediately.
  - `get_report_status` (read-only): returns `status`, `currentStep`, compact `summary` when ready, and any refusal/error reason, strictly scoped to the caller's company.
  - `approve_report` (admin-only, rate-limited): verifies company ownership and admin role, then sends the `"manager-approval"` event via `instance.sendEvent(...)` to resume the waiting Workflow.

## Automated Tests (`test/workflows.test.ts`)

- **`test/workflows.test.ts` — 2/2 passed:**
  1. Verified idempotent step retry (`saveDraftSalesReport` called twice), strict tenant isolation (Company B blocked on both `get_report_status` and `approve_report`), non-admin `403 Forbidden` on `approve_report`, and happy-path publication.
  2. Verified **authority at run time**: demoted the approver from `admin` to `member` in D1 between approval and publish — confirmed the publish step refused publication (`status: "refused"`, `publishedAt: null`) with a clear reason.

## Live Testing & Screenshots

- Deployed to `https://learn-mcp-step-13.naqeebkns.workers.dev/mcp` and tested live in both **Claude** (`claude1.png`–`claude5.png`) and **ChatGPT** (`chatgpt1.png`–`chatgpt7.png`), confirming `start_sales_report` → `get_report_status` (`awaiting_approval` with 2026 summary) → `approve_report` → `get_report_status` (`published` with timestamp & approval note).

## Practice Questions

Practice: 1 C, 2 B, 3 A, 4 D, 5 B, 6 B, 7 A, 8 C, 9 D, 10 C, 11 C, 12 A, 13 D, 14 B, 15 D

## Reflection

- **What I learned:** I learned how to build durable, multi-stage background jobs right inside my MCP Worker using Cloudflare Workflows (`GenerateSalesReportWorkflow`), splitting work into fixed-name idempotent `step.do` checkpoints, pausing with zero CPU using `step.waitForEvent` until an admin calls `approve_report`, and re-checking live D1 authority right before publishing so revoked or demoted users can never publish a report.
- **What was hard and how I got past it:** Designing the approval-to-publish boundary took care because a user's role can change while a Workflow sits waiting in `step.waitForEvent` for hours or days. I separated `verifyAndPublishSalesReport` so it queries D1 live for both the approver's admin role and the starter's active membership right inside the final publish step, and proved it in `test/workflows.test.ts` by demoting an approver mid-run and verifying the report ended in `status: "refused"`.
- **What I will learn next on my own:** Next, I want to learn how to layer the standard MCP Tasks extension (`tasks/list`, `tasks/get`, `tasks/result`, `tasks/cancel`) on top of this exact Cloudflare Workflow engine in Step 14.
