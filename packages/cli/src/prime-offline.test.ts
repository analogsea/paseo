import { expect, it, vi } from "vitest";
import { createCliForArgv } from "./cli.js";
import { resolveCliVersion } from "./version.js";

// A cold offline invocation must not wait for unrelated command modules.
// Fail immediately if the full command tree starts loading, even on a fast runner.
vi.mock("./commands/daemon/index.js", () => {
  throw new Error("offline prime loaded the daemon command tree");
});

it.each([{ options: [] }, { options: ["--json"] }, { options: ["--format", "yaml"] }])(
  "prints offline prime conventions with global options %j",
  async ({ options }) => {
    const argv = ["--host", "not-a-daemon", ...options, "prime"];
    const cli = await createCliForArgv(argv);
    const output: string[] = [];
    const prime = cli.commands.find((command) => command.name() === "prime");
    expect(prime).toBeDefined();
    prime!.configureOutput({ writeOut: (text) => output.push(text) });
    await cli.parseAsync(argv, {
      from: "user",
    });

    const text = output.join("");
    expect(text).toContain(`Paseo CLI ${resolveCliVersion()} conventions`);
    expect(text).toContain('invoke "$PASEO_CLI"');
    expect(text).toContain("provider session IDs");
    expect(text).toContain("run needs --provider");
    expect(text).toContain("--prompt-file");
    expect(text).toContain("parse stdout only");
    expect(text).toMatch(/agent query\s+--json/);
    expect(text).toContain("returns a snapshot");
    expect(text).toMatch(/reconcile with agent ls/);
    expect(text).toContain("archive checks Paseo-owned worktrees");
    expect(text).toMatch(/Send your\s+handoff before self-archive/);
    expect(text).toContain("prime files|profiles|config|spend|discovery|checkout");
  },
);
