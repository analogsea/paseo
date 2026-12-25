import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 15_000,
    // Local provider processes may take longer than the Vitest default on a busy runner.
    expect: { poll: { timeout: 5_000 } },
  },
  resolve: {
    // Cross-workspace usage contracts exercise the app's pinning helpers.
    alias: { "@": fileURLToPath(new URL("../packages/app/src", import.meta.url)) },
  },
});
