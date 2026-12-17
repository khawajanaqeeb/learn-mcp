import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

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
