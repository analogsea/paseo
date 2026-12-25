import { test, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import { DaemonClient } from "../test-utils/index.js";
import { createMessageCollector, type MessageCollector } from "../test-utils/message-collector.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { getFullAccessConfig } from "./agent-configs.js";

function tmpCwd(): string {
  return mkdtempSync(path.join(tmpdir(), "wait-for-idle-e2e-"));
}

/**
 * Tests for waitForFinish edge cases.
 * Uses haiku for speed. Allow higher timeouts in CI / congested environments.
 */
let ctx: DaemonTestContext;
let collector: MessageCollector;

beforeEach(async () => {
  ctx = await createDaemonTestContext();
  collector = createMessageCollector(ctx.client);
});

afterEach(async () => {
  collector.unsubscribe();
  await ctx.cleanup();
}, 30000);

test("waitForFinish immediately after sendMessage", async () => {
  const cwd = tmpCwd();

  const agent = await ctx.client.createAgent({
    provider: "claude",
    model: "haiku",
    cwd,
    title: "Immediate Wait Test",
    modeId: "bypassPermissions",
  });

  // This was the original bug: waitForFinish returned old idle states
  collector.clear();
  await ctx.client.sendMessage(agent.id, "Say 'hello'");
  const state = await ctx.client.waitForFinish(agent.id, 30000);

  expect(state.status).toBe("idle");

  await ctx.client.deleteAgent(agent.id);
  rmSync(cwd, { recursive: true, force: true });
}, 45000);

test("rapid fire messages then single wait", async () => {
  const cwd = tmpCwd();

  const agent = await ctx.client.createAgent({
    provider: "claude",
    model: "haiku",
    cwd,
    title: "Rapid Fire Test",
    modeId: "bypassPermissions",
  });

  await ctx.client.subscribeAgentTimeline(agent.id, () => {}).ready;

  // Send 3 messages without waiting - tests that waitForFinish
  // finds the idle AFTER the last running state
  collector.clear();
  await ctx.client.sendMessage(agent.id, "Say 'one'");
  await ctx.client.sendMessage(agent.id, "Say 'two'");
  await ctx.client.sendMessage(agent.id, "Say 'three'");

  const state = await ctx.client.waitForFinish(agent.id, 30000);
  expect(state.status).toBe("idle");

  // Verify all 3 messages were recorded
  const userMessages = collector.messages.filter(
    (m) =>
      m.type === "agent_stream" &&
      m.payload.agentId === agent.id &&
      m.payload.event.type === "timeline" &&
      m.payload.event.item.type === "user_message",
  );
  expect(userMessages.length).toBe(3);

  await ctx.client.deleteAgent(agent.id);
  rmSync(cwd, { recursive: true, force: true });
}, 45000);

test("two agents: waitForFinish filters by agent", async () => {
  const cwd1 = tmpCwd();
  const cwd2 = tmpCwd();

  const agent1 = await ctx.client.createAgent({
    provider: "claude",
    model: "haiku",
    cwd: cwd1,
    title: "Agent 1",
    modeId: "bypassPermissions",
  });

  const agent2 = await ctx.client.createAgent({
    provider: "claude",
    model: "haiku",
    cwd: cwd2,
    title: "Agent 2",
    modeId: "bypassPermissions",
  });

  // Start both agents
  collector.clear();
  await ctx.client.sendMessage(agent1.id, "Say 'agent one'");
  await ctx.client.sendMessage(agent2.id, "Say 'agent two'");

  // Wait for each - should not be confused by the other's state
  const state2 = await ctx.client.waitForFinish(agent2.id, 30000);
  expect(state2.status).toBe("idle");
  expect(state2.final?.id).toBe(agent2.id);

  const state1 = await ctx.client.waitForFinish(agent1.id, 30000);
  expect(state1.status).toBe("idle");
  expect(state1.final?.id).toBe(agent1.id);

  await ctx.client.deleteAgent(agent1.id);
  await ctx.client.deleteAgent(agent2.id);
  rmSync(cwd1, { recursive: true, force: true });
  rmSync(cwd2, { recursive: true, force: true });
}, 60000);

test("waitForFinish resolves first idle edge even if a new run starts immediately after", async () => {
  const cwd = tmpCwd();
  const secondary = new DaemonClient({ url: `ws://127.0.0.1:${ctx.daemon.port}/ws` });

  await secondary.connect();
  await secondary.fetchAgents({ subscribe: {} });

  const agent = await ctx.client.createAgent({
    provider: "codex",
    cwd,
    title: "Idle Edge Coherence",
    modeId: "bypassPermissions",
  });

  let sawRunning = false;
  let spawnedSecondRun = false;
  let secondRunDrain: Promise<void> | null = null;
  const unsubscribe = ctx.daemon.daemon.agentManager.subscribe(
    (event) => {
      if (event.type !== "agent_state" || event.agent.id !== agent.id) {
        return;
      }
      if (event.agent.lifecycle === "running") {
        sawRunning = true;
        return;
      }
      if (event.agent.lifecycle !== "idle" || !sawRunning || spawnedSecondRun) {
        return;
      }

      spawnedSecondRun = true;
      secondRunDrain = (async () => {
        await secondary.sendMessage(agent.id, "Reply with exactly: done.");
        await secondary.waitForFinish(agent.id, 5_000);
      })();
    },
    { agentId: agent.id, replayState: false },
  );

  try {
    await ctx.client.sendMessage(agent.id, "Reply with exactly: first");
    const state = await ctx.client.waitForFinish(agent.id, 30000);

    expect(spawnedSecondRun).toBe(true);
    expect(state.status).toBe("idle");
    expect(state.final?.status === "idle" || state.final?.status === "running").toBe(true);
    expect(state.error).toBeNull();
  } finally {
    unsubscribe();
    await secondRunDrain;
    await secondary.close();
    await ctx.client.deleteAgent(agent.id);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 60000);

test("waitForFinish stays blocked when sendMessage transactionally replaces a running turn", async () => {
  await ctx.cleanup();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const firstPrompt = "Respond with exactly: first";
  const secondPrompt = "Respond with exactly: second";
  ctx = await createDaemonTestContext({
    agentClients: createTestAgentClients({
      beforeTurnComplete: (prompt) => (prompt === firstPrompt ? first.promise : second.promise),
      onInterrupt: () => first.resolve(),
      onStartTurn: (prompt) => {
        if (prompt === secondPrompt) secondStarted.resolve();
      },
    }),
  });
  const cwd = tmpCwd();
  const secondary = new DaemonClient({ url: `ws://127.0.0.1:${ctx.daemon.port}/ws` });

  const agent = await ctx.client.createAgent({
    ...getFullAccessConfig("codex"),
    cwd,
    title: "Transactional Replacement Wait",
  });

  try {
    await secondary.connect();
    await secondary.fetchAgents({ subscribe: {} });

    await ctx.client.sendMessage(agent.id, firstPrompt);
    const firstRunning = await ctx.client.waitForAgentUpsert(
      agent.id,
      (snapshot) => snapshot.status === "running",
      5_000,
    );

    const waiting = vi.spyOn(ctx.daemon.daemon.agentManager, "waitForAgentEvent");
    let settled = false;
    const waitPromise = ctx.client.waitForFinish(agent.id, 5_000).then((result) => {
      settled = true;
      return result;
    });
    void waitPromise.catch(() => {});
    try {
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(agent.id, expect.anything()), {
        timeout: 5_000,
      });
    } finally {
      waiting.mockRestore();
    }

    const replacementStatuses: string[] = [];
    const unsubscribe = ctx.client.on("agent_update", ({ payload }) => {
      if (payload.kind === "upsert" && payload.agent.id === agent.id) {
        replacementStatuses.push(payload.agent.status);
      }
    });
    try {
      await secondary.sendMessage(agent.id, secondPrompt);
      await secondStarted.promise;
      await ctx.client.waitForAgentUpsert(
        agent.id,
        (snapshot) =>
          snapshot.status === "running" &&
          Boolean(
            snapshot.activeTurn && snapshot.activeTurn.turnId !== firstRunning.activeTurn?.turnId,
          ),
        5_000,
      );
      expect(replacementStatuses).not.toContain("idle");
      expect(settled).toBe(false);
    } finally {
      unsubscribe();
    }

    second.resolve();
    const finalState = await waitPromise;
    expect(finalState.status).toBe("idle");
    expect(finalState.lastMessage).toContain("second");
  } finally {
    first.resolve();
    second.resolve();
    await secondary.close();
    await ctx.client.deleteAgent(agent.id);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);
