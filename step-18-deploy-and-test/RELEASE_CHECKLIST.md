# Stockroom MCP Server — Production Release & Rollback Checklist

> **Staging URL:** `https://learn-mcp-step-18-staging.naqeebkns.workers.dev/mcp`  
> **Production URL:** `https://learn-mcp-step-18.naqeebkns.workers.dev/mcp`  
> **Custom Domain Note:** When attaching a custom domain (for example `mcp.stockroom.example.com`), declare it in `wrangler.jsonc` (`routes` with `custom_domain: true`), update `BETTER_AUTH_URL` to `https://mcp.stockroom.example.com`, and notify connected clients to reconnect because OAuth token `aud` changes from `*.workers.dev/mcp` to the custom domain URL.

---

## 1. Pre-Release Checks (Before Staging)

- [ ] **Backward-compatible DB migrations first (Expand → Deploy → Contract):** Never deploy code that depends on a new column before the additive migration has run on Neon; never drop an old column until all running Worker versions stop reading it.
- [ ] **Tool schema compatibility:** Keep deprecated output fields during a transition window and record any change in the Changelog below.
- [ ] **Architecture & automated tests pass:**
  - `npm run check:arch` (0 violations)
  - `npm run typecheck` (0 errors)
  - `npm run evals` (30/30 dataset validated)
  - `npx vitest run test/observability-and-integration.test.ts` (all unit, MCP integration & cross-tenant tests pass)
- [ ] **Secrets verified per environment:** `BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET` are stored as Worker secrets (never in `wrangler.jsonc` or Git).

---

## 2. Staging Deployment & Verification

- [ ] Deploy staging: `npm run deploy:staging`
- [ ] Run staging smoke check: `npm run smoke:staging` (`GET /health` returns `"environment":"staging"`, OAuth metadata returns `200`, unauthenticated `/mcp` returns `401`).
- [ ] Run the eval pass (automated with a workspace-scoped CI `ANTHROPIC_API_KEY`, or full manual pass in `CROSS_CLIENT_TEST_PLAN.md`) against staging.

---

## 3. Production Release & Gradual Rollout

- [ ] Bump `RELEASE_VERSION` in `wrangler.jsonc` and add an entry to the Changelog below.
- [ ] Approve the `production` environment gate in GitHub Actions (or run `npm run deploy:production` for an authorized manual release).
- [ ] *(Optional gradual rollout)* Upload a candidate version (`npx wrangler versions upload`) and split traffic 10% → 50% → 100% (`npx wrangler versions deploy`) while watching error rates and latency.
- [ ] Run production smoke check immediately: `npm run smoke:production`.

---

## 4. Post-Release Watch (First 60 Minutes)

Watch **Cloudflare Dashboard → Workers & Pages → `learn-mcp-step-18` → Observability** (and `npx wrangler tail learn-mcp-step-18 --format pretty`):
1. **Error rate:** Any spike in `outcome: "error"` or HTTP `5xx` → **roll back immediately**.
2. **Auth errors:** Unexpected spike in `401` / `403` (verify `BETTER_AUTH_SECRET` & `BETTER_AUTH_URL` audience match).
3. **Latency:** Watch `db.forTenant` span `durationMs` (p95 > 3s indicates Neon wake/Hyperdrive pooling issue).
4. **Queues & DLQ:** Confirm `learn-mcp-step-18-order-imports-dlq` stays at 0 messages.

---

## 5. Emergency One-Command Rollback

If production misbehaves, **roll back first** (takes seconds), then fix forward through the normal pipeline:

```powershell
# 1. Inspect recent deployed versions
npx wrangler deployments list

# 2. Roll back immediately to the previous known-good version
npx wrangler rollback --yes

# 3. Verify /health and /mcp immediately after rollback
npm run smoke:production
```

---

## 6. Changelog

- **v1.0.0 (2026-12-27):** Initial production release (`learn-mcp-step-18`) with isolated `staging` and `production` environments, `/health` readiness check, gated CI/CD pipeline, cross-client test plan, and verified Cloudflare Workers rollback procedure.
- **v1.0.1-rollback-drill (2026-12-27):** Controlled practice release used to verify live one-command rollback back to `v1.0.0`.
