import { setImmediate as afterProcessEvents } from "node:timers/promises";
import { spawnProcess } from "../../../utils/spawn.js";
import { describe, expect, test, vi } from "vitest";

import { CodexAppServerAgentClient } from "./codex-app-server-agent.js";
import { runProviderRefreshWithDeadline } from "../provider-refresh-deadline.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createCodexAppServerChildProcess } from "./codex/test-utils/fake-app-server.js";

describe("CodexAppServerAgentClient spawn error handling", () => {
  const logger = createTestLogger();

  test("fetchCatalog rejects gracefully when the codex binary does not exist", async () => {
    const client = new CodexAppServerAgentClient(logger, {
      command: {
        mode: "replace",
        argv: ["/nonexistent/codex-binary-that-does-not-exist"],
      },
    });

    const uncaughtErrors: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaughtErrors.push(err);
    };
    process.on("uncaughtException", onUncaught);

    try {
      await expect(
        client.fetchCatalog({ scope: "workspace", cwd: "/tmp/codex-models", force: false }),
      ).rejects.toThrow();
      // Let Node report uncaught errors from the failed child spawn.
      await afterProcessEvents();
      expect(uncaughtErrors).toHaveLength(0);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  test("fetchCatalog settles when the refresh deadline aborts an unanswered initialize", async () => {
    const child = createCodexAppServerChildProcess();
    const kill = vi.spyOn(child, "kill");
    const wire = Promise.withResolvers<string>();
    child.stdin.once("data", (chunk) => wire.resolve(chunk.toString()));
    const client = new CodexAppServerAgentClient(logger, undefined, {
      appServerProcess: {
        resolvePrefix: async () => ({ command: "codex", args: [] }),
        spawn: () => child,
      },
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const expired = expect(
        runProviderRefreshWithDeadline({
          label: "Codex",
          timeoutMs: 50,
          operation: (context) =>
            client.fetchCatalog(
              { scope: "workspace", cwd: "/tmp/codex-models", force: false },
              context,
            ),
        }),
      ).rejects.toThrow("Timed out refreshing Codex after 50ms");
      expect(JSON.parse(await wire.promise)).toMatchObject({ method: "initialize" });
      await vi.advanceTimersByTimeAsync(49);
      expect(kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expired;
      expect(kill).toHaveBeenCalled();
    } finally {
      kill.mockRestore();
      vi.useRealTimers();
    }
  });

  test("listImportableSessions rejects gracefully when the codex binary does not exist", async () => {
    const client = new CodexAppServerAgentClient(logger, {
      command: {
        mode: "replace",
        argv: ["/nonexistent/codex-binary-that-does-not-exist"],
      },
    });

    const uncaughtErrors: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaughtErrors.push(err);
    };
    process.on("uncaughtException", onUncaught);

    try {
      await expect(client.listImportableSessions()).rejects.toThrow();
      await afterProcessEvents();
      expect(uncaughtErrors).toHaveLength(0);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });
  test("a missing launch wrap fails the open and never starts the bare codex command", async () => {
    const spawned: Array<{ command: string; args: string[]; wrap?: readonly string[] }> = [];
    const client = new CodexAppServerAgentClient(logger, undefined, {
      appServerProcess: {
        resolvePrefix: async () => ({ command: process.execPath, args: ["codex.js"] }),
        spawn: ({ command, args, options }) => {
          spawned.push({ command, args, wrap: options.wrap });
          return spawnProcess(command, args, options);
        },
      },
    });
    // Skip the host-side version probes; they are not session spawns.
    Object.assign(client, {
      goalsEnabledPromise: Promise.resolve(false),
      autoReviewEnabledPromise: Promise.resolve(false),
    });

    await expect(
      client.createSession(
        { provider: "codex", cwd: "/tmp/codex-wrap" },
        { wrap: ["/nonexistent/launch-wrap-that-does-not-exist", "--flag"] },
      ),
    ).rejects.toThrow(/ENOENT/u);
    expect(spawned).toEqual([
      {
        command: process.execPath,
        args: ["codex.js", "app-server"],
        wrap: ["/nonexistent/launch-wrap-that-does-not-exist", "--flag"],
      },
    ]);
  });
});
