import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PARENT_AGENT_ID_LABEL, parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { expect, test } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import type { PaseoToolCatalog } from "../agent/tools/types.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

// The deterministic Codex provider cannot steer, so a steer is held like a queued message, and a
// prompt mentioning sleep runs a 250 ms shell call. A blocking send must report the turn its own
// message ran in, not the turn it was held behind.
test("waiting on a held send follows the message it sent", async () => {
  const daemon = await createTestPaseoDaemon();
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    const agent = await client.createAgent({
      provider: "codex",
      cwd: daemon.paseoHome,
      title: "Held send",
      modeId: "full-access",
    });
    const caller = await client.createAgent({ provider: "codex", cwd: daemon.paseoHome });
    for (const behavior of ["steer", "queue"] as const) {
      await client.sendMessage(agent.id, "run sleep in the shell");
      const messageId = randomUUID();
      const dispatch = await client.sendAgentMessage(
        agent.id,
        "run sleep in the shell, then say 'state saved'",
        {
          activeTurnBehavior: behavior,
          ...(behavior === "queue" ? { sourceAgentId: caller.id } : {}),
          messageId,
        },
      );
      if (behavior === "queue") expect(dispatch.deliveryStatus).toBe("queued");
      else expect(dispatch.disposition).toBeUndefined();
      const state = await client.waitForFinish(agent.id, 20_000, { messageId });
      expect(state.status).toBe("idle");
      expect(state.lastMessage).toContain("state saved");
    }
  } finally {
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
    expect(await notification.promise).toContain("state saved");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatch(/Checkpoint context[\s\S]*state saved/);
  } finally {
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
    expect(await failureNotice.promise).toContain("Mode change failed in provider");
  } finally {
    await client.close();
    await daemon.close();
  }
}, 20_000);

test("omitted finish notifications only subscribe the recipient's parent", async () => {
  const notifications: string[] = [];
  const finishTask = Promise.withResolvers<void>();
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      onStartTurn: (prompt) => {
        if (String(prompt).includes('kind="agent-notification"'))
          notifications.push(String(prompt));
      },
      beforeTurnComplete: async (prompt) => {
        if (String(prompt).includes("Delegated task")) await finishTask.promise;
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    const create = (title: string, labels?: Record<string, string>) =>
      client.createAgent({ provider: "codex", cwd: daemon.paseoHome, title, labels });
    const parent = await create("Parent");
    const child = await create("Child", { [PARENT_AGENT_ID_LABEL]: parent.id });
    const detached = await create("Detached");
    const before = await client.sendAgentMessage(child.id, "Delegated task", {
      sourceAgentId: parent.id,
    });
    expect(before).toMatchObject({ deliveryStatus: "queued", notifyOnFinish: true });

    const report = await client.sendAgentMessage(parent.id, "Child status report", {
      sourceAgentId: child.id,
    });
    expect(report.notifyOnFinish).toBeUndefined();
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
    finishTask.resolve();
    await expect.poll(() => notifications, { timeout: 10_000 }).toHaveLength(1);
    expect(notifications[0]).toContain(`source-agent-id="${child.id}"`);
  } finally {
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
    await expect.poll(() => notifications.join("\n"), { timeout: 10_000 }).toContain(child.id);
    await expect.poll(() => notifications.join("\n"), { timeout: 10_000 }).toContain(peer.id);
  } finally {
    finishTask.resolve();
    await Promise.all([caller.close(), recipient.close()]);
    await Promise.all([origin.close(), remote.close()]);
  }
}, 30_000);
