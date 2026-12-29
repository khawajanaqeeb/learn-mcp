Live MCP URL: https://learn-mcp-step-20.naqeebkns.workers.dev/mcp

Demo Video: https://youtu.be/y0C4AjUgr5g

# Step 20: Billing and Distribution — Charging for Your Server and Listing It

## What Was Built

1. **Neon Billing Schema (`db/migrations/014_billing.sql`):**
   - Added `public.company_plans` (`free`, `pro`, `team`, `status`, `last_event_created_at`), `public.billing_checkout_sessions` (server-recorded `session_id -> (org_id, target_plan_id)`), and `public.stripe_webhook_events` (`event_id` idempotency) — all protected by **Forced Row-Level Security**.
   - Added narrow `SECURITY DEFINER` lookup functions (`lookup_org_for_checkout_session`, `lookup_org_for_subscription`) so unauthenticated Stripe webhooks resolve the company strictly from our stored Neon record (never from client metadata), then enter `forTenant`.
2. **Per-Company Metering & Stripe Test-Mode Billing (`src/company-usage.ts`, `src/billing.ts`, `src/index.ts`):**
   - Added the SQLite-backed **`CompanyUsage` Durable Object** named strictly `org:<orgId>` (`tenantObjectName(tenant, "company")`), serializing monthly `toolCalls`, `reportRuns`, and `bulkImports` counts atomically.
   - Configured 3 plans (`Free Starter`: 50 calls / 2 reports; `Pro` \$29/mo: 2,000 calls / 50 reports; `Team` \$99/mo: 15,000 calls / 500 reports).
   - Added `POST /webhooks/stripe` with raw-body HMAC-SHA256 `Stripe-Signature` verification, duplicate event deduplication, out-of-order protection (`event.created < last_event_created_at`), and cancellation handling (`customer.subscription.deleted` stops queued background work at run time).
   - Added `get_my_plan` + the **`plan-usage` React widget** (`ui://stockroom/plan-usage.html`, 449.7 KB, zero card inputs in chat, opens Stripe Checkout outside the chat via `app.openLink`) and admin-only `upgrade_plan` (URL-mode elicitation + plain link fallback).
   - Added `HIDE_UPGRADE_LINKS` env toggle for **OpenAI Plugin Guidelines §5.1** compliance.
3. **Directory Distribution Package ([DISTRIBUTION.md](./DISTRIBUTION.md)):**
   - Completed Claude Connectors Directory and ChatGPT Plugin Directory checklists, Privacy Policy & Terms of Service draft, Reviewer Test Account plan, `wrangler secret put` commands for Stripe test keys, and list of items remaining before a real public submission.

## Automated Billing Attack Tests (`test/billing.test.ts`)

Ran `npx vitest run test/billing.test.ts` inside the Cloudflare Workers runtime — **4/4 tests (all 6 attack scenarios) passed**:
1. Non-admin member calling `upgrade_plan` refused with `403 Forbidden`.
2. Spoofed `metadata.org_id = orgB` on Company A's Checkout session webhook ignored — only Company A upgraded to `pro`; Company B stayed on `free`; invalid signatures returned `400`.
3. Duplicate Stripe `event_id` ignored (`duplicate_ignored`).
4. Stale older cancellation event ignored (`stale_event_ignored`), preserving the newer `pro` upgrade.
5. 20 simultaneous `Promise.all` calls against limit 5 in `CompanyUsage` DO allowed **exactly 5** and refused **15** (Company B remained at `0`).
6. Subscription cancellation (`customer.subscription.deleted`) downgraded to `free`/`cancelled` and `verifyCompanyPlanForBackgroundWork` immediately stopped queued background work.

## Live Testing & Screenshots

Tested live against `https://learn-mcp-step-20.naqeebkns.workers.dev/mcp` (including a live signed test-mode `checkout.session.completed` webhook via `scripts/simulate-stripe-webhook.ts` upgrading `bitcraft's Company` from `Free Starter` to `Pro`):
- **Claude:** `claude1.png`–`claude4.png` (`get_my_plan` before/after upgrade, `upgrade_plan` URL-mode Checkout link)
- **ChatGPT:** `chatgpt1.png`–`chatgpt6.png`
- **Smoke & Webhook Verification:** `mcp1.png`–`mcp2.png`

## Practice Questions

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 A, 7 C, 8 D, 9 D, 10 A, 11 C, 12 B, 13 D, 14 C, 15 B

## Reflection

- **What I learned:** I learned how to turn an MCP server into a sellable SaaS product with 3 Stripe plans (`free`, `pro`, `team`) stored under Forced RLS in Neon, strongly consistent per-company monthly usage metering in a `CompanyUsage` Durable Object (`org:<orgId>`), raw-body HMAC-verified Stripe webhooks with idempotency and out-of-order protection, URL-mode elicitation keeping Checkout outside the chat, a `plan-usage` widget, and a complete `DISTRIBUTION.md` package with `HIDE_UPGRADE_LINKS` for OpenAI §5.1 compliance.
- **What was hard and how I got past it:** Designing the unauthenticated Stripe webhook to resolve the right company under Forced RLS without ever trusting client-controlled metadata—and testing a real signed `checkout.session.completed` upgrade live—was tricky at first; adding the narrow `SECURITY DEFINER` `lookup_org_for_checkout_session` function paired with `scripts/simulate-stripe-webhook.ts` got all 6 billing attack tests passing and upgraded my live company from Free to Pro cleanly.
- **What I will learn next on my own:** Next I will apply everything from Steps 1 to 20 to build a brand-new client-ready product from scratch — Stockroom Inventory — in the Step 21 Capstone.
