# Stockroom MCP Server — Directory Distribution & Listing Package

> **Server Name:** Stockroom Sales Assistant (`learn-mcp-step-20`)  
> **MCP Endpoint:** `https://learn-mcp-step-20.naqeebkns.workers.dev/mcp`  
> **Auth:** OAuth 2.1 + PKCE (`/.well-known/oauth-authorization-server`, RFC 9728 Protected Resource Metadata, Better Auth on Cloudflare D1)

---

## 1. Public Directory vs. Custom Connector

- **Public Directory Listing (Claude Connectors Directory & ChatGPT Plugin Directory):** Best for multi-tenant SaaS products like Stockroom where small distributors discover, install, and sign in with their own company accounts.
- **Private Custom Connector (by URL):** Best for single-enterprise FDE engagements where a client wants the server strictly for its own staff behind corporate SSO/OAuth with no public discoverability.

---

## 2. Claude Connectors Directory Review Checklist

- [x] **Authentication:** Standard OAuth 2.1 + PKCE with audience-bound JWTs (`aud === ${baseURL}/mcp`) — no static bearer keys.
- [x] **Tool Annotations:** Every tool declares `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint`.
- [x] **Safe Destructive Actions:** Destructive tools (`cancel_order`, `remove_member`, `clear_draft`, `cancel_sales_report`, `unsubscribe_events`) require explicit confirmation via form-mode elicitation + HMAC-sealed `requestState` (and two-call fallback).
- [x] **External Checkout Only:** `upgrade_plan` uses URL-mode elicitation to open Stripe Checkout outside the chat; zero payment forms inside chat or widgets.
- [x] **Standard MCP Apps Widgets:** All 6 widgets (`kpi-dashboard`, `sales-chart`, `orders-table`, `order-form`, `task-status`, `plan-usage`) use `@modelcontextprotocol/ext-apps/react`, respect host theme & `safeAreaInsets`, and never use `dangerouslySetInnerHTML`.
- [x] **Screenshots:** 3–5+ PNG screenshots showing OAuth sign-in, interactive widgets, usage limits, and `get_my_plan` (`claude*.png`, `chatgpt*.png`).
- [x] **Security & Tenant Isolation:** Threat model in `SECURITY.md`, Forced RLS in Neon, per-company `CompanyUsage` Durable Object (`org:<orgId>`), and passing automated attack tests (`test/security.test.ts`, `test/billing.test.ts`).

---

## 3. ChatGPT Plugin Directory & OpenAI §5.1 Compliance

Per **OpenAI Plugin Guidelines §5.1 (Commerce & Monetization)**, a publicly listed ChatGPT plugin may **not** display subscription prices, promote upgrades, or link to checkout flows inside the plugin response or UI.

- **Built-in Configuration Toggle:** Set `HIDE_UPGRADE_LINKS="true"` in `wrangler.jsonc` (or as an environment variable on the ChatGPT-listed Worker deployment).
- **What changes when `HIDE_UPGRADE_LINKS="true"`:**
  - All per-company plan limits remain **strictly enforced** on the server in `CompanyUsage`.
  - `get_my_plan` and the `plan-usage` widget show current plan name, usage bars, and reset date, while **omitting** monthly prices and upgrade buttons.
  - Limit-reached error messages state the limit and reset date without linking to Stripe Checkout.
  - `upgrade_plan` returns a clean message directing admins to manage billing on Stockroom's website.

---

## 4. Privacy Policy & Terms of Service (Draft)

### Privacy Policy Summary
- **Data Collected:** User name, email address, company membership/role (stored in Cloudflare D1 for authentication), and company sales data (customers, products, orders, policies, audit logs — stored in Neon Postgres under Forced Row-Level Security).
- **Payment Data:** Stockroom **never** collects, sees, or stores credit card numbers. All payments are processed exclusively by Stripe on Stripe's hosted Checkout pages. We store only Stripe customer/subscription IDs and server-created session IDs.
- **Data Isolation & Retention:** Every tenant's data is isolated by Forced RLS (`app.tenant_id`), tenant-prefixed KV keys (`org:<orgId>:*`), and tenant-scoped Durable Objects (`org:<orgId>` / `org:<orgId>:user:<userId>`). Audit logs store tool names, outcomes, and timestamps without secrets or customer PII.
- **Deletion:** Company admins may request full account and tenant data deletion by emailing `privacy@stockroom.example.com` (processed within 30 days).

### Terms of Service Summary
- **Plans & Metering:** Usage is metered per company per calendar month (`Free Starter`: 50 tool calls / 2 reports; `Pro`: 2,000 tool calls / 50 reports; `Team`: 15,000 tool calls / 500 reports).
- **Cancellations:** Subscriptions may be cancelled anytime via Stripe; upon cancellation webhook receipt, the company reverts to `Free Starter` and queued background jobs are halted.
- **Acceptable Use:** Automated abuse, cross-tenant probing, or SSRF attempts are prohibited and rate-limited.

---

## 5. Reviewer Test Account Plan

For Anthropic and OpenAI directory reviewers:
- **Test Tenant:** `Stockroom Demo Distributors` (pre-seeded with 6 wholesale customers, 7 products, 21 orders, and `discounts.md` policy).
- **Reviewer Admin Account:** `reviewer-admin@stockroom-demo.example.com` (password supplied privately via the submission portal — never committed to Git).
- **Reviewer Member Account:** `reviewer-member@stockroom-demo.example.com` (for verifying 403 admin guards on `upgrade_plan`, `remove_member`, and `list_audit_log`).
- **Stripe Test Card:** Standard Stripe test card `4242 4242 4242 4242` (any future expiry / CVC) in Stripe Test Mode only.

---

## 6. Configuring Stripe Test-Mode Secrets (Run in Your Own Terminal)

Never commit Stripe keys to Git. To connect a live Stripe Test-Mode account, run these commands in `step-20-billing-and-distribution/` and paste each test key at its prompt:

```powershell
npx wrangler secret put STRIPE_SECRET_KEY      # sk_test_...
npx wrangler secret put STRIPE_WEBHOOK_SECRET  # whsec_...
npx wrangler secret put STRIPE_PRICE_PRO       # price_... (Pro $29/mo test price)
npx wrangler secret put STRIPE_PRICE_TEAM      # price_... (Team $99/mo test price)
```

---

## 7. What Is Still Missing Before a Real Public Directory Submission

1. **Custom production domain** (e.g. `https://mcp.stockroom.app`) attached via Cloudflare Custom Domains with `BETTER_AUTH_URL` updated.
2. **Published Privacy Policy & Terms URLs** hosted on your custom domain (reviewed by legal counsel).
3. **Production Stripe account** (switching from `sk_test_*` to `sk_live_*` strictly on the production Cloudflare Worker, never on a developer laptop) plus tax/VAT registration.
4. **Dedicated brand assets:** 512×512 PNG connector icon and 1280×800 marketing screenshots in light & dark mode.
