import path from "node:path";
import { defineConfig } from "vitest/config";
import DurationSequencer from "./vitest.sequencer";

export default defineConfig({
  resolve: {
    alias: {
      "@server": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    // Fake-timer suites freeze p-throttle's clock, so a real per-second cap deadlocks them.
    env: {
      PASEO_GIT_MAX_PROCESSES_PER_SECOND: "10000",
    },
    testTimeout: 30000,
    hookTimeout: 60000,
    // A hang guard, not a deadline: the 1 s default fails when a busy runner is slow to start a
    // process or save a file. Shorter than testTimeout, so a failure still names the poll.
    expect: { poll: { timeout: 20_000 } },
    globals: true,
    environment: "node",
    setupFiles: [path.resolve(__dirname, "./src/test-utils/vitest-setup.ts")],
    sequence: { sequencer: DurationSequencer },
    pool: "forks",
    fileParallelism: false,
    // On 4-CPU CI runners, Vitest's default (availableParallelism - 1 = 3) leaves
    // 25% of the runner idle during parallel unit suites. CLI --maxWorkers still overrides this.
    maxWorkers: process.env.CI ? "100%" : undefined,
    exclude: ["**/node_modules/**", "**/dist/**", "**/.claude/**", "**/.dev/**"],
  },
});
