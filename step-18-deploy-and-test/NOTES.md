Live MCP URL: https://learn-mcp-step-18.naqeebkns.workers.dev/mcp

Staging MCP URL: https://learn-mcp-step-18-staging.naqeebkns.workers.dev/mcp

Project Defence Video: https://youtu.be/lA58sdbla8s

# Step 18: Deploying and Testing on claude.ai, Claude Desktop and ChatGPT

## Environments & Deployment Architecture

- **Production (`learn-mcp-step-18`):** `https://learn-mcp-step-18.naqeebkns.workers.dev/mcp` (`RELEASE_VERSION=1.0.0`, dedicated KV `learn-mcp-step-18-settings`, dedicated Queues `learn-mcp-step-18-order-imports`, `-dlq`, `-events`, dedicated Workflow `learn-mcp-step-18-sales-report`, Workers Logs & Traces enabled).
- **Staging (`learn-mcp-step-18-staging`):** `https://learn-mcp-step-18-staging.naqeebkns.workers.dev/mcp` (`RELEASE_VERSION=1.0.0-rc.1`, isolated staging KV `learn-mcp-step-18-staging-settings`, isolated staging Queues & Workflow so staging never overwrites production KV settings or queues).
- **Secrets per Environment:** Both `BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET` are stored exclusively as Cloudflare Worker Secrets on staging and production (never in `wrangler.jsonc` or Git).
- **Readiness & Smoke Checks:** Added `GET /health` and `scripts/smoke-check.ts` (`npm run smoke:staging`, `npm run smoke:production`) verifying `/health` (200), `/.well-known/oauth-authorization-server` (200), and unauthenticated `/mcp` (401 + `WWW-Authenticate`).

## Gated CI/CD Pipeline

Created [.github/workflows/step-18-cd.yml](../.github/workflows/step-18-cd.yml):
1. **Verify job (every push & PR):** Runs `npm run check:arch`, `npx tsc --noEmit`, `npm run evals`, and `npx vitest run test/observability-and-integration.test.ts` (unit, MCP integration, and cross-tenant isolation in the Workers runtime), and builds single-file widgets once as a reusable artifact.
2. **Staging deploy + eval gate (merges to `main`):** Deploys the built artifact to `staging`, runs `npm run smoke:staging`, and runs the automated eval gate against staging.
3. **Production deploy (manual approval):** Gated behind GitHub's `production` environment approval before deploying to production and running `npm run smoke:production`.

## Live Practice Rollback Drill

Executed a real rollback drill on production (`learn-mcp-step-18`) following [RELEASE_CHECKLIST.md](./RELEASE_CHECKLIST.md):
1. Deployed drill release `v1.0.1-rollback-drill` (Version `aef6e547-aafe-4190-9a7f-1d2a402f31e6`) → `GET /health` confirmed `"releaseVersion":"1.0.1-rollback-drill"`.
2. Ran `npx wrangler rollback --env="" --yes --message "Step 18 practice rollback drill back to v1.0.0"` → restored `v1.0.0` (Version `458a4597-5298-496c-b40a-2e5d96682c33`) to 100% of traffic in ~8 seconds.
3. Immediately ran `npm run smoke:production` → confirmed `/health` restored `"releaseVersion":"1.0.0"`, OAuth metadata `200`, and unauthenticated `/mcp` `401`.

## Cross-Client Verification & Screenshots

Completed the 11-point cross-client verification checklist in [CROSS_CLIENT_TEST_PLAN.md](./CROSS_CLIENT_TEST_PLAN.md) against `https://learn-mcp-step-18.naqeebkns.workers.dev/mcp`:
- **Claude:** `claude1.png`–`claude6.png`
- **ChatGPT:** `chatgpt1.png`–`chatgpt8.png`
- **Health, Smoke Checks & Rollback History:** `mcp1.png`–`mcp3.png`, `test.png`

## Practice Questions

Practice: 1 C, 2 A, 3 B, 4 C, 5 B, 6 A, 7 D, 8 C, 9 D, 10 A, 11 A, 12 B, 13 D, 14 B, 15 D

## Reflection

- **What I learned:** I learned how to ship an MCP server like a real production service with isolated `staging` and `production` environments (separate KV namespaces, Queues, Workflows, and secrets), a `/health` readiness endpoint and automated smoke script, a gated GitHub Actions CI/CD workflow with manual production approval, a cross-client manual test plan across Claude and ChatGPT, and a real one-command Cloudflare Workers rollback drill.
- **What was hard and how I got past it:** Managing separate bindings for Wrangler's `env.staging` without accidentally sharing production KV or Queues—and making sure secrets were uploaded to both staging and production—required declaring every binding explicitly inside `env.staging`; running `npm run smoke:staging`, `npm run smoke:production`, and rolling back `v1.0.1-rollback-drill` to `v1.0.0` in 8 seconds proved both environments and rollback worked cleanly.
- **What I will learn next on my own:** Next I will build the intent-driven generative UI sales dashboard in Step 19 and explore Cloudflare Workers gradual traffic-splitting (`wrangler versions deploy`) for zero-downtime canary rollouts.
