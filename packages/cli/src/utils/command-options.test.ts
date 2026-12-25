import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCliForArgv } from "../cli.js";
import {
  addLocalDaemonOptions,
  addLocalDefaultDaemonOptions,
  withGlobalOptions,
} from "./command-options.js";
import type { CommandOptions } from "../output/index.js";

async function parseHost(argv: string[]): Promise<string | undefined> {
  const program = (await createCliForArgv(argv)).exitOverride();
  let receivedHost: string | undefined;

  program.commands
    .find((command) => command.name() === "ls")!
    .action(
      withGlobalOptions((options: { host?: string }) => {
        receivedHost = options.host;
      }),
    );

  await program.parseAsync(argv, { from: "user" });
  return receivedHost;
}

describe("global command options", () => {
  it("passes a host declared before the command to its handler", async () => {
    await expect(parseHost(["--host", "global:6767", "ls"])).resolves.toBe("global:6767");
  });

  it("preserves the command-local host position", async () => {
    await expect(parseHost(["ls", "--host", "local:6767"])).resolves.toBe("local:6767");
  });

  it("rejects conflicting parent and command selectors", async () => {
    await expect(
      parseHost(["--host", "first:6767", "ls", "--host", "last:6767"]),
    ).rejects.toMatchObject({
      code: "TARGET_AMBIGUOUS",
      message: "Conflicting duplicate --host selectors.",
    });
  });

  it("lets local-only commands ignore a global host", async () => {
    const program = new Command().exitOverride().option("--host <host>");
    let called = false;
    program.command("status").action(() => {
      called = true;
    });

    await program.parseAsync(["--host", "ignored:6767", "status"], { from: "user" });

    expect(called).toBe(true);
  });
});

async function targetOf(add: (command: Command) => Command, ...args: string[]) {
  const seen = vi.fn();
  const command = add(new Command("check").exitOverride().configureOutput({ writeErr: () => {} }));
  command.action(withGlobalOptions((options: CommandOptions) => seen(options.daemonTarget)));
  await command.parseAsync(args, { from: "user" });
  return seen.mock.calls[0]?.[0];
}

describe("local-default daemon commands", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reaches another host only when --host is typed", async () => {
    vi.stubEnv("PASEO_HOST", "elsewhere:6767");
    vi.stubEnv("PASEO_HOME", "/tmp/paseo-home");
    expect(await targetOf(addLocalDefaultDaemonOptions)).toEqual({
      kind: "instance",
      home: "/tmp/paseo-home",
    });
    expect(await targetOf(addLocalDefaultDaemonOptions, "--host", "devbox:6767")).toEqual({
      kind: "endpoint",
      host: "devbox:6767",
    });
    await expect(targetOf(addLocalDaemonOptions, "--host", "devbox:6767")).rejects.toThrow();
  });
});
