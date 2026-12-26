Live MCP URL: https://learn-mcp-step-17.naqeebkns.workers.dev/mcp

Project Defence Video: https://youtu.be/Nwz9WsLiYy8

# Step 17: Testing, Evals and Observability

## Observability, Logs & Spans

- Enabled Cloudflare **Workers Logs & Traces** (`observability.logs.enabled = true`, `observability.traces.enabled = true`, `head_sampling_rate = 1`) in `wrangler.jsonc`.
- Built `src/observability.ts` emitting structured JSON tool logs (`kind: "mcp.tool.call"`) and custom spans (`kind: "mcp.span"`) around `db.forTenant`, `queue.publish.events`, and `queue.consume.events`, propagating linked `traceId` values while stripping all secrets and PII (`sanitizeSpanAttributes`).
- Documented troubleshooting steps and CLI commands (`wrangler tail`, `cf observability tail`, `cf o11y telemetry query`) in [OBSERVABILITY.md](./OBSERVABILITY.md).

## Architecture Boundaries & Deliberate Failure Proof

Defined 5 enforceable boundaries (`ARCH-001` through `ARCH-005`) in [ARCHITECTURE.md](./ARCHITECTURE.md) and automated them in [scripts/check-architecture.sh](./scripts/check-architecture.sh) (`npm run check:arch`).

To verify the check genuinely blocks boundary crossings, I deliberately added `import { Client } from "@neondatabase/serverless";` to line 1 of `src/sales-queries.ts` (without committing) and ran `bash scripts/check-architecture.sh`. Exact failure printed:

```text
[ARCH VIOLATION] ARCH-001 (Direct DB driver import outside src/db.ts): /mnt/f/MCP-Hackathon/learn-mcp/step-17-testing-and-observability/src/sales-queries.ts:1:import { Client } from "@neondatabase/serverless";
[ARCH CHECK FAILED] Found 1 architecture boundary violation(s).
Exit code: 1
```

After undoing the deliberate edit, `bash scripts/check-architecture.sh` passed cleanly:

```text
[ARCH CHECK PASSED] All 5 architecture boundaries verified cleanly (0 violations).
Exit code: 0
```

## Automated Tests & CI

- **Workers Runtime Unit, MCP Integration & Cross-Tenant Isolation Suite (`test/observability-and-integration.test.ts`):** Ran `npx vitest run test/observability-and-integration.test.ts` — **4/4 tests passed**, proving PII-free structured logs/spans, 30-prompt eval dataset integrity against live `tools/list`, OAuth audience validation, and cross-tenant isolation across Durable Objects, D1 rosters, and event deliveries.
- **GitHub Actions CI ([.github/workflows/step-17-ci.yml](../.github/workflows/step-17-ci.yml)):** Runs `npm run check:arch`, `npx tsc --noEmit`, `npm run evals`, and `npx vitest run test/observability-and-integration.test.ts` on every push.

## Evals (30 Prompts — Quratulain Zero-Cost Workflow)

- Created [evals/prompts.json](./evals/prompts.json) (30 realistic sales manager, rep, and admin prompts with expected tools, arguments, and widgets) and the two-part automated runner [evals/run-evals.ts](./evals/run-evals.ts) (`npm run evals`: Part A choice-only via Claude Messages API + Part B read-only MCP connector run).
- Because I have no paid Anthropic API credits configured in `.dev.vars` (following the Quratulain Zero-Cost AI Workflow), `npm run evals` validates all 30 prompts cleanly and I completed the manual pass across **Claude** and **ChatGPT**, recorded alongside the whole-tool-set overlap review in [evals/results.md](./evals/results.md).

## Live Testing & Screenshots

Verified live against `https://learn-mcp-step-17.naqeebkns.workers.dev/mcp`:
- **Claude:** `claude1.png`–`claude5.png` (interactive orders table, monthly sales chart, `create_order`, cite-or-abstain `search_sales_policy`)
- **ChatGPT:** `chatgpt.png`–`chatgpt6.png`
- **Cloudflare Observability Logs & Custom Spans:** `cloudflare1.png`–`cloudflare5.png`, `span1.png`–`span3.png`

## Practice Questions

Practice: 1 B, 2 C, 3 B, 4 D, 5 A, 6 D, 7 C, 8 A, 9 B, 10 D, 11 C, 12 A, 13 D, 14 B, 15 C

## Reflection

- **What I learned:** I learned how to pair Cloudflare Workers Vitest unit/integration/isolation tests with a 30-prompt eval dataset (`evals/prompts.json` + `npm run evals`), structured JSON tool logs and custom spans (`db.forTenant`, `queue.publish.events`, `queue.consume.events`), Workers Logs & Traces, an enforceable `ARCHITECTURE.md` boundary script (`scripts/check-architecture.sh`), and a GitHub Actions CI workflow that runs automatically on every push.
- **What was hard and how I got past it:** My first run of `scripts/check-architecture.sh` had a false positive on `ARCH-003` because a single-line empty `z.object({})` schema didn't reset the `awk` block before the next output schema; fixing the `awk` termination condition cleared the false positive while still catching my deliberate `@neondatabase/serverless` import in `src/sales-queries.ts` with exit code 1.
- **What I will learn next on my own:** Next I will practice full production deployment and cross-client testing across `claude.ai`, Claude Desktop, and ChatGPT in Step 18, and explore using Cloudflare's `cf o11y telemetry query` CLI to inspect p95 latency trends after each release.
