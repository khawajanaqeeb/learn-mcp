import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

function loadConnectorUrlFromDevVars(): string | undefined {
  const devVarsPath = resolve(import.meta.dirname, ".dev.vars");
  if (!existsSync(devVarsPath)) return undefined;
  const raw = readFileSync(devVarsPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("CONNECTOR_DATABASE_URL=")) {
      return trimmed.slice("CONNECTOR_DATABASE_URL=".length).trim();
    }
  }
  return undefined;
}

if (!process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE) {
  const connectorUrl = loadConnectorUrlFromDevVars();
  if (connectorUrl) {
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
      connectorUrl;
  }
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Keep remote bindings (like Workers AI) disabled in Vitest so unit tests
      // and CI run offline with our deterministic test embedder.
      remoteBindings: false,
    }),
  ],
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
