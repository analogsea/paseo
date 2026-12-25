import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import YAML from "yaml";

vi.mock("./commands/daemon/local-daemon.js", async (original) => ({
  ...(await original<typeof import("./commands/daemon/local-daemon.js")>()),
  launchLocalDaemon: vi.fn(),
}));

import { launchLocalDaemon } from "./commands/daemon/local-daemon.js";
import { createCli } from "./cli.js";

// Hydrate every lazy command module once during suite setup. Parsing tests
// still construct fresh programs so Commander state cannot leak between cases.
let surface: Awaited<ReturnType<typeof createCli>>;
beforeAll(async () => {
  surface = await createCli();
});

describe("canonical CLI surface", () => {
  it.each(["send", "agent send"])("%s accepts an explicit behavior override", async (path) => {
    const cli = await createCli();
    const owner =
      path === "send" ? cli : cli.commands.find((command) => command.name() === "agent")!;
    const send = owner.commands.find((command) => command.name() === "send")!;
    send.action(() => {});
    await send.parseAsync(["target", "message", "--behavior", "interrupt"], { from: "user" });
    expect(send.opts().behavior).toBe("interrupt");
    await send.parseAsync(["target", "message", "--behavior", "steer"], { from: "user" });
    expect(send.opts().behavior).toBe("steer");
    await send.parseAsync(["target", "message", "--behavior", "queue"], { from: "user" });
    expect(send.opts().behavior).toBe("queue");
    send.exitOverride().configureOutput({ writeErr: () => {} });
    await expect(
      send.parseAsync(["target", "message", "--behavior", "wait"], { from: "user" }),
    ).rejects.toThrow();
  });

  it("offers daemon host selection as a global option", async () => {
    expect(surface.helpInformation()).toContain("--host <host>");
  });

  it("offers saved agent profile discovery", async () => {
    const profile = (await createCli()).commands.find((command) => command.name() === "profile");
    const list = profile?.commands.find((command) => command.name() === "ls");

    expect(list?.helpInformation()).toContain("--json");
    expect(list?.helpInformation()).toContain("--host <host>");
  });

  it("offers provider inspection with cwd and draft settings", async () => {
    const provider = (await createCli()).commands.find((command) => command.name() === "provider");
    const inspect = provider?.commands.find((command) => command.name() === "inspect");

    expect(inspect?.helpInformation()).toContain("--cwd <path>");
    expect(inspect?.helpInformation()).toContain("--caller-agent <id>");
    expect(inspect?.helpInformation()).toContain("--feature <id=value>");
    expect(inspect?.helpInformation()).toContain("--features-json <object>");
  });

  it("offers dedicated agent query, status, and curated activity commands", async () => {
    const agent = (await createCli()).commands.find((command) => command.name() === "agent");
    const query = agent?.commands.find((command) => command.name() === "query");
    const status = agent?.commands.find((command) => command.name() === "status");
    const activity = agent?.commands.find((command) => command.name() === "activity");

    expect(query?.helpInformation()).toContain("--include-archived");
    expect(query?.helpInformation()).toContain("--include-background");
    expect(query?.helpInformation()).toContain("--since-hours <hours>");
    expect(query?.helpInformation()).toContain("--status <status>");
    expect(status?.helpInformation()).toContain("<agent-id>");
    expect(activity?.helpInformation()).toContain("--limit <number>");
  });

  it("explains managed terminal directories and self-archive handoff", async () => {
    const cli = await createCli();
    const terminal = cli.commands.find((command) => command.name() === "terminal");
    const create = terminal?.commands.find((command) => command.name() === "create");
    const workspace = cli.commands.find((command) => command.name() === "workspace");
    const archiveWorkspace = workspace?.commands.find((command) => command.name() === "archive");
    const agent = cli.commands.find((command) => command.name() === "agent");
    const archiveAgent = agent?.commands.find((command) => command.name() === "archive");

    expect(create?.helpInformation()).toContain("caller's scoped directory");
    expect(create?.helpInformation()).toContain('--cwd "$PWD"');
    const archiveHelp = [archiveWorkspace, archiveAgent].map((command) => {
      const output: string[] = [];
      command!.configureOutput({ writeOut: (text) => output.push(text) });
      command!.outputHelp();
      return output.join("");
    });
    expect(archiveHelp[0]).toContain("terminate the invoking shell");
    expect(archiveHelp[1]).toContain("Self-archive");
    expect(archiveHelp[1]).toContain("Send the handoff first");
  });

  it("explains workspace classification, archive ownership, and foreground output", async () => {
    const cli = await createCli();
    const workspace = cli.commands.find((command) => command.name() === "workspace")!;
    const daemon = cli.commands.find((command) => command.name() === "daemon")!;
    const help = (owner: typeof cli, name: string) => {
      const output: string[] = [];
      const command = owner.commands.find((entry) => entry.name() === name)!;
      command.configureOutput({ writeOut: (text) => output.push(text) });
      command.outputHelp();
      return output.join("");
    };
    expect(help(workspace, "create")).toContain("actual Git classification");
    expect(help(workspace, "create")).toContain(
      "Classification does not establish Paseo ownership",
    );
    expect(help(workspace, "archive")).toContain("--force");
    expect(help(workspace, "archive")).toContain("unpushed commits");
    expect(help(workspace, "archive")).toContain("External directories are preserved");
    expect(help(daemon, "run")).toContain("Foreground output streams text logs");
    expect(help(daemon, "run")).toContain("daemon start or daemon status with --json");
  });

  it("shows project, workspace, and heartbeat commands while hiding worktree compatibility", async () => {
    const cli = await createCli();
    const help = cli.helpInformation();
    expect(help).toContain("project");
    expect(help).toContain("workspace");
    expect(help).toContain("heartbeat");
    expect(help).not.toContain("worktree");
  });

  it("offers identical top-level and daemon config reload commands", async () => {
    const cli = await createCli();
    const reload = cli.commands.find((command) => command.name() === "reload");
    const daemon = cli.commands.find((command) => command.name() === "daemon");
    const nestedReload = daemon?.commands.find((command) => command.name() === "reload");

    expect(reload?.helpInformation()).toContain("--host <host>");
    expect(reload?.helpInformation()).toContain("--json");
    expect(nestedReload?.helpInformation()).toContain("--host <host>");
    expect(nestedReload?.helpInformation()).toContain("--json");
  });

  it("names explicit workspace creation without exposing older syntax", async () => {
    const run = (await createCli()).commands.find((command) => command.name() === "run");
    const help = run?.helpInformation();
    expect(help).toContain("--new-workspace <local|worktree>");
    expect(help).not.toContain("--isolation");
    expect(help).not.toContain("--worktree <name>");
  });

  it("offers the worktree creation options on run", async () => {
    const run = (await createCli()).commands.find((command) => command.name() === "run");
    const help = run?.helpInformation();
    expect(help).toContain("--worktree-mode <mode>");
    expect(help).toContain("--project <id>");
    expect(help).toContain("--no-background");
    expect(help).toContain("--base <ref>");
    expect(help).toContain("--worktree-slug <slug>");
    expect(help).toContain("--new-branch <name>");
    expect(help).toContain("--branch <name>");
    expect(help).toContain("--pr-number <n>");
    expect(help).toContain("--forge <forge>");
  });

  it("uses --no-wait for execution, --internal for visibility, and reserves detach for ownership", async () => {
    const run = (await createCli()).commands.find((command) => command.name() === "run");
    const help = run?.helpInformation();
    expect(help).toContain("--no-wait");
    expect(help).toContain("--wait ");
    expect(help).not.toContain("--background");
    expect(help).not.toContain("--detach");
  });

  it("hides internal agents and workspaces from listings unless --internal is passed", async () => {
    const cli = await createCli();
    const ls = cli.commands.find((command) => command.name() === "ls");
    const workspace = cli.commands.find((command) => command.name() === "workspace");
    const workspaceLs = workspace?.commands.find((command) => command.name() === "ls");
    const workspaceCreate = workspace?.commands.find((command) => command.name() === "create");

    expect(ls?.helpInformation()).toContain("--background");
    expect(workspaceLs?.helpInformation()).toContain("--background");
    expect(workspaceCreate?.helpInformation()).toContain("--background");
  });

  it("offers runtime settings when running, updating, and scheduling agents", async () => {
    const cli = await createCli();
    const run = cli.commands.find((command) => command.name() === "run");
    const agent = cli.commands.find((command) => command.name() === "agent");
    const agentRun = agent?.commands.find((command) => command.name() === "run");
    const agentClose = agent?.commands.find((command) => command.name() === "close");
    const update = agent?.commands.find((command) => command.name() === "update");
    const schedule = cli.commands.find((command) => command.name() === "schedule");
    const scheduleCreate = schedule?.commands.find((command) => command.name() === "create");

    expect(run?.helpInformation()).toContain("--thinking <id>");
    expect(run?.helpInformation()).toContain("--feature <id=value>");
    expect(run?.helpInformation()).toContain("comma-separated");
    expect(agentRun?.helpInformation()).toContain("--feature <id=value>");
    expect(agentClose?.helpInformation()).toContain(
      "Agent ID, unambiguous ID prefix, or full session ID",
    );
    expect(agentClose?.helpInformation()).toContain("preserving its history");
    expect(update?.helpInformation()).toContain("--mode <id>");
    expect(update?.helpInformation()).toContain("--model <id>");
    expect(update?.helpInformation()).toContain("--clear-model");
    expect(update?.helpInformation()).toContain("--thinking <id>");
    expect(update?.helpInformation()).toContain("--clear-thinking");
    expect(update?.helpInformation()).toContain("--feature <id=value>");
    expect(update?.helpInformation()).toContain("comma-separated");
    expect(scheduleCreate?.helpInformation()).toContain("--thinking <id>");
  });

  it("offers archive on finish when creating and updating schedules", async () => {
    const schedule = (await createCli()).commands.find((command) => command.name() === "schedule");

    for (const name of ["create", "update"]) {
      const help = schedule?.commands.find((command) => command.name() === name)?.helpInformation();
      expect(help).toContain("--archive-on-finish");
      expect(help).toContain("--no-archive-on-finish");
    }
  });

  it("offers opening an existing agent in the desktop app", async () => {
    const agent = (await createCli()).commands.find((command) => command.name() === "agent");
    const open = agent?.commands.find((command) => command.name() === "open");

    expect(open?.helpInformation()).toContain("<agent-id>");
    expect(open?.helpInformation()).toContain("--server <server-id>");
  });

  it("offers the complete plugin lifecycle and catalog discovery", async () => {
    const plugin = (await createCli()).commands.find((command) => command.name() === "plugin");

    expect(plugin?.commands.map((command) => command.name())).toEqual([
      "init",
      "ls",
      "status",
      "logs",
      "install",
      "update",
      "reload",
      "enable",
      "disable",
      "require",
      "unrequire",
      "remove",
      "search",
      "info",
      "catalog",
    ]);
    expect(
      plugin?.commands.find((command) => command.name() === "init")?.helpInformation(),
    ).toContain("--id <id>");
    expect(
      plugin?.commands.find((command) => command.name() === "install")?.helpInformation(),
    ).toContain("--id <id>");
  });
});

it("preserves omitted and explicit false workspace background intent", async () => {
  const readOptions = async (args: string[]) => {
    const workspace = (await createCli()).commands.find(
      (command) => command.name() === "workspace",
    )!;
    const create = workspace.commands.find((command) => command.name() === "create")!;
    create.parseOptions(args);
    return create.opts();
  };
  expect((await readOptions([])).background).toBeUndefined();
  expect((await readOptions(["--background"])).background).toBe(true);
  expect((await readOptions(["--no-background"])).background).toBe(false);
});

describe("foreground daemon output contract", () => {
  const exitCode = process.exitCode;
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(launchLocalDaemon).mockReset();
    process.exitCode = exitCode;
  });

  it.each([
    { args: ["--json"], format: "json" },
    { args: ["--format", "json"], format: "json" },
    { args: ["--format", " JSON "], format: "json" },
    { args: ["--format", "yaml"], format: "yaml" },
    { args: ["--format", " YAML "], format: "yaml" },
  ])("rejects $args before launching", async ({ args }) => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });

    await expect(
      (await createCli()).parseAsync(["daemon", "run", ...args], { from: "user" }),
    ).rejects.toThrow("exit 1");

    expect(launchLocalDaemon).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(1);
    const error = String(stderr.mock.calls[0][0]);
    expect(YAML.parse(error).error).toMatchObject({
      code: "INVALID_FORMAT",
      message: expect.stringContaining("streams text logs"),
    });
  });

  it.each([{ args: [] }, { args: ["--format", "table"] }, { args: ["--format", "cli"] }])(
    "retains foreground launch in text mode $args",
    async ({ args }) => {
      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.mocked(launchLocalDaemon).mockResolvedValue({
        spawned: true,
        instance: { pid: 123 } as Awaited<ReturnType<typeof launchLocalDaemon>>["instance"],
        exitCode: 7,
      });
      await (await createCli()).parseAsync(["daemon", "run", ...args], { from: "user" });
      expect(launchLocalDaemon).toHaveBeenCalledExactlyOnceWith({
        home: expect.any(String),
        foreground: true,
      });
      expect(process.exitCode).toBe(7);
    },
  );
});

describe("subagent command dispatch", () => {
  it("routes parent listing and provider timeline independently", async () => {
    const cli = await createCli();
    const agent = cli.commands.find((command) => command.name() === "agent")!;
    const subagents = agent.commands.find((command) => command.name() === "subagents")!;
    const timeline = subagents.commands.find((command) => command.name() === "timeline")!;
    const seen: string[] = [];
    subagents.action((parent) => {
      seen.push(`list:${parent}`);
    });
    timeline.action((parent, sub) => {
      seen.push(`timeline:${parent}:${sub}`);
    });
    await cli.parseAsync(["agent", "subagents", "parent", "--json"], { from: "user" });
    await cli.parseAsync(["agent", "subagents", "timeline", "parent", "native", "--json"], {
      from: "user",
    });
    expect(seen).toEqual(["list:parent", "timeline:parent:native"]);
  });
  it("requires both timeline identifiers", async () => {
    const cli = await createCli();
    const agent = cli.commands.find((command) => command.name() === "agent")!;
    const subagents = agent.commands.find((command) => command.name() === "subagents")!;
    const timeline = subagents.commands.find((command) => command.name() === "timeline")!;
    timeline.exitOverride().configureOutput({ writeErr: () => {} });
    await expect(timeline.parseAsync(["parent"], { from: "user" })).rejects.toMatchObject({
      code: "commander.missingArgument",
    });
  });
});

describe("Git checkout commands", () => {
  it("registers targeting without confirmation flags", async () => {
    const git = (await createCli()).commands.find((c) => c.name() === "git")!;
    expect(git.commands.map((c) => c.name())).toEqual([
      "status",
      "base",
      "diff",
      "log",
      "commit",
      "pull",
      "push",
      "refresh",
      "merge",
      "discard",
      "switch",
      "rename",
      "stash",
    ]);
    expect(git.commands.find((c) => c.name() === "discard")!.helpInformation()).not.toContain(
      "--force",
    );
    expect(git.commands.find((c) => c.name() === "diff")!.helpInformation()).toContain(
      "--workspace",
    );
  });
  it.each(["discard", "merge", "stash-pop"])(
    "dispatches %s without confirmation",
    async (operation) => {
      const { runGitCommand } = await import("./commands/git/run.js");
      const mutate = vi.fn(async () => ({ success: true }));
      const close = vi.fn(async () => {});
      const client = {
        getLastServerInfoMessage: () => ({ features: { checkoutDiscardChanges: true } }),
        checkoutDiscardChanges: mutate,
        checkoutMerge: mutate,
        stashPop: mutate,
        close,
      };
      await runGitCommand(
        operation,
        operation === "stash-pop" ? [2] : [["file"]],
        { cwd: "/repo", hash: "hash", daemonTarget: { kind: "endpoint", host: "remote" } },
        async () => client as never,
      );
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    },
  );
  it("uses the selected host path and preserves payloads, then closes", async () => {
    const { runGitCommand } = await import("./commands/git/run.js");
    const calls: unknown[] = [];
    const connect = async () => ({
      checkoutCommit: async (...args: unknown[]) => {
        calls.push(args);
        return { success: true, sha: "abc", message: "Generated message", error: null };
      },
      close: async () => {
        calls.push("closed");
      },
    });
    const result = await runGitCommand(
      "commit",
      [],
      { cwd: "/remote/repo", daemonTarget: { kind: "endpoint", host: "remote" } },
      connect as never,
    );
    expect(calls).toEqual([["/remote/repo", { message: undefined, addAll: true }], "closed"]);
    expect(result.data).toMatchObject({
      success: true,
      sha: "abc",
      message: "Generated message",
      cwd: "/remote/repo",
    });
  });
  it("sets a comparison branch by workspace ID with no directory lookup", async () => {
    const { runBaseCommand } = await import("./commands/git/base.js");
    const baseRef = "refs/heads/release";
    const workspaceId = "managed-worktree";
    const client = {
      getLastServerInfoMessage: () => ({ features: { workspaceBaseBranch: true } }),
      setWorkspaceBaseBranch: vi.fn(async () => ({ baseRef })),
      close: vi.fn(async () => {}),
    };
    const result = await runBaseCommand(
      baseRef,
      { workspace: workspaceId, daemonTarget: { kind: "endpoint", host: "controller" } },
      async () => client as never,
    );
    expect(result.data).toEqual({ workspaceId, baseRef });
    expect(client.setWorkspaceBaseBranch).toHaveBeenCalledExactlyOnceWith({ workspaceId, baseRef });
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("rejects remote execution workspaces before accessing the controller checkout", async () => {
    const { runGitCommand } = await import("./commands/git/run.js");
    const close = vi.fn(async () => {});
    const getCheckoutStatus = vi.fn();
    const connect = async () => ({
      close,
      getCheckoutStatus,
      fetchWorkspaces: async () => ({
        entries: [
          {
            id: "remote-workspace",
            workspaceDirectory: "/controller/checkout",
            execution: { targetId: "executor", cwd: "/executor/checkout" },
          },
        ],
      }),
    });
    await expect(
      runGitCommand(
        "status",
        [],
        { workspace: "remote-workspace", daemonTarget: { kind: "endpoint", host: "controller" } },
        connect as never,
      ),
    ).rejects.toMatchObject({ code: "REMOTE_WORKSPACE_UNSUPPORTED" });
    expect(getCheckoutStatus).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("reports embedded failure and closes without leaking the local cwd to remote hosts", async () => {
    const { runGitCommand } = await import("./commands/git/run.js");
    const close = vi.fn(async () => {});
    const getCheckoutStatus = vi.fn(async () => ({ error: { message: "failed" } }));
    const connect = async () => ({ getCheckoutStatus, close });
    vi.stubEnv("PASEO_WORKSPACE_ID", "");
    try {
      await expect(
        runGitCommand(
          "status",
          [],
          { daemonTarget: { kind: "endpoint", host: "remote" } },
          connect as never,
        ),
      ).rejects.toMatchObject({ code: "MISSING_TARGET" });
      expect(getCheckoutStatus).not.toHaveBeenCalled();
      await expect(
        runGitCommand(
          "status",
          [],
          { cwd: "/remote", daemonTarget: { kind: "endpoint", host: "remote" } },
          connect as never,
        ),
      ).rejects.toMatchObject({ code: "CHECKOUT_OPERATION_FAILED", message: "failed" });
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Forge checkout commands", () => {
  it("registers forge-neutral PR commands with host selection", async () => {
    const pr = (await createCli()).commands.find((c) => c.name() === "pr")!;
    expect(pr.commands.map((c) => c.name())).toEqual([
      "status",
      "checks",
      "check",
      "timeline",
      "create",
      "merge",
      "auto-merge",
    ]);
    expect(pr.commands.find((c) => c.name() === "merge")!.helpInformation()).not.toContain(
      "--force",
    );
    expect(pr.commands.find((c) => c.name() === "check")!.helpInformation()).toContain(
      "--workflow-run-id",
    );
  });
  it.each(["merge", "auto-merge"])("dispatches %s without confirmation", async (operation) => {
    const { runPrCommand } = await import("./commands/pr/run.js");
    const mutate = vi.fn(async () => ({ success: true }));
    const close = vi.fn(async () => {});
    const client = {
      getLastServerInfoMessage: () => ({ features: { checkoutForgeSetAutoMerge: true } }),
      checkoutPrMerge: mutate,
      checkoutForgeSetAutoMerge: mutate,
      close,
    };
    await runPrCommand(
      operation,
      { cwd: "/repo", daemonTarget: { kind: "endpoint", host: "remote" } },
      async () => client as never,
    );
    expect(mutate).toHaveBeenCalledWith(
      "/repo",
      operation === "merge" ? { method: "squash" } : { enabled: true, method: "squash" },
    );
    expect(close).toHaveBeenCalledTimes(1);
  });
  it.each([
    { forge: "github", override: false },
    { forge: "gitea", override: true },
    { forge: "gitlab", override: false },
  ])(
    "routes $forge check details with adapter-compatible identity",
    async ({ forge, override }) => {
      const { runPrCommand } = await import("./commands/pr/run.js");
      const calls: unknown[] = [];
      const connect = async () => ({
        getLastServerInfoMessage: () => ({ features: { forgeCheckDetails: true } }),
        checkoutPrStatus: async () => ({
          forge,
          status: {
            number: 8,
            repoOwner: forge === "gitlab" ? "group/subgroup" : "owner",
            repoName: "repo",
          },
          error: null,
        }),
        checkoutForgeGetCheckDetails: async (input: unknown) => {
          if (forge !== "gitlab")
            expect(input).toMatchObject({ repoOwner: "owner", repoName: "repo" });
          calls.push(input);
          return { success: true, details: { forge: "gitea", log: "details" }, error: null };
        },
        close: async () => {
          calls.push("closed");
        },
      });
      const result = await runPrCommand(
        "check",
        {
          cwd: "/repo",
          ...(forge === "gitea" ? { workflowRunId: "42" } : { checkRunId: "42" }),
          ...(override ? { number: "7" } : {}),
          daemonTarget: { kind: "endpoint", host: "remote" },
        },
        connect as never,
      );
      expect(calls).toEqual([
        {
          cwd: "/repo",
          checkRunId: forge === "gitea" ? undefined : 42,
          workflowRunId: forge === "gitea" ? 42 : undefined,
          changeRequestNumber: override ? 7 : 8,
          ...(forge === "gitlab" ? {} : { repoOwner: "owner", repoName: "repo" }),
        },
        "closed",
      ]);
      expect(result.data.details).toEqual({ forge: "gitea", log: "details" });
    },
  );
  it("gates auto-merge without falling back and closes", async () => {
    const { runPrCommand } = await import("./commands/pr/run.js");
    const calls: string[] = [];
    const connect = async () => ({
      getLastServerInfoMessage: () => ({ features: {} }),
      close: async () => {
        calls.push("closed");
      },
    });
    await expect(
      runPrCommand(
        "auto-merge",
        { cwd: "/repo", daemonTarget: { kind: "endpoint", host: "remote" } },
        connect as never,
      ),
    ).rejects.toMatchObject({ code: "DAEMON_UPDATE_REQUIRED" });
    expect(calls).toEqual(["closed"]);
  });
  it("derives current timeline identity and preserves forge facts", async () => {
    const { runPrCommand } = await import("./commands/pr/run.js");
    const calls: unknown[] = [];
    const connect = async () => ({
      checkoutPrStatus: async () => ({
        status: { number: 8, repoOwner: "group/subgroup", repoName: "repo" },
        error: null,
      }),
      pullRequestTimeline: async (input: unknown) => {
        calls.push(input);
        return { entries: [{ type: "review", body: "review text" }], error: null };
      },
      close: async () => {
        calls.push("closed");
      },
    });
    const result = await runPrCommand(
      "timeline",
      { cwd: "/repo", daemonTarget: { kind: "endpoint", host: "remote" } },
      connect as never,
    );
    expect(calls).toEqual([
      { cwd: "/repo", prNumber: 8, repoOwner: "group/subgroup", repoName: "repo" },
      "closed",
    ]);
    expect(result.data.entries).toEqual([{ type: "review", body: "review text" }]);
  });
});

describe("checkout argument safety", () => {
  it.each([
    ["git", "commit", "unflagged message"],
    ["git", "rename", "multi", "word"],
    ["pr", "merge", "unexpected"],
  ])("rejects excess args %j before dispatch", async (...args) => {
    const cli = (await createCli()).exitOverride().configureOutput({ writeErr: () => {} });
    for (const group of cli.commands)
      for (const command of group.commands)
        command.exitOverride().configureOutput({ writeErr: () => {} });
    await expect(cli.parseAsync(args, { from: "user" })).rejects.toMatchObject({
      code: "commander.excessArguments",
    });
  });
  it("rejects unsupported merge strategy before connecting", async () => {
    const { runGitCommand } = await import("./commands/git/run.js");
    const connect = vi.fn();
    await expect(
      runGitCommand(
        "merge",
        [],
        {
          fromBase: true,
          strategy: "squash",
          daemonTarget: { kind: "endpoint", host: "remote" },
        },
        connect,
      ),
    ).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    expect(connect).not.toHaveBeenCalled();
  });
  it.each([false, true])("passes stash filtering explicitly: paseoOnly=%s", async (paseoOnly) => {
    const { runGitCommand } = await import("./commands/git/run.js");
    const calls: unknown[] = [];
    const connect = async () => ({
      stashList: async (...args: unknown[]) => {
        calls.push(args);
        return { stashes: [], error: null };
      },
      close: async () => {},
    });
    await runGitCommand(
      "stash-ls",
      [],
      {
        cwd: "/repo",
        ...(paseoOnly ? { paseoOnly } : {}),
        daemonTarget: { kind: "endpoint", host: "remote" },
      },
      connect as never,
    );
    expect(calls).toEqual([["/repo", { paseoOnly }]]);
  });
});
