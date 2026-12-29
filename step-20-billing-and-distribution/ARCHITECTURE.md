# Stockroom MCP Server — Architecture & Enforced Boundaries

> **Governance rule:** Never relax a rule in `ARCHITECTURE.md` or `scripts/check-architecture.sh` in the same commit as code that crosses that boundary. Rule changes require their own dedicated review and commit.

---

## Module Ownership Map

| Layer | Allowed Files | Responsibility |
| --- | --- | --- |
| **Database & Tenant Transaction Gate** | `src/db.ts` | Opens Postgres/Hyperdrive connections, begins/commits transactions, sets `set_config('app.tenant_id', $1, true)` inside `forTenant()`. |
| **Tenant Identity & Keying Helpers** | `src/tenant.ts` | Resolves `TenantContext` from verified OAuth JWT + live D1 `member` table; builds all KV keys (`tenantKey`) and Durable Object names (`tenantObjectName`). |
| **Auth & Secret Reading** | `src/auth.ts`, `src/index.ts` | Configures Better Auth (`BETTER_AUTH_SECRET`), seals confirmations (`REQUEST_STATE_SECRET`), validates token issuer/audience/expiry. |
| **Per-User State (Durable Objects)** | `src/user-state.ts` | Owns `UserState` DO (`draft`, rate limits, event subscriptions, dedup) and `getUserStateStub`. |
| **Tools, Queries, Events, Tasks, Skills** | `src/index.ts`, `src/sales-queries.ts`, `src/retrieval.ts`, `src/playbooks.ts`, `src/imports.ts`, `src/workflows.ts`, `src/tasks.ts`, `src/events.ts`, `src/event-handlers.ts`, `src/audit.ts`, `src/confirmations.ts`, `src/security.ts`, `src/observability.ts` | Pure business logic receiving `SqlClient` via `forTenant` and `TenantContext` via `getTenantContext()`. |
| **MCP Apps Widgets (UI)** | `widgets/` | Self-contained React bundles rendered inside host iframes; zero server imports, zero `dangerouslySetInnerHTML`. |

---

## Enforced Boundary Rules (Checked by `scripts/check-architecture.sh`)

1. **Rule 1 — Single DB Driver & Transaction Gate (`ARCH-001`):**
   Only `src/db.ts` may import `@neondatabase/serverless` or `pg`, or call `set_config('app.tenant_id', ...)`. No tool, query module, resource, or widget may open a direct database connection.
2. **Rule 2 — Tenant-Scoped Durable Object Names (`ARCH-002`):**
   Only `src/user-state.ts` (using `tenantObjectName` from `src/tenant.ts`) may call `USER_STATE.idFromName(...)`. No other file may construct Durable Object IDs directly.
3. **Rule 3 — No Client-Supplied Tenant Identity in Tool Schemas (`ARCH-003`):**
   No MCP tool input schema in `src/index.ts` may declare an `orgId` or `userId` input field. Tenant and user identity come strictly from the verified OAuth JWT + D1 `TenantContext`.
4. **Rule 4 — Widgets Stay Pure UI (`ARCH-004`):**
   Files under `widgets/` must never import from `../src/`, `cloudflare:workers`, `@neondatabase/serverless`, or `pg`, and must never use `dangerouslySetInnerHTML`.
5. **Rule 5 — Restricted Secret Access (`ARCH-005`):**
   `BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET` may only be referenced inside `src/auth.ts` and `src/index.ts` (never in query modules, widgets, skills, or logs).
