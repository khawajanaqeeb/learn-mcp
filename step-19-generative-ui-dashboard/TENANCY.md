# Stockroom Multi-Tenancy Decision Record (`TENANCY.md`)

## 1. Isolation Models Compared

| Dimension | Shared Schema + Forced RLS (Pool) | Schema per Tenant (Bridge) | Database / Neon Branch per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical isolation enforced by Postgres `ENABLE` + `FORCE ROW LEVEL SECURITY` (`USING` and `WITH CHECK` on `app.tenant_id`), backed by composite `(org_id, ...)` keys and explicit `WHERE org_id = $1`. | Stronger namespace separation, but all tenants still share one Postgres catalog, buffer cache, and connection pool. | Strongest physical/logical boundary: separate database, separate Hyperdrive config, separate credentials, and Forced RLS still active inside. |
| **Cost** | Lowest — hundreds of small distributors share one Neon database and one Hyperdrive config. | Medium — Postgres catalog and connection overhead grows with every new schema. | Highest — dedicated Neon compute/branch and dedicated Hyperdrive config per enterprise tenant. |
| **Migrations** | Easiest — each numbered SQL migration runs once on the shared database. | Harder — every migration must loop over hundreds of schemas; risk of partial drift. | Controlled — `npm run db:migrate:all` applies the exact same numbered migrations to the shared DB and every dedicated enterprise DB in one run. |
| **Noisy neighbours** | Shared compute/IO; contained with pagination, query limits, and per-company rate limits (Durable Objects in Step 11). | Still shares compute/IO on the same Postgres instance. | Fully isolated compute and storage — heavy enterprise workloads never slow down shared-tier distributors. |
| **Backups & Restore** | Point-in-time recovery restores the whole shared database; per-tenant restore requires extracting rows by `org_id`. | Per-schema dump/restore is possible, though still coupled to the shared instance. | Clean per-tenant point-in-time recovery and Neon branching without affecting any other customer. |
| **Compliance & Offboarding** | Good for standard SaaS; closing a company deletes all rows by `org_id` across every table and clears KV keys under `org:<orgId>:*`. | Moderate; dropping a schema cleans SQL rows quickly. | Best for strict enterprise contracts ("our data must live in its own database") and instant database-level offboarding. |

## 2. Stockroom's Decision

**Hybrid model behind one Tenant Router:**
- **Default (`shared` tier):** All small and mid-size distributors share one Neon Postgres database (`HYPERDRIVE`) with Forced RLS, `NOBYPASSRLS` (`stockroom_connector`), query caching disabled, and `set_config('app.tenant_id', $1, true)` inside every transaction.
- **Enterprise (`dedicated` tier):** Large retailers who require physical database isolation or contract-mandated separate backups/compute get their own Neon database (`HYPERDRIVE_ENTERPRISE`), registered in the `tenants` table (`org_id`, `tier`, `db_binding`).
- **One codebase, zero tier branching in tools:** Every MCP tool calls `forTenant(env, ctx, fn)`. The tenant router inside `src/db.ts` looks at `ctx.tier` / `ctx.dbBinding` and opens the right Hyperdrive connection transparently. Tools never know or care which tier a company is on.

## 3. Tenant Touchpoint Map (Every Place Company Data Flows)

| Layer / Surface | How It Receives Tenant Context | Guardrail |
| --- | --- | --- |
| **OAuth Token (`/mcp`)** | Resolved once per request in `src/tenant.ts` from the verified JWT's `sub` (`userId`) and `org_id` (`orgId`). | Never read `org_id` or `user_id` from tool input or request headers. No tool accepts `org_id` or `user_id`. |
| **Live Membership & Role Check** | Queries D1 `member` table on **every** `/mcp` request (`SELECT role FROM member WHERE organizationId = ? AND userId = ?`). | A removed member loses access on their very next call; a demoted admin is blocked from admin tools immediately (even before JWT expiry). |
| **Tenant Tier Lookup** | Reads `tenants` table (or D1 `organization` metadata / `tenants` registry) to resolve `tier` (`shared` \| `dedicated`) and `dbBinding`. | Defaults safely to `shared` (`HYPERDRIVE`) if no dedicated record exists. |
| **SQL Sales & Settings Tools** | Runs inside `forTenant(env, tenantCtx, fn)` in `src/db.ts`. | Transaction-local `set_config('app.tenant_id', $1, true)` + Forced RLS + explicit `WHERE org_id = $1`. |
| **Workers KV (`TENANT_CACHE`)** | Every key is built via `tenantKey(ctx, ...parts)` → `org:<orgId>:<parts...>`. | Impossible for two companies to collide on `"settings"` or any cached entry. Cleared on `update_company_settings`. |
| **Durable Objects (Step 11+)** | Every object name is built via `tenantObjectName(ctx, scope)` → `org:<orgId>:user:<userId>` or `org:<orgId>`. | Per-user and per-company strongly consistent state stays strictly partitioned. |
| **Queues / Workflows / Tasks / Events (Steps 12–15)** | Every payload carries `TenantEnvelope` (`{ orgId, userId, requestId }`). | Background consumers must re-check current membership and role in D1 before performing any write. |
| **Logs & Errors** | Log only `orgId`, `requestId`, and error codes — never business row contents. | Identical `"not found"` errors whether a record is missing or belongs to another company. |
| **Invitations (`invite_member` / `/accept-invite`)** | Admin creates invitation in D1 scoped to `ctx.orgId`; invitee accepts on signed-in `/accept-invite` page. | **Email limitation:** This server sends no outbound email, so `/accept-invite` accepts an invitation **only** for a currently signed-in user whose account email matches the invitation's `email` (and is not expired). |
| **Company Switching** | `list_my_companies` lists memberships and instructs the user to reconnect via OAuth to choose another company. | A token speaks for **one** company for its entire life; there is no `switch_company` tool. |

## 4. Cross-Tenant Isolation Test Results (`test/tenancy/`)

Run via `npm test` (Vitest in Cloudflare Workers runtime against both the real shared `step-07` Neon branch and the dedicated `step-07-enterprise` Neon branch): **2 test files, 7/7 tests passed**.

| Suite & Check | Result |
| --- | --- |
| `test/tenancy/helpers.test.ts` — `tenantKey()` prefixes `org:<orgId>:`, prevents collisions, and rejects empty/unsafe segments | Pass |
| `test/tenancy/helpers.test.ts` — `tenantObjectName()` scopes Durable Objects per user (`org:<orgId>:user:<userId>`) or per company (`org:<orgId>`) | Pass |
| `test/tenancy/helpers.test.ts` — `createTenantEnvelope()` carries `{ orgId, userId, requestId }` | Pass |
| `test/tenancy/isolation.test.ts` — Static tool schema check confirms **no tool** accepts `org_id`, `orgId`, `user_id`, or `userId` | Pass |
| `test/tenancy/isolation.test.ts` — Shared-tier Company A (`HYPERDRIVE`) vs Dedicated-tier Company B (`HYPERDRIVE_ENTERPRISE`): orders, settings, KV cache (`org:<orgA>:settings`), cross-company customer lookup (`Customer not found`), and removed-`WHERE` SQL query all stay strictly isolated | Pass |
| `test/tenancy/isolation.test.ts` — Full lifecycle: `invite_member` → wrong-email accept blocked (`403`) → invited colleague accepts & selects Company A via `/select-org` → member blocked from `update_company_settings` (`403`) → `remove_member` revokes unexpired JWT immediately on next call (`403`) → demoted admin blocked immediately (`403`) | Pass |
