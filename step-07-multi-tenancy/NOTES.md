Live MCP URL: https://learn-mcp-step-07.naqeebkns.workers.dev/mcp

## Video Walkthrough

- Video link: https://youtu.be/t3jgwv7k34g

## Multi-Tenant Architecture Summary

- **Decision Record (`TENANCY.md`):** Compared shared schema + Forced RLS, schema per tenant, and database per tenant; implemented Stockroom's hybrid model (shared tier by default, dedicated enterprise Neon database on demand) behind one Tenant Router.
- **One Tenant Module (`src/tenant.ts`):** Resolves `{ orgId, userId, role, tier, dbBinding, requestId }` once per request from the verified JWT token + live D1 `member` & `tenant_routing` lookups (immediately blocking removed members and demoted admins on their next call). Provides `tenantKey()`, `tenantObjectName()`, and `createTenantEnvelope()` for Steps 7–21.
- **Tenant Router (`src/db.ts`) & Multi-DB Migrations (`npm run db:migrate:all`):** Routes shared-tier companies through `HYPERDRIVE` (`914b2c37cdf944a3a7e0c0fec5622c37`, `step-07` Neon branch) and enterprise-tier companies through `HYPERDRIVE_ENTERPRISE` (`c8f2b4112b9f487dbae56aa17b332fd5`, `step-07-enterprise` Neon branch) — both with caching disabled, `stockroom_connector` (`NOBYPASSRLS`), and Forced RLS.
- **Company Tools:** Added `list_my_companies`, `get_company_settings`, admin-only `update_company_settings` (cached in `TENANT_CACHE` under `org:<orgId>:settings`, cleared on update), admin-only `invite_member` (with signed-in `/accept-invite` page), and admin-only `remove_member`. Zero tools accept `org_id` or `user_id` as input.
- **Cross-Tenant Test Suite (`test/tenancy/`):** All 7/7 tests passed across shared and dedicated enterprise databases (full results recorded in `TENANCY.md`).

## Practice Questions

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C, 11 A, 12 B, 13 D, 14 A, 15 D

## Reflection

- **What I learned:** I learned how to design a real multi-tenant MCP server that serves both shared-tier and dedicated enterprise-tier companies from one deployment — resolving `{ orgId, userId, role, tier, dbBinding }` once per request in `src/tenant.ts`, routing shared and dedicated Hyperdrive databases behind one `forTenant` router so tools never know their tier, scoping Workers KV keys and future Durable Objects/envelopes with tenant helpers, and checking live membership in D1 on every call so removed members and demoted admins lose access immediately.
- **What was hard and how I got past it:** Managing two separate Neon databases (`step-07` shared and `step-07-enterprise` dedicated) with their own `stockroom_connector` roles, Hyperdrive configs, and migrations — plus making sure `/select-org` works cleanly for multi-company users without looping — took careful planning, and writing `db:migrate:all`, `setup-step07-connectors.ts`, and the full `test/tenancy/` cross-tenant suite verified every single isolation rule before deploying.
- **What I will learn next on my own:** I want to explore how pgvector semantic search works inside Neon under the same Forced RLS policies in Step 8, and how to combine Workers AI `bge-m3` embeddings with tenant-scoped citations that abstain when no matching passage exists.
