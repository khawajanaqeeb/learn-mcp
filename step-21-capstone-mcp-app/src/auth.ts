import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { fetchClientMetadataResource } from "./cimd-fetch";

export interface AuthEnv {
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL?: string;
}

export function resolveBaseUrl(env: AuthEnv, fallbackOrigin?: string): string {
  const raw = env.BETTER_AUTH_URL ?? fallbackOrigin ?? "http://127.0.0.1:8787";
  return raw.replace(/\/+$/, "");
}

/**
 * Builds the Better Auth instance for this Worker request.
 *
 * Better Auth natively supports Cloudflare D1 as its `database` binding.
 * We pass:
 * - `jwt()`: signs OAuth access tokens (JWT) and publishes JWKS keys.
 * - `organization()`: adds companies (tenants), memberships, and roles (`admin` / `member`).
 * - `mcp()`: acts as the OAuth 2.1 authorization server, binds tokens to `${baseURL}/mcp`,
 *   and serves RFC 9728 protected-resource metadata + RFC 8414 auth-server metadata.
 * - `cimd()`: supports Client ID Metadata Documents (preferred by MCP 2026-07-28).
 */
export function createAuth(env: AuthEnv, fallbackOrigin?: string) {
  const baseURL = resolveBaseUrl(env, fallbackOrigin);
  const resource = `${baseURL}/mcp`;

  return betterAuth({
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    database: env.AUTH_DB,
    emailAndPassword: {
      enabled: true,
    },
    trustedOrigins: [
      baseURL,
      "https://claude.ai",
      "https://chatgpt.com",
      "http://127.0.0.1:8787",
      "http://localhost:8787",
    ],
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            // Every user belongs to a company (tenant). On first sign-up,
            // automatically create a personal company and make the user its admin.
            const existing = await env.AUTH_DB.prepare(
              "SELECT organizationId FROM member WHERE userId = ? LIMIT 1"
            )
              .bind(user.id)
              .first<{ organizationId: string }>();

            if (existing) return;

            const orgId = crypto.randomUUID();
            const memberId = crypto.randomUUID();
            const now = new Date().toISOString();
            const safeName = (user.name || user.email.split("@")[0] || "User")
              .trim()
              .slice(0, 60);
            const slugBase = safeName
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-+|-+$/g, "")
              .slice(0, 30);
            const slug = `${slugBase || "company"}-${orgId.slice(0, 8)}`;

            await env.AUTH_DB.batch([
              env.AUTH_DB.prepare(
                "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
              ).bind(orgId, `${safeName}'s Company`, slug, now),
              env.AUTH_DB.prepare(
                "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
              ).bind(memberId, orgId, user.id, "admin", now),
              env.AUTH_DB.prepare(
                "UPDATE session SET activeOrganizationId = ? WHERE userId = ? AND activeOrganizationId IS NULL"
              ).bind(orgId, user.id),
            ]);
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            if (session.activeOrganizationId) {
              return { data: session };
            }

            const membership = await env.AUTH_DB.prepare(
              "SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1"
            )
              .bind(session.userId)
              .first<{ organizationId: string }>();

            if (!membership) {
              return { data: session };
            }

            return {
              data: {
                ...session,
                activeOrganizationId: membership.organizationId,
              },
            };
          },
        },
      },
    },
    plugins: [
      jwt(),
      organization(),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource,
        // Keep Dynamic Client Registration enabled as the fallback allowed by
        // MCP 2026-07-28 for clients that haven't moved to CIMD yet.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        scopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "inventory:read",
          "inventory:write",
          "inventory:admin",
        ],
        postLogin: {
          page: "/select-org",
          consentReferenceId: ({ session }) => {
            const orgId = (session as Record<string, unknown>)
              .activeOrganizationId;
            return typeof orgId === "string" && orgId.length > 0
              ? orgId
              : undefined;
          },
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const orgId = (session as Record<string, unknown>)
              .activeOrganizationId;
            const hasOrg = typeof orgId === "string" && orgId.length > 0;

            // When returning from /select-org via /oauth2/continue, stop redirecting
            // once activeOrganizationId is set so the picker never loops.
            if (isContinuation) {
              return !hasOrg;
            }

            if (!hasOrg) return true;

            // If the user belongs to 2+ companies, show /select-org so they can
            // choose which company this OAuth token should speak for.
            const countRow = await env.AUTH_DB.prepare(
              "SELECT COUNT(*) AS n FROM member WHERE userId = ?"
            )
              .bind(user.id)
              .first<{ n: number }>();

            return (countRow?.n ?? 0) > 1;
          },
        },
        // Embed the selected company (tenant) into the signed JWT access token
        // so tool handlers read org_id from the verified token, never from tool args.
        customAccessTokenClaims: ({ referenceId }) => {
          return referenceId ? { org_id: referenceId } : {};
        },
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}

export type AppAuth = ReturnType<typeof createAuth>;
