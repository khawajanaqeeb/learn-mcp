Live MCP URL: https://learn-mcp-step-16.naqeebkns.workers.dev/mcp

Project Defence Video: https://youtu.be/DGcHjSujgVs

# Step 16: Security Hardening for MCP Servers

## Threat Model & Hardening Summary

The complete threat model, secret rotation runbook, and risk-to-proof mapping (`R1`–`R10`) are documented in [SECURITY.md](./SECURITY.md).

Key hardening controls added in this step:
1. **Token Validation & Zero Passthrough (`src/security.ts`, `src/index.ts`):**
   - Explicit `validateTokenClaims` check verifying exact `iss` (`baseURL` / `${baseURL}/api/auth`), exact `aud` (`${baseURL}/mcp`), and `exp` on every `/mcp` request (`401 invalid_token` + `WWW-Authenticate` on mismatch).
   - `TenantContext` never stores raw bearer tokens, making accidental token passthrough to Neon, Workers AI, or webhooks structurally impossible.
2. **Per-Tool Scopes + Live D1 Role Checks (`src/security.ts`, `src/auth.ts`, `src/tenant.ts`):**
   - Used MCP SDK v2's `requireScopes` (`sales:read`, `sales:write`, `sales:admin`) so a read-only token cannot invoke write or admin tools (`403 insufficient_scope`), paired with live D1 `member` role verification (`isAdminRole`) so demoted or removed users lose access immediately even before their JWT expires.
3. **Elicitation & HMAC-Sealed Confirmations (`src/confirmations.ts`, `src/index.ts`):**
   - Used MCP SDK v2's `createRequestStateCodec` keyed by Worker secret `REQUEST_STATE_SECRET` (`ttlSeconds: 300`) with a `bind` function binding `(orgId, userId, toolName, canonicalArgs)`.
   - Wrapped all 5 destructive/irreversible tools (`cancel_order`, `remove_member`, `clear_draft`, `cancel_sales_report`, `unsubscribe_events`) with form-mode elicitation + two-call sealed confirmation fallback. Missing, tampered, wrong-argument, expired, or cross-company/cross-user confirmations are refused in constant time.
4. **Prompt Injection Defense, Input Bounds, Secret Redaction & Append-Only Audit Log (`db/migrations/013_audit_log.sql`, `src/audit.ts`, `src/user-state.ts`):**
   - Tight Zod 4 schemas reject oversized inputs early (`limit <= 50`).
   - Outsider-controlled text (such as customer names) is delimited via `wrapUntrustedData` and cannot trigger unapproved writes.
   - `redactSecrets` strips Bearer tokens, Postgres URLs, `whsec_*`, and configured Worker secrets from error outputs.
   - Added per-user read rate limit (`120 reads/min` alongside `20 writes/min`) in `UserState` and append-only `public.audit_log` under Forced RLS (`SELECT`/`INSERT` only for `stockroom_connector`; `UPDATE`/`DELETE`/`TRUNCATE` revoked), exposed to admins via `list_audit_log`.

## Automated Verification

Ran `npx vitest run test/security.test.ts` inside the Cloudflare Workers runtime — **4/4 tests passed** (covering all 10 risks `R1`–`R10` in `SECURITY.md`):
- `R1`: wrong-audience, wrong-issuer, expired, and unauthenticated requests refused with `401`.
- `R4 & R6`: read-only `sales:read` token refused on `create_order`, demoted member refused on `remove_member`, and removed member's event subscription dropped at delivery time.
- `R3`: `cancel_order` returns `input_required` + sealed `confirmationToken`; tampered, wrong-argument, expired, and cross-company (Company B replaying Company A's token) retries refused; exact confirmed retry succeeds.
- `R2, R5, R8, R9, R10`: cross-tenant reads blocked, injected customer name framed as `[untrusted customer: ...]` with zero unapproved writes, oversized `limit: 10_000_000` rejected early, secrets redacted, and append-only `audit_log` verified PII-free and tenant-isolated.

## Live Testing & Screenshots

Tested live against `https://learn-mcp-step-16.naqeebkns.workers.dev/mcp` in **Claude** (`claude1.png`–`claude5.png`), **ChatGPT** (`chatgpt1.png`–`chatgpt4.png`), and Vitest terminal (`security-test.png`):
- Confirmed OAuth sign-in, sealed `cancel_order` confirmation prompt, tampered token refusal, valid confirmed cancellation, PII-free `list_audit_log` entries (`confirmation_required`, `denied`, `ok`), and oversized `limit=999999` validation rejection.

## Practice Questions

Practice: 1 B, 2 C, 3 B, 4 C, 5 A, 6 D, 7 B, 8 A, 9 C, 10 D, 11 D, 12 C, 13 A, 14 D, 15 B

## Reflection

- **What I learned:** I learned how to write a concrete MCP threat model (`SECURITY.md`) and harden every layer of my server: strict JWT issuer/audience/expiry validation with zero token passthrough, per-tool scopes via MCP SDK v2's `requireScopes` paired with live D1 role checks, HMAC-sealed `requestState` confirmations (`createRequestStateCodec`) bound to company/user/tool/arguments/expiry for destructive tools, untrusted-data framing for outsider text, secret redaction, and an append-only PII-free `audit_log` under Forced RLS.
- **What was hard and how I got past it:** My first security test run failed with 401 because Better Auth issues `iss` at `${baseURL}/api/auth` rather than the bare origin, and my audit isolation assertion initially expected 0 rows for Company B until I noticed Company B's own denied cross-company replay attempt had been logged — updating `validateTokenClaims` for the exact Better Auth issuer path and asserting Company B only sees its own denied entry got all 4/4 tests in `test/security.test.ts` passing cleanly.
- **What I will learn next on my own:** Next I will practice running automated end-to-end evals through the Claude API and adding structured observability traces in Step 17 so I can catch regressions and security drifts before every deploy.
