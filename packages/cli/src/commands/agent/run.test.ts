import { withProfileDefaults } from "../../utils/agent-profile.js";
import { prepareAgentFork } from "./fork.js";
import { runRewindCommand } from "./rewind.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { DaemonClient, DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { AgentSnapshotPayloadSchema } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import { renderError, toCommandError } from "../../output/render.js";
import { resolveCallerAgentId as resolveRunCallerAgentId } from "../../utils/caller-agent.js";
import {
  addRunOptions,
  resolveExistingRunWorkspace,
  runRunCommand,
  waitsForFinish,
  type AgentRunOptions,
} from "./run";

vi.mock("../../utils/client.js", () => ({ connectToDaemon: vi.fn() }));

const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };

function createAgentSnapshot(id: string) {
  return AgentSnapshotPayloadSchema.parse({
    id,
    provider: "codex",
    cwd: "/workspace",
    model: "gpt-5.4",
    createdAt: "2026-10-10T00:00:00.000Z",
    updatedAt: "2026-10-10T00:00:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "Task",
    labels: {},
  });
}

// Answers fetchAgent the way a daemon does: an unknown id is an error.
function daemonWithAgents(...agentIds: string[]) {
  return {
    async fetchAgent({ agentId }: { agentId: string }) {
      if (!agentIds.includes(agentId)) {
        throw new Error(`Agent not found: ${agentId}`);
      }
      return { agent: { id: agentId } };
    },
  };
}

describe("run wait policy", () => {
  it("waits by default and stops waiting on --no-wait or a legacy alias", () => {
    expect(waitsForFinish({})).toBe(true);
    expect(waitsForFinish({ wait: false })).toBe(false);
    expect(waitsForFinish({ background: true })).toBe(false);
    expect(waitsForFinish({ detach: true })).toBe(false);
  });
});

describe("managed agent caller context", () => {
  it("uses a trimmed PASEO_AGENT_ID when the target daemon runs that agent", async () => {
    await expect(
      resolveRunCallerAgentId(daemonWithAgents("parent-agent"), {
        PASEO_AGENT_ID: "  parent-agent  ",
      }),
    ).resolves.toBe("parent-agent");
  });

  it("runs without a caller when PASEO_AGENT_ID belongs to another daemon", async () => {
    await expect(
      resolveRunCallerAgentId(daemonWithAgents("other-agent"), {
        PASEO_AGENT_ID: "parent-agent",
      }),
    ).resolves.toBeUndefined();
  });

  it.each(["DAEMON_CONNECTION_LOST", "DAEMON_REQUEST_TIMEOUT"] as const)(
    "preserves %s instead of dropping the caller",
    async (code) => {
      const disconnectedDaemon = {
        async fetchAgent(): Promise<never> {
          throw new DaemonConnectionError("Caller lookup transport failed", code);
        },
      };

      await expect(
        resolveRunCallerAgentId(disconnectedDaemon, { PASEO_AGENT_ID: "parent-agent" }),
      ).rejects.toBeInstanceOf(DaemonConnectionError);
    },
  );

  it("omits blank caller ids", async () => {
    await expect(
      resolveRunCallerAgentId(daemonWithAgents(), { PASEO_AGENT_ID: "   " }),
    ).resolves.toBeUndefined();
  });
});

describe("existing run workspace resolution", () => {
  it("queries the daemon for an exact workspace id and uses its directory", async () => {
    const fetchWorkspaces = vi.fn().mockResolvedValue({
      entries: [{ id: "workspace-2", workspaceDirectory: "/workspace/two" }],
      pageInfo: { nextCursor: null },
    });

    await expect(resolveExistingRunWorkspace({ fetchWorkspaces }, "workspace-2")).resolves.toEqual({
      id: "workspace-2",
      cwd: "/workspace/two",
    });
    expect(fetchWorkspaces).toHaveBeenCalledWith({
      filter: { query: "workspace-2" },
      page: { limit: 200 },
    });
  });

  it("rejects a workspace id absent from daemon state", async () => {
    const fetchWorkspaces = vi.fn().mockResolvedValue({
      entries: [],
      pageInfo: { nextCursor: null },
    });

    await expect(resolveExistingRunWorkspace({ fetchWorkspaces }, "missing")).rejects.toMatchObject(
      {
        code: "WORKSPACE_NOT_FOUND",
        message: "Workspace not found: missing",
      },
    );
  });
});

// validateRunOptions runs before the CLI ever connects to a daemon, so these
// invalid combinations reject without one running.
describe("runRunCommand option validation", () => {
  const originalWorkspaceId = process.env.PASEO_WORKSPACE_ID;

  beforeEach(() => {
    delete process.env.PASEO_WORKSPACE_ID;
  });

  afterEach(() => {
    if (originalWorkspaceId === undefined) {
      delete process.env.PASEO_WORKSPACE_ID;
    } else {
      process.env.PASEO_WORKSPACE_ID = originalWorkspaceId;
    }
  });

  async function expectInvalidOptions(
    options: Omit<AgentRunOptions, "daemonTarget">,
    messageMatch: RegExp,
  ) {
    await expect(
      runRunCommand("do something", { ...options, daemonTarget }, new Command("run")),
    ).rejects.toMatchObject({
      code: "INVALID_OPTIONS",
      message: expect.stringMatching(messageMatch),
    });
  }

  it("rejects --new-workspace combined with --workspace", async () => {
    await expectInvalidOptions(
      { newWorkspace: "worktree", workspace: "ws-1" },
      /--new-workspace and --workspace cannot be combined/,
    );
  });

  it("allows explicit worktree workspace creation through validation", async () => {
    // Explicit workspace creation with no --workspace
    // must clear validation. It still fails later (provider resolution), which
    // is enough to prove the new guard did not reject it.
    await expect(
      runRunCommand(
        "do something",
        { newWorkspace: "worktree", provider: undefined, daemonTarget },
        new Command("run"),
      ),
    ).rejects.not.toMatchObject({ code: "INVALID_OPTIONS" });
  });

  it("rejects unknown new workspace kinds", async () => {
    await expectInvalidOptions({ newWorkspace: "container" }, /Unsupported new workspace kind/);
  });

  it("rejects two workspace creation flags", async () => {
    await expectInvalidOptions(
      { newWorkspace: "local", worktree: "legacy-slug" },
      /--new-workspace and --worktree cannot be combined/,
    );
  });

  it("rejects an unknown worktree creation mode before connecting", async () => {
    await expectInvalidOptions(
      { newWorkspace: "worktree", worktreeMode: "container" },
      /Unsupported worktree mode/,
    );
  });

  it("accepts prompt flags without a positional prompt and requires an explicit provider", async () => {
    const command = addRunOptions(new Command("run").exitOverride());
    command.action(() => {});
    command.parse(["--prompt", "do something"], { from: "user" });
    expect(command.opts().prompt).toBe("do something");
    await expect(
      runRunCommand(undefined, { ...command.opts(), daemonTarget }, command),
    ).rejects.toMatchObject({ code: "MISSING_PROVIDER" });
    const fileCommand = addRunOptions(new Command("run").exitOverride());
    fileCommand.action(() => {});
    fileCommand.parse(["--prompt-file", "-", "--provider", "codex"], { from: "user" });
    expect(fileCommand.opts()).toMatchObject({ promptFile: "-", provider: "codex" });
  });

  it.each([
    {
      prompt: undefined,
      options: {},
      code: "MISSING_PROMPT",
    },
    {
      prompt: "task",
      options: { promptFile: "-" },
      code: "CONFLICTING_PROMPT_INPUT",
    },
    {
      prompt: undefined,
      options: { promptFile: "/nonexistent/paseo-prompt.txt" },
      code: "PROMPT_FILE_READ_ERROR",
    },
    {
      prompt: "task",
      options: { waitTimeout: "7days" },
      code: "INVALID_TIMEOUT",
    },
  ])("rejects $code before connecting", async ({ prompt, options, code }) => {
    await expect(
      runRunCommand(prompt, { ...options, provider: "codex", daemonTarget }, new Command()),
    ).rejects.toMatchObject({ code });
  });
});

describe("run feature values", () => {
  it.each([
    { wait: undefined, notifyOnFinish: undefined, foreground: false },
    { wait: true, notifyOnFinish: undefined, foreground: true },
    { wait: undefined, notifyOnFinish: false, foreground: true },
    { wait: false, notifyOnFinish: undefined, foreground: false },
  ])(
    "passes launch settings and applies waiting policy (%j)",
    async ({ wait, notifyOnFinish, foreground }) => {
      const originalCallerId = process.env.PASEO_AGENT_ID;
      const originalWorkspaceId = process.env.PASEO_WORKSPACE_ID;
      const client = new DaemonClient({
        url: "ws://daemon.test",
        clientId: "cli-run-feature-test",
        reconnect: { enabled: false },
      });
      const parentAgent = createAgentSnapshot("parent-agent");
      const createdAgent = { ...createAgentSnapshot("created-agent"), model: "gpt-5.4" };
      vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
        status: "server_info",
        serverId: "cli-run-feature-test",
        features: { agentOrchestrationParity: true, verifyAgentLaunchSettings: true },
      });
      vi.spyOn(client, "fetchAgent").mockResolvedValue({ agent: parentAgent, project: null });
      const createAgent = vi.spyOn(client, "createAgent").mockResolvedValue(createdAgent);
      const waitForFinish = vi.spyOn(client, "waitForFinish").mockResolvedValue({
        status: "idle",
        final: createdAgent,
        error: null,
        lastMessage: null,
      });
      vi.spyOn(client, "close").mockResolvedValue();
      vi.mocked(connectToDaemon).mockResolvedValueOnce(client);
      process.env.PASEO_AGENT_ID = parentAgent.id;
      delete process.env.PASEO_WORKSPACE_ID;

      try {
        const result = await runRunCommand(
          "do something",
          {
            provider: "codex/gpt-5.4",
            feature: ["fast_mode=true", "service_tier=flex"],
            attach: ["text:standard,context"],
            wait,
            notifyOnFinish,
            daemonTarget,
          },
          new Command("run"),
        );
        expect(result.data.agentId).toBe("created-agent");
        expect(waitForFinish).toHaveBeenCalledTimes(foreground ? 1 : 0);
        if (!foreground) expect(result.data.guidance).toContain("Paseo will notify you");
        else expect(result.data.guidance).toBeUndefined();
        expect(createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            featureValues: { fast_mode: true, service_tier: "flex" },
            attachments: [{ type: "text", mimeType: "text/plain", text: "standard,context" }],
          }),
        );
      } finally {
        if (originalCallerId === undefined) delete process.env.PASEO_AGENT_ID;
        else process.env.PASEO_AGENT_ID = originalCallerId;
        if (originalWorkspaceId === undefined) delete process.env.PASEO_WORKSPACE_ID;
        else process.env.PASEO_WORKSPACE_ID = originalWorkspaceId;
      }
    },
  );
});

describe("structured run output", () => {
  beforeEach(() => {
    vi.stubEnv("PASEO_AGENT_ID", "parent-agent");
    vi.stubEnv("PASEO_WORKSPACE_ID", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function fixture(response: string, fork = false, attach: string[] = [], nativeProvider?: string) {
    const client = new DaemonClient({
      url: "ws://daemon.test",
      clientId: "cli-structured-run-test",
      reconnect: { enabled: false },
    });
    vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
      status: "server_info",
      serverId: "cli-structured-run-test",
      features: {
        agentOrchestrationParity: true,
        verifyAgentLaunchSettings: true,
        agentForkContext: true,
        ...(nativeProvider ? { nativeStructuredOutputProviders: [nativeProvider] } : {}),
      },
    });
    vi.spyOn(client, "fetchAgent").mockResolvedValue({
      agent: createAgentSnapshot("parent-agent"),
      project: null,
    });
    vi.spyOn(client, "buildAgentForkContext").mockResolvedValue({
      agentId: "parent-agent",
      requestId: "test",
      boundaryMessageId: null,
      boundaryCursor: null,
      itemCount: 1,
      attachment: {
        type: "text",
        mimeType: "text/plain",
        contextKind: "chat_history",
        title: "History",
        text: "prior history",
      },
      error: null,
    });
    const createAgent = vi
      .spyOn(client, "createAgent")
      .mockResolvedValue(createAgentSnapshot("structured-agent"));
    const waitForFinish = vi.spyOn(client, "waitForFinish").mockResolvedValue({
      status: "idle",
      final: createAgentSnapshot("structured-agent"),
      error: null,
      lastMessage: response,
    });
    const sendMessage = vi
      .spyOn(client, "sendMessage")
      .mockResolvedValue({ agentId: "structured-agent" });
    const close = vi.spyOn(client, "close").mockResolvedValue();
    vi.mocked(connectToDaemon).mockResolvedValueOnce(client);
    const run = () =>
      runRunCommand(
        "Answer the question",
        {
          provider: nativeProvider ?? "codex",
          attach,
          forkSource: fork ? { agentId: "parent-agent" } : undefined,
          daemonTarget,
          outputSchema: JSON.stringify({
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
            additionalProperties: false,
          }),
        },
        new Command("run"),
      );
    return { run, createAgent, waitForFinish, sendMessage, close };
  }

  it("loads the real schema validator and serializes a valid response", async () => {
    const context = fixture('{"answer":"ready"}');
    const result = await context.run();
    expect(result.data).toMatchObject({ agentId: "structured-agent", status: "completed" });
    expect(result.schema.serialize!(result.data)).toEqual({ answer: "ready" });
    expect(context.createAgent).toHaveBeenCalledTimes(1);
    expect(context.waitForFinish).toHaveBeenCalledTimes(1);
    expect(context.sendMessage).not.toHaveBeenCalled();
    expect(context.close).toHaveBeenCalledTimes(1);
  });

  it("forwards fork history through structured agent creation", async () => {
    const context = fixture('{"answer":"ready"}', true, ["text:extra,context"]);
    await context.run();
    expect(context.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          expect.objectContaining({ contextKind: "chat_history", text: "prior history" }),
          { type: "text", mimeType: "text/plain", text: "extra,context" },
        ],
      }),
    );
  });

  it("exhausts schema retries and renders the lazy validator's failure", async () => {
    const context = fixture('{"answer":42}');
    await expect(context.run()).rejects.toMatchObject({
      code: "OUTPUT_SCHEMA_FAILED",
      message: "Agent response did not match the required output schema",
      details: expect.stringContaining("must be string"),
    });
    expect(context.createAgent).toHaveBeenCalledTimes(1);
    expect(context.waitForFinish).toHaveBeenCalledTimes(3);
    expect(context.sendMessage).toHaveBeenCalledTimes(2);
    for (const [, retry] of context.sendMessage.mock.calls) {
      expect(retry).toContain("must be string");
      expect(retry).not.toContain("Answer the question");
      expect(retry).not.toContain("JSON Schema:");
    }
    expect(context.close).toHaveBeenCalledTimes(1);
  });
  it.each(["claude", "codex", "opencode", "custom-claude"])(
    "passes the schema through without altering the task on a native host (%s)",
    async (provider) => {
      const context = fixture('{"answer":"ready"}', false, [], provider);
      const result = await context.run();
      expect(result.schema.serialize!(result.data)).toEqual({ answer: "ready" });
      expect(context.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          provider,
          initialPrompt: "Answer the question",
          outputSchema: expect.objectContaining({ required: ["answer"] }),
        }),
      );
      expect(context.sendMessage).not.toHaveBeenCalled();
    },
  );
});

describe("run workspace creation and reuse", () => {
  const modes = {
    entries: [
      {
        provider: "codex",
        modes: [
          { id: "auto", label: "Default Permissions" },
          { id: "full-access", label: "Full Access" },
        ],
      },
    ],
  };

  function setup(callerAgentId?: string, callerWorkspaceId = "ws-caller") {
    const client = new DaemonClient({
      url: "ws://daemon.test",
      clientId: "cli-run-mode-test",
      reconnect: { enabled: false },
    });
    vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
      status: "server_info",
      serverId: "cli-run-mode-test",
      features: {
        agentOrchestrationParity: true,
        verifyAgentLaunchSettings: true,
        agentForkContext: true,
      },
    });
    if (callerAgentId) {
      vi.spyOn(client, "fetchAgent").mockResolvedValue({
        agent: {
          ...createAgentSnapshot(callerAgentId),
          cwd: "/workspace/existing",
          workspaceId: callerWorkspaceId || undefined,
        },
        project: null,
      });
    }
    const getProvidersSnapshot = vi
      .spyOn(client, "getProvidersSnapshot")
      .mockResolvedValue(modes as never);
    const createWorkspace = vi.spyOn(client, "createWorkspace").mockResolvedValue({
      workspace: { id: "ws-new", name: "new", workspaceDirectory: "/workspace", projectId: "prj" },
    } as never);
    const archiveWorkspace = vi.spyOn(client, "archiveWorkspace").mockResolvedValue({
      requestId: "archive",
      workspaceId: "ws-new",
      archivedAt: "2026-10-10T00:00:00.000Z",
      error: null,
    });
    const fetchWorkspaces = vi.spyOn(client, "fetchWorkspaces").mockResolvedValue({
      entries: [
        { id: "ws-existing", workspaceDirectory: "/workspace/existing" },
        { id: "ws-caller", workspaceDirectory: "/workspace/existing" },
      ],
      pageInfo: { nextCursor: null },
    } as never);
    const createAgent = vi.spyOn(client, "createAgent").mockImplementation(async (request) => ({
      ...createAgentSnapshot("created-agent"),
      workspaceId: request.workspaceId,
      model: request.model ?? null,
      thinkingOptionId: request.thinkingOptionId,
      currentModeId: request.modeId ?? null,
      projectId: "prj",
      background: request.background ?? true,
    }));
    vi.spyOn(client, "close").mockResolvedValue();
    vi.mocked(connectToDaemon).mockResolvedValueOnce(client);
    return {
      client,
      getProvidersSnapshot,
      createWorkspace,
      fetchWorkspaces,
      createAgent,
      archiveWorkspace,
    };
  }

  beforeEach(() => {
    vi.stubEnv("PASEO_AGENT_ID", "");
    vi.stubEnv("PASEO_WORKSPACE_ID", "");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const run = (options: Partial<AgentRunOptions>) =>
    runRunCommand(
      "do something",
      { provider: "codex", wait: false, daemonTarget, ...options },
      new Command("run"),
    );

  it.each([
    { name: "a new workspace", options: { newWorkspace: "local" }, expected: "detached" },
    {
      name: "another workspace with the same cwd",
      options: { workspace: "ws-existing" },
      expected: "detached",
    },
    { name: "the caller workspace", options: { workspace: "ws-caller" }, expected: undefined },
    { name: "implicit caller workspace", options: {}, expected: undefined },
    {
      name: "explicit detach in the caller workspace",
      options: { workspace: "ws-caller", relationship: "detached" },
      expected: "detached",
    },
    {
      name: "explicit subagent in a new workspace",
      options: { newWorkspace: "local", relationship: "subagent" },
      expected: "subagent",
    },
    {
      name: "explicit subagent in another workspace",
      options: { workspace: "ws-existing", relationship: "subagent" },
      expected: "subagent",
    },
  ] as const)("uses the expected relationship for $name", async ({ options, expected }) => {
    vi.stubEnv("PASEO_AGENT_ID", "parent-agent");
    vi.stubEnv("PASEO_WORKSPACE_ID", "ws-existing");
    const { createAgent } = setup("parent-agent");

    await run(options);

    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        callerAgentId: "parent-agent",
        relationship: expected,
        notifyOnFinish: true,
      }),
    );
  });

  it("archives a new workspace if placement verification fails before agent creation", async () => {
    const { archiveWorkspace, createAgent } = setup();

    await expect(run({ newWorkspace: "local", project: "different" })).rejects.toMatchObject({
      code: "WORKSPACE_PLACEMENT_MISMATCH",
    });
    expect(createAgent).not.toHaveBeenCalled();
    expect(archiveWorkspace).toHaveBeenCalledExactlyOnceWith("ws-new", undefined, {
      onlyIfEmpty: { preserveCheckout: true },
    });
  });

  it("archives a newly provisioned worktree when the provider rejects agent creation", async () => {
    const { archiveWorkspace, createAgent, createWorkspace } = setup();
    createWorkspace.mockResolvedValueOnce({
      workspace: {
        id: "ws-new",
        name: "new",
        workspaceDirectory: "/worktrees/new",
        projectId: "prj",
        workspaceKind: "worktree",
      },
    } as never);
    createAgent.mockRejectedValue(new Error("Model unavailable"));

    await expect(run({ newWorkspace: "worktree" })).rejects.toMatchObject({
      code: "AGENT_CREATE_FAILED",
      message: "Failed to create agent: Model unavailable",
    });
    expect(archiveWorkspace).toHaveBeenCalledExactlyOnceWith("ws-new", undefined, {
      onlyIfEmpty: { preserveCheckout: false },
    });
  });

  it.each(["archive refused", "connection lost", "worktree kept"])(
    "keeps the launch error and reports the surviving workspace when cleanup fails: %s",
    async (reason) => {
      const { archiveWorkspace, createAgent } = setup();
      createAgent.mockRejectedValue(new Error("Model unavailable"));
      if (reason === "connection lost") {
        archiveWorkspace.mockRejectedValue(new Error(reason));
      } else {
        archiveWorkspace.mockResolvedValue({
          requestId: "archive",
          workspaceId: "ws-new",
          archivedAt: reason === "worktree kept" ? "2026-10-10T00:00:00.000Z" : null,
          error: reason === "archive refused" ? reason : null,
          ...(reason === "worktree kept"
            ? { directoryLeftBehind: { path: "/worktrees/new", reason } }
            : {}),
        });
      }

      const error = await run({ newWorkspace: "local" }).catch((failure: unknown) => failure);
      expect(JSON.parse(renderError(toCommandError(error), { format: "json" }))).toEqual({
        error: {
          code: "AGENT_CREATE_FAILED",
          message: "Failed to create agent: Model unavailable",
          workspaceId: "ws-new",
        },
      });
      expect(console.error).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`Workspace ws-new needs cleanup.*${reason}`)),
      );
    },
  );

  it("uses the workspace-ready receipt when the create response is lost", async () => {
    const { archiveWorkspace, createWorkspace, createAgent } = setup();
    createWorkspace.mockImplementationOnce(async ({ onEvent }) => {
      onEvent?.({
        kind: "workspace",
        idempotencyKey: "workspace-request",
        revision: 1,
        phase: "workspace_ready",
        workspaceId: "ws-new",
        agentId: null,
        workspace: { id: "ws-new" },
        error: null,
      } as never);
      throw new DaemonConnectionError("Creation response lost", "DAEMON_CONNECTION_LOST");
    });

    await expect(run({ newWorkspace: "local" })).rejects.toMatchObject({
      code: "DAEMON_CONNECTION_LOST",
      message: "Creation response lost",
    });
    expect(createAgent).not.toHaveBeenCalled();
    expect(archiveWorkspace).toHaveBeenCalledExactlyOnceWith("ws-new", undefined, {
      onlyIfEmpty: { preserveCheckout: true },
    });
  });

  it("never archives a reused workspace after a failed launch", async () => {
    const { archiveWorkspace, createAgent } = setup();
    createAgent.mockRejectedValue(new Error("Model unavailable"));

    await expect(run({ workspace: "ws-existing" })).rejects.toMatchObject({
      code: "AGENT_CREATE_FAILED",
    });
    expect(archiveWorkspace).not.toHaveBeenCalled();
  });

  it("keeps a newly minted workspace after an agent has landed in it", async () => {
    const { archiveWorkspace, createAgent } = setup();
    createAgent.mockResolvedValue({
      ...createAgentSnapshot("created-agent"),
      workspaceId: "ws-new",
      model: "fallback",
    });

    await expect(run({ newWorkspace: "local", model: "requested" })).rejects.toMatchObject({
      code: "AGENT_SETTINGS_MISMATCH",
    });
    expect(archiveWorkspace).not.toHaveBeenCalled();
  });

  it("preserves subagent parentage for a fork into another workspace", async () => {
    vi.stubEnv("PASEO_AGENT_ID", "parent-agent");
    const { client, createAgent } = setup("parent-agent");
    vi.spyOn(client, "buildAgentForkContext").mockResolvedValue({
      agentId: "parent-agent",
      requestId: "test",
      boundaryMessageId: "message",
      boundaryCursor: null,
      itemCount: 1,
      attachment: {
        type: "text",
        mimeType: "text/plain",
        text: "history",
        contextKind: "chat_history",
        title: "Chat history",
      },
      error: null,
    });

    await run({ workspace: "ws-existing", forkSource: { agentId: "parent-agent" } });

    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        callerAgentId: "parent-agent",
        workspaceId: "ws-existing",
        relationship: undefined,
      }),
    );
  });

  it("preserves the human run default in a new workspace", async () => {
    const { createAgent } = setup();

    await run({ newWorkspace: "local" });

    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ callerAgentId: undefined, relationship: undefined }),
    );
  });

  it.each([
    { flags: ["--name", "Legacy title", "--title", "First line"], title: "First line" },
    { flags: ["--name", "Legacy title"], title: "Legacy title" },
    { flags: [], title: undefined },
  ])("names a new workspace launched from a prompt file with $flags", async ({ flags, title }) => {
    const { createWorkspace, createAgent } = setup();
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const directory = await mkdtemp(join(tmpdir(), "paseo-run-prompt-"));
    const promptFile = join(directory, "prompt.txt");
    const prompt = "  First line\nSecond line\n";
    try {
      await writeFile(promptFile, prompt);
      const command = addRunOptions(new Command("run").exitOverride());
      command.action((promptArgument) =>
        runRunCommand(promptArgument, { ...command.opts(), daemonTarget }, command),
      );
      await command.parseAsync(
        [
          "--provider",
          "codex",
          "--new-workspace",
          "local",
          "--no-wait",
          "--prompt-file",
          promptFile,
          ...flags,
        ],
        { from: "user" },
      );

      const [workspaceRequest] = createWorkspace.mock.calls[0]!;
      expect(workspaceRequest.title).toBe(title);
      expect(workspaceRequest.firstAgentContext).toEqual(
        title ? undefined : { prompt: prompt.trim() },
      );
      expect(createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ title, initialPrompt: prompt, workspaceId: "ws-new" }),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("applies an explicit title only to the agent when reusing a workspace", async () => {
    const { createWorkspace, createAgent } = setup();

    await run({ workspace: "ws-existing", title: "Additional agent" });

    expect(createWorkspace).not.toHaveBeenCalled();
    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Additional agent", workspaceId: "ws-existing" }),
    );
  });

  it("requires an explicit relationship when the caller's workspace is unknown", async () => {
    vi.stubEnv("PASEO_AGENT_ID", "parent-agent");
    const { createAgent, createWorkspace } = setup("parent-agent", "");

    await expect(run({ workspace: "ws-existing" })).rejects.toMatchObject({
      code: "WORKSPACE_NOT_FOUND",
      message: expect.stringContaining("Pass --relationship explicitly"),
    });
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(createAgent).not.toHaveBeenCalled();

    const explicit = setup("parent-agent", "");
    await run({ workspace: "ws-existing", relationship: "detached" });
    expect(explicit.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ relationship: "detached" }),
    );
  });

  it("rejects a mode label before creating a workspace", async () => {
    const { createWorkspace } = setup();
    await expect(run({ newWorkspace: "local", mode: "Full Access" })).rejects.toMatchObject({
      code: "INVALID_MODE",
      message: expect.stringContaining("use the mode id 'full-access'"),
    });
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it("creates the workspace for a valid mode id, and when the snapshot fails", async () => {
    const valid = setup();
    await expect(run({ newWorkspace: "local", mode: "full-access" })).resolves.toMatchObject({
      data: { agentId: "created-agent" },
    });
    expect(valid.createWorkspace).toHaveBeenCalledOnce();

    const offline = setup();
    offline.getProvidersSnapshot.mockRejectedValue(new Error("offline"));
    await expect(run({ newWorkspace: "local", mode: "turbo" })).resolves.toMatchObject({
      data: { agentId: "created-agent" },
    });
    expect(offline.createWorkspace).toHaveBeenCalledOnce();
  });

  it("checks and reports resolved workspace and agent settings", async () => {
    const { createWorkspace } = setup();
    await expect(
      run({
        newWorkspace: "local",
        project: "prj",
        background: false,
        model: "gpt-5.4",
        mode: "full-access",
        thinking: "high",
      }),
    ).resolves.toMatchObject({
      data: {
        projectId: "prj",
        workspaceId: "ws-new",
        isolation: "local",
        background: false,
        model: "gpt-5.4",
        thinkingOptionId: "high",
        currentModeId: "full-access",
      },
    });
    expect(createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        background: false,
        source: expect.objectContaining({ projectId: "prj" }),
      }),
    );
  });

  it("fails when the provider returns different explicit settings", async () => {
    const { createAgent } = setup();
    createAgent.mockResolvedValueOnce({
      ...createAgentSnapshot("created-agent"),
      workspaceId: "ws-existing",
      model: "gpt-5.4",
      runtimeInfo: { provider: "codex", model: "fallback" } as AgentSnapshotPayload["runtimeInfo"],
      thinkingOptionId: "high",
      effectiveThinkingOptionId: "low",
      currentModeId: "plan",
    });
    await expect(
      run({
        workspace: "ws-existing",
        model: "gpt-5.4",
        thinking: "high",
        mode: "full-access",
      }),
    ).rejects.toMatchObject({
      code: "AGENT_SETTINGS_MISMATCH",
      details: expect.stringMatching(/model:.*fallback.*thinking:.*low.*mode:.*plan/),
    });
  });

  it("skips the check when the run reuses a workspace", async () => {
    const explicit = setup();
    await expect(run({ workspace: "ws-existing", mode: "turbo" })).resolves.toMatchObject({
      data: { agentId: "created-agent" },
    });
    expect(explicit.getProvidersSnapshot).not.toHaveBeenCalled();

    vi.stubEnv("PASEO_AGENT_ID", "parent-agent");
    const caller = setup("parent-agent");
    await expect(run({ mode: "turbo" })).resolves.toMatchObject({
      data: { agentId: "created-agent" },
    });
    expect(caller.getProvidersSnapshot).not.toHaveBeenCalled();
  });
});

describe("agent history commands", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([{}, { provider: "claude" }, { provider: "codex/explicit" }, { workspace: "selected" }])(
    "inherits fork settings without overriding explicit choices %j",
    async (overrides) => {
      const client = new DaemonClient({
        url: "ws://daemon.test",
        clientId: "fork-test",
        reconnect: { enabled: false },
      });
      const agent = createAgentSnapshot("source");
      agent.features = [{ type: "toggle", id: "fast", label: "Fast", value: true }];
      vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
        status: "server_info",
        serverId: "test",
        features: { agentForkContext: true },
      });
      vi.spyOn(client, "fetchAgent").mockResolvedValue({ agent, project: null });
      const attachment = {
        type: "text" as const,
        mimeType: "text/plain",
        text: "history",
        contextKind: "chat_history" as const,
        title: "Chat history",
      };
      const context = vi.spyOn(client, "buildAgentForkContext").mockResolvedValue({
        agentId: "source",
        requestId: "test",
        boundaryMessageId: "message",
        boundaryCursor: null,
        itemCount: 1,
        attachment,
        error: null,
      });
      const options: AgentRunOptions = {
        daemonTarget,
        feature: [],
        forkSource: { agentId: "source", boundaryMessageId: "message" },
        ...overrides,
      };
      expect(await prepareAgentFork(client, options)).toEqual([attachment]);
      expect(context).toHaveBeenCalledWith("source", { boundaryMessageId: "message" });
      expect(options.provider).toBe(overrides.provider === "claude" ? "claude" : "codex");
      let expectedModel: string | undefined = "gpt-5.4";
      if (overrides.provider === "claude") expectedModel = undefined;
      if (overrides.provider === "codex/explicit") expectedModel = "explicit";
      expect(options.model).toBe(expectedModel);
      if (options.provider === "codex")
        expect(JSON.parse(options.featuresJson!)).toEqual({ fast: true });
      expect(options.cwd).toBe(overrides.workspace ? undefined : "/workspace");
    },
  );
  it("uses the daemon rewind result even when a stored snapshot reports no support", async () => {
    const client = new DaemonClient({
      url: "ws://daemon.test",
      clientId: "rewind-test",
      reconnect: { enabled: false },
    });
    const agent = createAgentSnapshot("source");
    vi.spyOn(client, "fetchAgent").mockResolvedValue({ agent, project: null });
    const rewind = vi
      .spyOn(client, "rewindAgent")
      .mockResolvedValueOnce({ ok: true, agentId: "source", requestId: "test" })
      .mockRejectedValueOnce(new Error("Provider does not support rewinding files"));
    const close = vi.spyOn(client, "close").mockResolvedValue();
    vi.mocked(connectToDaemon).mockResolvedValue(client);
    await expect(
      runRewindCommand("source", {
        daemonTarget,
        to: "message",
        mode: "conversation",
      }),
    ).resolves.toMatchObject({
      data: { agentId: "source", messageId: "message", mode: "conversation", changed: true },
    });
    expect(rewind).toHaveBeenCalledWith("source", "message", "conversation");
    await expect(
      runRewindCommand("source", { daemonTarget, to: "message", mode: "files" }),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_FEATURE",
      message: "Provider does not support rewinding files",
    });
    expect(rewind).toHaveBeenCalledWith("source", "message", "files");
    expect(rewind).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });
});

it.each(["", "  "])(
  "rejects blank fork boundary %j before connection",
  async (boundaryMessageId) => {
    await expect(
      runRunCommand(
        "continue",
        { daemonTarget, forkSource: { agentId: "source", boundaryMessageId } },
        new Command("fork"),
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  },
);

it("rejects missing and oversized local attachments before connecting or creating a workspace", async () => {
  const { mkdtemp, truncate, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "cli-run-attachment-"));
  try {
    const oversized = join(directory, "large.txt");
    await writeFile(oversized, "");
    await truncate(oversized, 50 * 1024 * 1024 + 1);
    vi.mocked(connectToDaemon).mockClear();
    for (const file of [join(directory, "missing.txt"), oversized]) {
      await expect(
        runRunCommand("read", { provider: "codex", attach: [`file:${file}`] }, new Command()),
      ).rejects.toThrow();
      expect(connectToDaemon).not.toHaveBeenCalled();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("run profile defaults", () => {
  const profile = {
    id: "a",
    name: "A",
    provider: "codex",
    model: "saved",
    modeId: "plan",
    thinkingOptionId: "high",
    featureValues: { fast: true, reset: true },
  };
  it("lets explicit provider/model and feature null override defaults", () => {
    expect(
      withProfileDefaults({ provider: "codex/new", feature: ["reset=null"] }, profile),
    ).toMatchObject({
      provider: "codex",
      model: "new",
      mode: "plan",
      thinking: "high",
      featuresJson: '{"fast":true,"reset":null}',
    });
  });
  it("loads the provider when omitted and refuses different providers", () => {
    expect(withProfileDefaults({}, profile)).toMatchObject({ provider: "codex", model: "saved" });
    expect(() => withProfileDefaults({ provider: "claude" }, profile)).toThrow("must match");
  });
  it("rejects profile-plus-fork before connecting", async () => {
    vi.clearAllMocks();
    await expect(
      runRunCommand("task", { daemonTarget, profile: "a", forkSource: "source" }, new Command()),
    ).rejects.toThrow("cannot be combined");
    expect(connectToDaemon).not.toHaveBeenCalled();
  });
});
