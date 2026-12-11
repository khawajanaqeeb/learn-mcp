import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { fetchClientMetadataResource } from "./src/cimd-fetch";

// Used ONLY by `npx auth generate --config auth.cli.ts` to emit the D1 (SQLite)
// schema migration matching our Worker's Better Auth plugins.
export const auth = betterAuth({
  baseURL: "http://127.0.0.1:8787",
  secret: "cli-schema-generation-placeholder-secret",
  database: new DatabaseSync(":memory:"),
  emailAndPassword: {
    enabled: true,
  },
  plugins: [
    jwt(),
    organization(),
    mcp({
      loginPage: "/sign-in",
      consentPage: "/consent",
      resource: "http://127.0.0.1:8787/mcp",
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      scopes: [
        "openid",
        "profile",
        "email",
        "offline_access",
        "notes:read",
        "notes:write",
      ],
    }),
    cimd({
      fetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
    }),
  ],
});
