Live MCP URL: https://learn-mcp-step-04.naqeebkns.workers.dev/mcp

## Project Defence (Step 04 Milestone)

- Video link: https://youtu.be/VAVcq9k4ypo

## What Was Built

- **OAuth 2.1 + Better Auth + Cloudflare D1 (`AUTH_DB`):** Configured `better-auth` with `jwt()`, `organization()`, `mcp()` (`@better-auth/mcp`), and `cimd()` (`@better-auth/cimd`, `metadataProfile: "mcp-2026-07-28"`), keeping Dynamic Client Registration enabled as a fallback.
- **Client Registration:** ChatGPT identifies itself via Client ID Metadata Documents (`https://chatgpt.com/oauth/client.json`); Claude supports CIMD and falls back to DCR when needed.
- **Discovery & Protection:** Serves RFC 9728 protected-resource metadata (`/.well-known/oauth-protected-resource/mcp`) and RFC 8414 authorization-server metadata (`/.well-known/oauth-authorization-server`). Unauthenticated calls to `/mcp` receive `401 Unauthorized` with a `WWW-Authenticate` discovery challenge.
- **Tenant & User Isolation:** Every new user automatically receives a personal company (`organization`) with role `admin`. `userId` (`sub`) and `orgId` (`org_id`) come strictly from the verified JWT access token (never from tool input), and the user's current role is queried live from D1 `member` on every request. All KV note keys are prefixed with `org:<orgId>:user:<userId>:note:<noteId>`.
- **Role Enforcement:** Added admin-only `list_company_members`, which returns `403 Forbidden` for regular `member` callers.
- **Security Review & Tests:** Verified `.dev.vars` is git-ignored, added CORS headers on discovery and `/mcp`, and tested that the CIMD fetcher refuses HTTP redirects (`301`/`302`/`303`/`307`/`308`) and non-public/SSRF hosts while allowing `304 Not Modified` for `If-None-Match` cache revalidation. All 5 Vitest tests pass.

## Practice Questions

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A

## Reflection

- **What I learned:** I learned how to secure a remote MCP server with OAuth 2.1 using Better Auth (`@better-auth/mcp`, `@better-auth/cimd`, `jwt()`, and `organization()`) backed by Cloudflare D1, how returning `401` with `WWW-Authenticate` starts the sign-in flow in Claude and ChatGPT, and how scoping KV keys to `org:<orgId>:user:<userId>:note:<noteId>` from the verified token (while checking the user's live role in D1 on every request) isolates each user's notes and blocks regular members from admin-only tools.
- **What was hard and how I got past it:** Getting the full OAuth sign-up, company selection, consent, and token verification flow lined up was tricky — `/oauth2/consent` expected `oauth_query` in the JSON body and returned `url` instead of `uri`, new sign-ups initially had an empty `activeOrganizationId` on their session, and `requireMcpAuth` needed Better Auth's `/api/auth` issuer to match the signed JWT — and writing a real end-to-end Vitest OAuth test caught each issue and let me fix it cleanly before deploying.
- **What I will learn next on my own:** I want to read more about Better Auth's `@better-auth/sso` plugin (OIDC/SAML) and MCP's Enterprise-Managed Authorization (ID-JAG) so I understand how larger client companies connect their staff through their own identity provider without per-user consent screens.
