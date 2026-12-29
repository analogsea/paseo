import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { PROTECTED_PROVIDER_IMAGE_DIR } from "../daemon-state-guard.js";
import { PARENT_AGENT_ID_LABEL, parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { expect, test, onTestFinished, vi } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import type { AgentPermissionResponse, AgentPromptInput } from "../agent/agent-sdk-types.js";
import type { PaseoToolCatalog } from "../agent/tools/types.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import {
  MockLoadTestAgentClient,
  MockLoadTestAgentSession,
} from "../agent/providers/mock-load-test-agent.js";
import { installTimeoutClock } from "../test-utils/timeout-clock.js";

async function elapseNotificationWindow(client: DaemonClient, recipient: string): Promise<void> {
  await expect
    .poll(async () => (await client.listAgentQueue(recipient)).items, { interval: 0 })
    .toContainEqual(
      expect.objectContaining({ sender: expect.objectContaining({ kind: "agent_notification" }) }),
    );
  await vi.advanceTimersByTimeAsync(2_000);
}

// The deterministic Codex provider cannot steer, so a steer is held like a queued message.
// A blocking send must report the turn its own message ran in.
test("waiting on a held send follows the message it sent", async () => {
  let activeTurn = Promise.withResolvers<void>();
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      beforeTurnComplete: async (prompt) => {
        if (prompt === "Hold the first turn") await activeTurn.promise;
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const agent = await client.createAgent({
      provider: "codex",
      cwd: daemon.paseoHome,
      title: "Held send",
      modeId: "full-access",
    });
    const caller = await client.createAgent({ provider: "codex", cwd: daemon.paseoHome });
    for (const behavior of ["steer", "queue"] as const) {
      activeTurn = Promise.withResolvers<void>();
      await client.sendMessage(agent.id, "Hold the first turn");
      const messageId = randomUUID();
      const dispatch = await client.sendAgentMessage(agent.id, "Say 'state saved'", {
        activeTurnBehavior: behavior,
        ...(behavior === "queue" ? { sourceAgentId: caller.id } : {}),
        messageId,
      });
      if (behavior === "queue") expect(dispatch.deliveryStatus).toBe("queued");
      else expect(dispatch.disposition).toBeUndefined();
      const waiting = client.waitForFinish(agent.id, 20_000, { messageId });
      await client.ping();
      activeTurn.resolve();
      if (behavior === "queue") await vi.advanceTimersByTimeAsync(2_000);
      const state = await waiting;
      expect(state.status).toBe("idle");
      expect(state.lastMessage).toContain("state saved");
    }
  } finally {
    vi.useRealTimers();
    activeTurn.resolve();
    await client.close();
    await daemon.close();
  }
}, 60_000);

test("queued sends batch in order and notify the caller when their turn finishes", async () => {
  const notification = Promise.withResolvers<string>();
  const firstTurn = Promise.withResolvers<void>();
  const starts: string[] = [];
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      onStartTurn: (prompt) => {
        const text = String(prompt);
        if (text.includes('kind="agent-notification"')) notification.resolve(text);
        else if (text.includes("state saved") || text.includes("Checkpoint context"))
          starts.push(text);
      },
      beforeTurnComplete: async (prompt) => {
        if (String(prompt).includes("First task")) await firstTurn.promise;
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const create = (title: string) =>
      client.createAgent({
        provider: "codex",
        cwd: daemon.paseoHome,
        title,
        modeId: "full-access",
      });
    const caller = await create("Caller");
    const agent = await create("Held send");
    await client.sendMessage(agent.id, "First task");
    const first = await client.sendAgentMessage(agent.id, "Checkpoint context", {
      sourceAgentId: caller.id,
      notifyOnFinish: true,
    });
    const second = await client.sendAgentMessage(agent.id, "say 'state saved'", {
      sourceAgentId: caller.id,
      notifyOnFinish: true,
    });
    expect(first).toMatchObject({ deliveryStatus: "queued", notifyOnFinish: true });
    expect(second).toMatchObject({ deliveryStatus: "queued", notifyOnFinish: true });
    expect(starts).toEqual([]);
    firstTurn.resolve();
    await vi.advanceTimersByTimeAsync(2_000);
    await elapseNotificationWindow(client, caller.id);
    expect(await notification.promise).toContain("state saved");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatch(/Checkpoint context[\s\S]*state saved/);
  } finally {
    vi.useRealTimers();
    firstTurn.resolve();
    await client.close();
    await daemon.close();
  }
}, 60_000);

test("an accepted notified send reports a later dispatch failure to its caller", async () => {
  const failureNotice = Promise.withResolvers<string>();
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      beforeSetMode: async (mode) => {
        if (mode === "plan") throw new Error("Mode change failed in provider");
      },
      onStartTurn: (prompt) => {
        const text = String(prompt);
        if (text.includes('kind="agent-notification"')) failureNotice.resolve(text);
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const create = (title: string) =>
      client.createAgent({
        provider: "codex",
        cwd: daemon.paseoHome,
        title,
        modeId: "full-access",
      });
    const caller = await create("Caller");
    const recipient = await create("Recipient");
    const receipt = await client.sendAgentMessage(recipient.id, "Do the task", {
      sourceAgentId: caller.id,
      notifyOnFinish: true,
      sessionMode: "plan",
    });
    expect(receipt.notifyOnFinish).toBe(true);
    await elapseNotificationWindow(client, caller.id);
    expect(await failureNotice.promise).toContain("Mode change failed in provider");
  } finally {
    vi.useRealTimers();
    await client.close();
    await daemon.close();
  }
}, 20_000);

test("omitted finish notifications only subscribe the recipient's parent", async () => {
  const notifications: string[] = [];
  let taskStarted = false;
  const finishTask = Promise.withResolvers<void>();
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      onStartTurn: (prompt) => {
        if (String(prompt).includes("Delegated task")) taskStarted = true;
        if (String(prompt).includes('kind="agent-notification"'))
          notifications.push(String(prompt));
      },
      beforeTurnComplete: async (prompt) => {
        if (String(prompt).includes("Delegated task")) await finishTask.promise;
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  let clock: ReturnType<typeof installTimeoutClock> | undefined;
  try {
    await client.connect();
    clock = installTimeoutClock([2_000]);
    const create = (title: string, labels?: Record<string, string>) =>
      client.createAgent({ provider: "codex", cwd: daemon.paseoHome, title, labels });
    const parent = await create("Parent");
    const child = await create("Child", { [PARENT_AGENT_ID_LABEL]: parent.id });
    const detached = await create("Detached");
    // This report tests omitted notification defaults, independently of the later
    // delegated turn. A report from that turn would intentionally suppress its finish notice.
    const report = await client.sendAgentMessage(parent.id, "Child status report", {
      sourceAgentId: child.id,
    });
    expect(report.notifyOnFinish).toBeUndefined();
    const before = await client.sendAgentMessage(child.id, "Delegated task", {
      sourceAgentId: parent.id,
    });
    expect(before).toMatchObject({ deliveryStatus: "queued", notifyOnFinish: true });
    await client.sendAgentMessage(parent.id, "Detached status report", {
      sourceAgentId: detached.id,
    });
    await client.sendAgentMessage(child.id, "No callback requested", {
      sourceAgentId: parent.id,
      notifyOnFinish: false,
    });
    const records = JSON.parse(
      await readFile(join(daemon.paseoHome, "finish-subscriptions.json"), "utf8"),
    );
    expect(records).toEqual([
      expect.objectContaining({
        callerAgentId: parent.id,
        childAgentId: child.id,
        requireParentOwnership: true,
      }),
    ]);
    // Close quiet windows until the task starts; the two recipients may release at different times.
    await expect
      .poll(
        async () => {
          if (!taskStarted && clock!.pendingCount(2_000)) await vi.advanceTimersByTimeAsync(2_000);
          return taskStarted;
        },
        { interval: 0, message: "the delegated task never started" },
      )
      .toBe(true);
    await expect
      .poll(async () => (await client.fetchAgent(child.id))?.agent.status, { interval: 0 })
      .toBe("running");
    await expect
      .poll(
        async () =>
          (await client.listAgentQueue(child.id)).items.some(
            (item) => item.text === "Delegated task",
          ),
        { interval: 0 },
      )
      .toBe(false);
    // Queue first: a notice leaves the queue before the provider records its turn.
    expect(
      (await client.listAgentQueue(parent.id)).items.filter(
        (item) => item.sender.kind === "agent_notification",
      ),
    ).toEqual([]);
    expect(notifications).toEqual([]);
    finishTask.resolve();
    // The parent's report turn could settle and admit the finish notice without another window.
    await expect
      .poll(
        async () =>
          notifications.length > 0 ||
          (await client.listAgentQueue(parent.id)).items.some(
            (item) => item.sender.kind === "agent_notification",
          ),
        { interval: 0 },
      )
      .toBe(true);
    if (!notifications.length) await clock.advance(2_000);
    await expect.poll(() => notifications, { interval: 0, timeout: 10_000 }).toHaveLength(1);
    expect(notifications[0]).toContain(`source-agent-id="${child.id}"`);
  } finally {
    clock?.restore();
    finishTask.resolve();
    await client.close();
    await daemon.close();
  }
}, 30_000);

test("connected-host sends subscribe only for direct children unless explicitly requested", async () => {
  const catalogs = new Map<string, PaseoToolCatalog>();
  const notifications: string[] = [];
  const finishTask = Promise.withResolvers<void>();
  const agentClients = createTestAgentClients({
    onLaunchContext: (context) => {
      if (context?.agentId && context.paseoTools) catalogs.set(context.agentId, context.paseoTools);
    },
    onStartTurn: (prompt) => {
      if (String(prompt).includes('kind="agent-notification"')) notifications.push(String(prompt));
    },
  });
  agentClients.codex!.capabilities.supportsNativePaseoTools = true;
  const origin = await createTestPaseoDaemon({ agentClients });
  let originClosed = false;
  onTestFinished(() => (originClosed ? undefined : origin.close()));
  const remote = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      beforeTurnComplete: () => finishTask.promise,
    }),
  });
  const caller = new DaemonClient({ url: `ws://127.0.0.1:${origin.port}/ws` });
  const recipient = new DaemonClient({ url: `ws://127.0.0.1:${remote.port}/ws` });
  try {
    await caller.connect();
    await recipient.connect();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    await caller.addHost({ connection: `127.0.0.1:${remote.port}` });
    await expect.poll(async () => (await caller.listHosts()).hosts[0]?.status).toBe("online");
    const parent = await caller.createAgent({ provider: "codex", cwd: origin.paseoHome });
    const parentAddress = { agentId: parent.id, serverId: origin.daemon.getServerId() };
    const remoteId = remote.daemon.getServerId();
    const child = await recipient.createAgent({
      provider: "codex",
      cwd: remote.paseoHome,
      labels: parentAddressLabels(parentAddress),
    });
    const peer = await recipient.createAgent({
      provider: "codex",
      cwd: remote.paseoHome,
      labels: parentAddressLabels({ ...parentAddress, serverId: remoteId }),
    });

    const catalog = catalogs.get(parent.id);
    if (!catalog) throw new Error("Provider launch did not receive the caller's tool catalog");
    const send = (agentId: string, notifyOnFinish?: boolean) =>
      catalog.executeTool("send_agent_prompt", {
        agentId,
        serverId: remoteId,
        prompt: "Remote task",
        ...(notifyOnFinish !== undefined ? { notifyOnFinish } : {}),
      });
    expect((await send(child.id)).structuredContent).toMatchObject({
      deliveryStatus: "queued",
      guidance: expect.stringContaining("You will get notified"),
    });
    expect((await send(peer.id)).structuredContent).toMatchObject({
      deliveryStatus: "queued",
      guidance: expect.stringContaining("Observe completion"),
    });
    expect((await send(peer.id, true)).structuredContent).toMatchObject({
      deliveryStatus: "queued",
      guidance: expect.stringContaining("You will get notified"),
    });
    expect((await send(child.id, false)).structuredContent).toMatchObject({
      deliveryStatus: "queued",
      guidance: expect.stringContaining("Observe completion"),
    });

    const records = JSON.parse(
      await readFile(join(origin.paseoHome, "finish-subscriptions.json"), "utf8"),
    );
    expect(records).toEqual([
      expect.objectContaining({
        callerAgentId: parent.id,
        childAgentId: child.id,
        serverId: remoteId,
        requireParentOwnership: true,
      }),
      expect.objectContaining({
        callerAgentId: parent.id,
        childAgentId: peer.id,
        serverId: remoteId,
        requireParentOwnership: false,
      }),
    ]);
    finishTask.resolve();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect.poll(async () => (await caller.listAgentQueue(parent.id)).items).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect.poll(() => notifications.join("\n"), { timeout: 10_000 }).toContain(child.id);
    await expect.poll(() => notifications.join("\n"), { timeout: 10_000 }).toContain(peer.id);
  } finally {
    vi.useRealTimers();
    finishTask.resolve();
    await Promise.all([caller.close(), recipient.close()]);
    await Promise.all([origin.close(), remote.close()]);
    originClosed = true;
  }
}, 30_000);

function createFixtureCli(daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>>) {
  // Explicit environment allowlist. No inherited agent identity, secrets or daemon address.
  const env = {
    PATH: process.env.PATH,
    HOME: daemon.paseoHome,
    PASEO_HOME: daemon.paseoHome,
  };
  return async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--conditions=source",
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
        "--host",
        `127.0.0.1:${daemon.port}`,
        ...args,
        "--json",
      ],
      { env, cwd: daemon.workDir, timeout: 12_000 },
    );
    return JSON.parse(stdout);
  };
}

async function startCliControlFixture(assistantResponse?: string) {
  const mock = new MockLoadTestAgentClient();
  const openMockSession = mock.createSession.bind(mock);
  const prompts: AgentPromptInput[] = [];
  const permissionResponses: { id: string; response: AgentPermissionResponse }[] = [];
  const switchedPrompt = Promise.withResolvers<AgentPromptInput>();
  const providerTasks = new Set<string>();
  const stoppedTasks: string[] = [];
  const listeners = new Set<(event: AgentStreamEvent) => void>();
  const publishTasks = () => {
    const event: AgentStreamEvent = {
      type: "background_work",
      provider: "mock",
      items: [...providerTasks].map((id) => ({
        id,
        kind: "shell",
        description: id,
        canStop: true,
      })),
    };
    for (const listener of listeners) listener(event);
  };
  const setProviderTasks = (...ids: string[]) => {
    for (const id of ids) providerTasks.add(id);
    publishTasks();
  };
  vi.spyOn(mock, "createSession").mockImplementation(async (...args) => {
    const session = await openMockSession(...args);
    const subscribe = session.subscribe.bind(session);
    vi.spyOn(session, "subscribe").mockImplementation((listener) => {
      const unsubscribe = subscribe(listener);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        unsubscribe();
      };
    });
    session.stopBackgroundWork = async (id) => {
      if (!providerTasks.delete(id)) throw new Error("Unknown fixture task");
      stoppedTasks.push(id);
      publishTasks();
    };
    const startTurn = session.startTurn?.bind(session);
    if (startTurn) {
      vi.spyOn(session, "startTurn").mockImplementation((prompt, options) => {
        prompts.push(prompt);
        return startTurn(prompt, options);
      });
    }
    const respond = session.respondToPermission.bind(session);
    vi.spyOn(session, "respondToPermission").mockImplementation((id, response) => {
      permissionResponses.push({ id, response });
      return respond(id, response);
    });
    return session;
  });
  const clients = createTestAgentClients();
  const openCodexSession = clients.codex!.createSession.bind(clients.codex!);
  clients.codex!.createSession = async (...args) => {
    const session = await openCodexSession(...args);
    const start = session.startTurn!.bind(session);
    session.startTurn = (prompt, options) => {
      switchedPrompt.resolve(prompt);
      // The handoff includes these synthetic tool logs as history. The target
      // replies to the new prompt instead of interpreting old logs as commands.
      return start("state saved", options);
    };
    return session;
  };
  const daemon = await createTestPaseoDaemon({
    isDev: true,
    agentToolsEnabled: false,
    agentClients: { ...clients, mock },
  });
  const endpoint = "127.0.0.1:" + daemon.port;
  const client = new DaemonClient({ url: "ws://" + endpoint + "/ws" });
  onTestFinished(async () => {
    await client.close();
    await daemon.close();
  });
  await client.connect();
  const cli = createFixtureCli(daemon);
  const agent = await client.createAgent({
    provider: "mock",
    cwd: daemon.workDir,
    ...(assistantResponse === undefined
      ? {}
      : { providerOptions: { mockAssistantResponse: assistantResponse } }),
  });
  const send = (text: string, ...options: string[]) =>
    cli("send", agent.id, text, "--no-wait", ...options);
  const wait = () => client.waitForFinish(agent.id, 10_000);
  return {
    daemon,
    client,
    agent,
    cli,
    send,
    wait,
    prompts,
    permissionResponses,
    switchedPrompt,
    setProviderTasks,
    stoppedTasks,
  };
}

test("real CLI controls a held queue, steers, stops individual work, and switches the same chat", async () => {
  const { client, daemon, agent, cli, send, switchedPrompt, setProviderTasks, stoppedTasks } =
    await startCliControlFixture();
  await send("hold a running shell tool call for 60000ms");
  await expect
    .poll(async () => (await client.fetchAgent({ agentId: agent.id }))?.agent.status)
    .toBe("running");

  await expect(send("steer the fixture", "--behavior", "steer")).resolves.toMatchObject({
    disposition: "steered",
  });
  await expect(
    send("edit original", "--behavior", "queue", "--attach", "text:keep me"),
  ).resolves.toMatchObject({ status: "queued" });
  let queue = await cli("agent", "queue", "ls", agent.id);
  expect(queue.items).toMatchObject([{ text: "edit original" }]);
  const withdrawnId = queue.items[0].id;
  const withdrawn = await cli("agent", "queue", "withdraw", agent.id, withdrawnId);
  expect(withdrawn).toMatchObject({
    withdrawn: true,
    item: { id: withdrawnId, text: "edit original" },
  });
  expect(JSON.stringify(withdrawn.item.attachments)).toContain("keep me");
  await expect(cli("agent", "queue", "withdraw", agent.id, withdrawnId)).rejects.toMatchObject({
    code: 1,
  });

  await send("hold a running shell tool call for 60000ms", "--behavior", "queue");
  queue = await cli("agent", "queue", "ls", agent.id);
  expect(queue.items).toHaveLength(1);
  await expect(
    cli("agent", "queue", "promote", agent.id, queue.items[0].id, "--behavior", "interrupt"),
  ).resolves.toMatchObject({ promoted: true });
  expect((await cli("agent", "queue", "ls", agent.id)).items).toEqual([]);

  setProviderTasks("first", "sibling");
  await expect.poll(async () => (await client.listAgentBackgroundWork(agent.id)).length).toBe(2);
  const background = await cli("agent", "background", "ls", agent.id);
  expect(background.items).toHaveLength(2);
  expect(background.items[0]).not.toHaveProperty("stopToken");
  expect(background.items[1]).not.toHaveProperty("stopToken");
  const first = background.items.find(
    (item: { description: string }) => item.description === "first",
  );
  await expect(cli("agent", "background", "stop", agent.id, first.id)).resolves.toMatchObject({
    stopped: true,
  });
  expect(stoppedTasks).toEqual(["first"]);
  expect((await cli("agent", "background", "ls", agent.id)).items).toMatchObject([
    { description: "sibling" },
  ]);
  await expect(cli("agent", "background", "stop", agent.id, first.id)).rejects.toMatchObject({
    code: 1,
  });

  await expect(
    cli("agent", "switch-provider", agent.id, "codex", "queued switch", "--queue"),
  ).resolves.toMatchObject({ status: "queued", agentId: agent.id, provider: "codex" });
  const [queuedSwitch] = (await cli("agent", "queue", "ls", agent.id)).items;
  expect(queuedSwitch).toMatchObject({
    text: "queued switch",
    providerSwitch: { provider: "codex" },
  });
  await expect(cli("agent", "queue", "withdraw", agent.id, queuedSwitch.id)).resolves.toMatchObject(
    { item: { providerSwitch: { provider: "codex" } } },
  );
  expect((await client.fetchAgent({ agentId: agent.id }))?.agent.provider).toBe("mock");
  await expect(cli("agent", "stop", agent.id)).resolves.toMatchObject({ success: true });
  await expect
    .poll(async () => (await client.fetchAgent({ agentId: agent.id }))?.agent.status)
    .toBe("idle");
  const imagePath = join(daemon.workDir, "switch.png");
  await writeFile(
    imagePath,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/oWsAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  await expect(
    cli(
      "agent",
      "switch-provider",
      agent.id,
      "codex",
      "say 'state saved'",
      "--attach",
      "text:attached context",
      "--image",
      imagePath,
    ),
  ).resolves.toMatchObject({ agentId: agent.id, provider: "codex", status: "switched" });
  let switched: string | undefined;
  void switchedPrompt.promise.then((prompt) => (switched = JSON.stringify(prompt)));
  await expect.poll(() => switched).toBeDefined();
  const final = await client.waitForFinish(agent.id, 10_000);
  expect(final.status).toBe("idle");
  expect(final.final).toMatchObject({ id: agent.id, provider: "codex" });
  expect(switched).toContain("state saved");
  expect(switched).toContain("attached context");
  expect(switched).toContain('"mimeType":"image/png"');
}, 60_000);

test("real CLI revises an earlier message, then clears the chat into a fresh one", async () => {
  const assistantResponse = "Revision completed.";
  const { client, daemon, agent, cli, send, wait, prompts } =
    await startCliControlFixture(assistantResponse);
  const image = (name: string) => `emit settled assistant image markdown: ![${name}](${name}.png)`;
  await send(image("first draft"));
  expect((await wait()).status).toBe("idle");
  const { entries } = await client.fetchAgentTimeline(agent.id);
  const target = entries.flatMap(({ item }) =>
    item.type === "user_message" && item.messageId ? [item.messageId] : [],
  )[0];
  if (!target) throw new Error("Expected a prompt to rewind to");

  await expect(
    cli("agent", "rewind", agent.id, "--to", target, "--image", "missing.png"),
  ).rejects.toThrow("need --prompt");
  const revised = await cli(
    "agent",
    "rewind",
    agent.id,
    "--to",
    target,
    "--prompt",
    image("second draft"),
    "--attach",
    "text:revised context",
  );
  expect(revised).toMatchObject({ agentId: agent.id, messageId: target, changed: true });
  await expect.poll(() => JSON.stringify(prompts.at(-1))).toMatch(/second draft.*revised context/);
  await expect.poll(() => daemon.daemon.agentManager.hasInFlightRun(agent.id)).toBe(false);
  const { entries: revisedEntries } = await client.fetchAgentTimeline(agent.id);
  expect(revisedEntries.map(({ item }) => item)).toContainEqual(
    expect.objectContaining({ type: "assistant_message", text: assistantResponse }),
  );
  const history = JSON.stringify(revisedEntries);
  expect(history).toContain("second draft");
  expect(history).not.toContain("first draft");

  const before = (await client.fetchAgent({ agentId: agent.id }))?.agent;
  const cleared = await cli("agent", "clear", agent.id);
  expect(cleared).toMatchObject({
    archivedAgentId: agent.id,
    workspaceId: before?.workspaceId,
    status: "idle",
  });
  const fresh = (await client.fetchAgent({ agentId: cleared.agentId }))?.agent;
  expect(fresh).toMatchObject({
    provider: before?.provider,
    model: before?.model,
    currentModeId: before?.currentModeId,
    workspaceId: before?.workspaceId,
    cwd: daemon.workDir,
  });
  expect(fresh?.archivedAt ?? null).toBeNull();
  expect((await client.fetchAgent({ agentId: agent.id }))?.agent.archivedAt).toBeTruthy();
  expect((await client.fetchAgentTimeline(cleared.agentId)).entries).toEqual([]);

  const nested = join(daemon.workDir, "nested");
  await mkdir(nested);
  const custom = await client.createAgent({
    provider: "mock",
    cwd: daemon.workDir,
    workspaceId: before?.workspaceId,
    runtimeCwd: nested,
    providerOptions: { fixtureOption: "kept" },
  });
  expect(custom).toMatchObject({ cwd: nested, options: { fixtureOption: "kept" } });
  const clearedCustom = await cli("agent", "clear", custom.id);
  expect((await client.fetchAgent({ agentId: clearedCustom.agentId }))?.agent).toMatchObject({
    cwd: nested,
    options: { fixtureOption: "kept" },
  });

  await cli("agent", "clear", cleared.agentId, image("start over"));
  await expect.poll(() => JSON.stringify(prompts.at(-1))).toContain(image("start over"));
}, 60_000);

test("real CLI answers a question and approves one plan by request and action ID", async () => {
  const { agent, cli, send, wait, permissionResponses } = await startCliControlFixture();
  await send("emit synthetic questions");
  expect((await wait()).status).toBe("permission");
  const [question] = await cli("permit", "ls");
  expect(question).toMatchObject({ agentId: agent.id, request: { kind: "question" } });
  expect(question.request.input.questions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        header: "surface",
        options: [{ label: "App" }, { label: "Desktop" }],
      }),
    ]),
  );
  await expect(
    cli(
      "permit",
      "allow",
      agent.id,
      question.id,
      "--input",
      JSON.stringify({
        answers: { surface: "App", rollout: "Behind feature flag", success: "Fixture succeeded" },
      }),
    ),
  ).resolves.toBeDefined();
  expect(permissionResponses).toMatchObject([
    {
      id: question.id,
      response: {
        behavior: "allow",
        updatedInput: {
          answers: { surface: "App", rollout: "Behind feature flag", success: "Fixture succeeded" },
        },
      },
    },
  ]);

  await send("emit synthetic plan approval");
  expect((await wait()).status).toBe("permission");
  const [plan] = await cli("permit", "ls");
  expect(plan).toMatchObject({
    request: {
      kind: "plan",
      actions: expect.arrayContaining([expect.objectContaining({ id: "implement" })]),
    },
  });
  await cli("permit", "allow", agent.id, plan.id, "--selected-action-id", "implement");
  expect(permissionResponses.at(-1)).toMatchObject({
    id: plan.id,
    response: { behavior: "allow", selectedActionId: "implement" },
  });
}, 45_000);

test("real CLI sends attachments and downloads only selected scoped assistant images", async () => {
  const { agent, daemon, client, cli, send, wait, prompts } = await startCliControlFixture();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/oWsAAAAASUVORK5CYII=",
    "base64",
  );
  const source = join(daemon.workDir, "plot (fixture).png");
  const text = join(daemon.workDir, "notes.txt");
  await writeFile(source, png);
  await writeFile(text, "file attachment fixture");
  await send(
    "emit settled assistant image markdown: ![Generated plot](" +
      pathToFileURL(source).href.replace(/\)/g, "%29") +
      ")",
    "--image",
    source,
  );
  expect((await wait()).status).toBe("idle");
  const original = (await cli("agent", "images", "ls", agent.id)).images;
  expect(original).toMatchObject([{ kind: "workspace" }]);

  await send(
    "emit synthetic plan approval for attachment input",
    "--attach",
    "file:" + text,
    "--attach",
    "text:pasted fixture",
  );
  expect((await wait()).status).toBe("permission");
  const prompt = prompts.at(-1);
  if (!Array.isArray(prompt)) throw new Error("Expected a structured prompt");
  const file = prompt.find((block) => block.type === "uploaded_file");
  if (!file) throw new Error("Expected an uploaded file attachment");
  expect(file).toMatchObject({ fileName: "notes.txt", mimeType: "text/plain" });
  expect(await readFile(file.path, "utf8")).toBe("file attachment fixture");
  expect(prompt).toContainEqual({ type: "text", mimeType: "text/plain", text: "pasted fixture" });
  const [request] = await cli("permit", "ls");
  await cli("permit", "allow", agent.id, request.id, "--selected-action-id", "implement");
  expect(prompts[0]).toEqual(
    expect.arrayContaining([
      {
        type: "image",
        mimeType: "image/png",
        data: png.toString("base64"),
        fileName: "plot (fixture).png",
      },
    ]),
  );

  const manager = daemon.daemon.agentManager;
  const outside = join(dirname(daemon.paseoHome), "outside.png");
  await writeFile(outside, png);
  await symlink(outside, join(daemon.workDir, "link.png"), "file");
  await writeFile(join(daemon.workDir, "imposter.png"), "private text");
  await manager.appendTimelineItem(agent.id, {
    type: "assistant_message",
    messageId: "forged",
    text: [
      "![Outside](" + pathToFileURL(outside).href + ")",
      "![Network](https://example.invalid/token.png?secret=fixture)",
      "![Symlink](link.png)",
      "![Imposter](imposter.png)",
    ].join("\n\n"),
  });
  await manager.appendTimelineItem(agent.id, {
    type: "assistant_message",
    messageId: "inline",
    text: "![Inline](data:image/png;base64," + png.toString("base64") + ")",
  });
  const images = (await cli("agent", "images", "ls", agent.id)).images;
  expect(images).toHaveLength(4);
  expect(images.map((image: { kind: string }) => image.kind)).toEqual([
    "workspace",
    "workspace",
    "workspace",
    "inline",
  ]);
  expect(JSON.stringify(images)).not.toMatch(/data:|secret=fixture|outside\.png|link\.png/);

  const download = (id: string, output: string, target = agent.id) =>
    cli("agent", "images", "download", target, id, "--output", output);
  const output = join(daemon.workDir, "retrieved.png");
  await expect(download(original[0].id, output)).resolves.toMatchObject({
    localPath: output,
    size: png.length,
    mimeType: "image/png",
  });
  expect(await readFile(output)).toEqual(png);
  if (process.platform !== "win32") expect((await stat(output)).mode & 0o777).toBe(0o600);
  await expect(download(original[0].id, output)).rejects.toMatchObject({ code: 1 });
  const second = await client.createAgent({ provider: "mock", cwd: daemon.workDir });
  await expect(download(original[0].id, output, second.id)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("IMAGE_NOT_FOUND"),
  });
  for (const image of images.slice(1, 3)) {
    const rejectedOutput = join(daemon.workDir, image.id + ".png");
    await expect(download(image.id, rejectedOutput)).rejects.toMatchObject({ code: 1 });
    await expect(stat(rejectedOutput)).rejects.toMatchObject({ code: "ENOENT" });
  }
  const inline = join(daemon.workDir, "inline.png");
  await expect(download(images[3].id, inline)).resolves.toMatchObject({
    size: png.length,
    mimeType: "image/png",
  });
  expect(await readFile(inline)).toEqual(png);
}, 60_000);

test("real CLI downloads protected provider bytes from an active chat across daemon restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-provider-images-test-"));
  const workDir = join(root, "work");
  const state = join(root, ".paseo");
  await mkdir(workDir);
  vi.stubEnv("PASEO_HOME", state);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  const start = async () => {
    const daemon = await createTestPaseoDaemon({
      isDev: true,
      agentToolsEnabled: false,
      paseoHomeRoot: root,
      workDir,
      cleanup: false,
      agentClients: { mock: new MockLoadTestAgentClient() },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    return {
      client,
      cli: createFixtureCli(daemon),
      async close() {
        await client.close();
        await daemon.close();
      },
    };
  };

  let active = await start();
  try {
    const createImageChat = async () => {
      const agent = await active.client.createAgent({ provider: "mock", cwd: workDir });
      const messageId = randomUUID();
      await active.client.sendMessage(agent.id, "Emit protected provider image fixture", {
        messageId,
      });
      expect((await active.client.waitForFinish(agent.id, 10_000, { messageId })).status).toBe(
        "idle",
      );
      const { images } = await active.cli("agent", "images", "ls", agent.id);
      expect(images).toMatchObject([{ id: expect.any(String), kind: "provider" }]);
      return { id: agent.id, imageId: images[0].id, messageId };
    };

    const retained = await createImageChat();
    const rewound = await createImageChat();
    const privateRoot = join(state, PROTECTED_PROVIDER_IMAGE_DIR);
    const blobs = (await readdir(privateRoot)).filter((name) => name.endsWith(".png"));
    expect(blobs).toHaveLength(1);
    const blob = blobs[0];
    const privatePath = join(privateRoot, blob);
    const reserved = join(state, "remote-workspaces", "wks_0000000000000000");
    await mkdir(reserved, { recursive: true });
    await writeFile(join(reserved, "collision.png"), await readFile(privatePath));
    await expect(active.client.readFile(reserved, "collision.png")).rejects.toThrow(
      "This operation is unavailable in a remote execution workspace.",
    );
    const first = await stat(privatePath);
    const retainedPointer = await readFile(join(privateRoot, retained.imageId + ".ref"), "utf8");
    const rewoundPointer = await readFile(join(privateRoot, rewound.imageId + ".ref"), "utf8");
    expect(rewoundPointer).toBe(retainedPointer);
    expect(blob).toBe(retainedPointer + ".png");
    await expect(active.client.readFile(privateRoot, blob)).rejects.toThrow(
      "Access to Paseo daemon state is not allowed",
    );
    await expect(active.client.readAgentImage(rewound.id, retained.imageId)).rejects.toThrow(
      "Provider image not found in this chat",
    );

    const fork = await active.client.buildAgentForkContext(retained.id);
    expect(fork.attachment?.text).not.toContain(retained.imageId);
    const unrelated = await active.client.createAgent({ provider: "mock", cwd: workDir });
    const forged = `Emit settled assistant image markdown: ![Forged](${pathToFileURL(privatePath).href})`;
    const forgedPrompt = await active.client.sendMessage(unrelated.id, forged);
    await active.client.waitForFinish(unrelated.id, 10_000, { messageId: forgedPrompt.messageId });
    expect((await active.cli("agent", "images", "ls", unrelated.id)).images).toEqual([]);
    await expect(active.client.readAgentImage(unrelated.id, retained.imageId)).rejects.toThrow(
      "Provider image not found in this chat",
    );

    await active.client.rewindAgent(rewound.id, rewound.messageId, "conversation");
    expect((await active.cli("agent", "images", "ls", rewound.id)).images).toEqual([]);
    await expect(active.client.readAgentImage(rewound.id, rewound.imageId)).rejects.toThrow(
      "Provider image not found in this chat",
    );
    await active.client.archiveAgent(retained.id);
    await active.close();
    active = await start();

    expect((await active.cli("agent", "images", "ls", retained.id)).images).toMatchObject([
      { id: retained.imageId, kind: "provider" },
    ]);
    const output = join(workDir, "protected.png");
    const args = ["agent", "images", "download", retained.id, retained.imageId, "--output", output];
    await expect(active.cli(...args)).resolves.toMatchObject({
      size: first.size,
      mimeType: "image/png",
    });
    expect(await readFile(output)).toEqual(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC",
        "base64",
      ),
    );
    await expect(active.cli(...args)).rejects.toMatchObject({ code: 1 });
    const changed = await readFile(output);
    changed[changed.length - 1] ^= 1;
    await writeFile(privatePath, changed);
    await expect(active.client.readAgentImage(retained.id, retained.imageId)).rejects.toThrow(
      "Provider image unavailable",
    );
  } finally {
    await active.close();
  }
}, 60_000);

test("CLI rewind resolves capabilities on the daemon after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-cold-rewind-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const workDir = join(root, "work");
  await mkdir(workDir);
  const file = join(workDir, "keep.txt");
  await writeFile(file, "keep me");
  const agentClients = { ...createTestAgentClients(), mock: new MockLoadTestAgentClient() };
  const start = async () => {
    const daemon = await createTestPaseoDaemon({
      isDev: true,
      agentToolsEnabled: false,
      resumeOnStartup: false,
      paseoHomeRoot: root,
      workDir,
      cleanup: false,
      agentClients,
    });
    onTestFinished(() => daemon.close());
    const url = `ws://127.0.0.1:${daemon.port}/ws`;
    const client = new DaemonClient({ url });
    onTestFinished(() => client.close());
    await client.connect();
    return { daemon, client, url, cli: createFixtureCli(daemon) };
  };
  const first = await start();
  const supported = await first.client.createAgent({
    provider: "mock",
    model: "e2e-fast-stream",
    cwd: workDir,
  });
  const archived = await first.client.createAgent({ provider: "mock", cwd: workDir });
  await first.client.archiveAgent(archived.id);
  const unsupported = await first.client.createAgent({ provider: "codex", cwd: workDir });
  const seed = async (agentId: string) => {
    const messageId = randomUUID();
    await first.client.sendMessage(agentId, "Emit protected provider image fixture", { messageId });
    expect((await first.client.waitForFinish(agentId, 10_000, { messageId })).status).toBe("idle");
    return messageId;
  };
  const [target, unsupportedTarget] = await Promise.all([seed(supported.id), seed(unsupported.id)]);
  const history = { direction: "tail", limit: 0, projection: "canonical" } as const;
  const unsupportedBefore = await first.client.fetchAgentTimeline(unsupported.id, history);
  expect(unsupportedBefore.entries.length).toBeGreaterThan(0);
  await first.client.close();
  await first.daemon.close();

  const restarted = await start();
  const manager = restarted.daemon.daemon.agentManager;
  expect(manager.getAgent(supported.id)).toBeNull();
  expect(manager.getAgent(unsupported.id)).toBeNull();

  const viewer = new DaemonClient({
    url: restarted.url,
    sessionPermissions: ["daemon.read", "workspace.read"],
  });
  onTestFinished(() => viewer.close());
  await viewer.connect();
  await expect(viewer.rewindAgent(supported.id, target, "conversation")).rejects.toThrow(
    "Session is not authorized for agent.rewind.request",
  );
  expect(manager.getAgent(supported.id)).toBeNull();

  await expect(restarted.client.rewindAgent(archived.id, target, "conversation")).rejects.toThrow(
    `Agent is archived: ${archived.id}`,
  );
  expect(manager.getAgent(archived.id)).toBeNull();

  vi.spyOn(agentClients.mock, "resumeSession").mockRejectedValueOnce(
    new Error("Provider resume failed"),
  );
  await expect(restarted.client.rewindAgent(supported.id, target, "conversation")).rejects.toThrow(
    "Provider resume failed",
  );
  expect(manager.getAgent(supported.id)).toBeNull();

  const startTurn = vi.spyOn(MockLoadTestAgentSession.prototype, "startTurn");
  onTestFinished(() => {
    startTurn.mockRestore();
  });
  const revision = await restarted.cli(
    "agent",
    "rewind",
    supported.id,
    "--to",
    target,
    "--prompt",
    "Revised prompt",
    "--attach",
    "file:keep.txt",
  );
  expect(revision.changed).toBe(true);
  expect(
    (
      await restarted.client.waitForFinish(supported.id, 10_000, {
        messageId: revision.clientMessageId,
      })
    ).status,
  ).toBe("idle");
  const prompt = startTurn.mock.lastCall?.[0];
  if (!Array.isArray(prompt)) throw new Error("Expected a structured revision prompt");
  const attachment = prompt.find((block) => block.type === "uploaded_file");
  if (!attachment) throw new Error("Expected the revised message attachment");
  expect(attachment.fileName).toBe("keep.txt");
  expect(await readFile(attachment.path, "utf8")).toBe("keep me");
  expect(manager.getAgent(supported.id)?.session?.capabilities.supportsRewindConversation).toBe(
    true,
  );
  await expect(
    restarted.client.rewindAgent(supported.id, revision.clientMessageId, "conversation"),
  ).resolves.toMatchObject({ ok: true });

  await expect(
    restarted.cli("agent", "rewind", unsupported.id, "--to", unsupportedTarget, "--mode", "both"),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Provider does not support rewinding both"),
  });
  const unsupportedAfter = await restarted.client.fetchAgentTimeline(unsupported.id, history);
  expect(unsupportedAfter.entries).toEqual(unsupportedBefore.entries);
  expect(await readFile(file, "utf8")).toBe("keep me");
}, 60_000);
