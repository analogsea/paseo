import { withinVirtualDeadline } from "../test-utils/virtual-deadline.js";
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import type { SessionOutboundMessage } from "../messages.js";

function tmpCwd(): string {
  return mkdtempSync(path.join(tmpdir(), "daemon-e2e-"));
}

// Use gpt-5.4-mini with low thinking preset for faster test execution
const CODEX_TEST_MODEL = "gpt-5.4-mini";
const CODEX_TEST_THINKING_OPTION_ID = "low";

let ctx: DaemonTestContext;
let messages: SessionOutboundMessage[] = [];
let unsubscribe: (() => void) | null = null;
let heldTurn: ReturnType<typeof Promise.withResolvers<void>>;
let interrupts: number;

beforeEach(async () => {
  heldTurn = Promise.withResolvers<void>();
  interrupts = 0;
  ctx = await createDaemonTestContext({
    agentClients: createTestAgentClients({
      beforeTurnComplete: (prompt) =>
        prompt === "Hold this turn" ? heldTurn.promise : Promise.resolve(),
      onInterrupt: () => {
        interrupts++;
        heldTurn.resolve();
      },
    }),
  });
  messages = [];
  unsubscribe = ctx.client.subscribeRawMessages((message) => {
    messages.push(message);
  });
});

afterEach(async () => {
  unsubscribe?.();
  heldTurn.resolve();
  vi.useRealTimers();
  await ctx.cleanup();
}, 60000);

describe("timestamp behavior", () => {
  test("opening agent without interaction does not update timestamp", async () => {
    const cwd = tmpCwd();

    // Create a Codex agent
    const agent = await ctx.client.createAgent({
      provider: "codex",
      model: CODEX_TEST_MODEL,
      thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
      cwd,
      title: "Timestamp Test Agent",
    });

    expect(agent.id).toBeTruthy();
    expect(agent.status).toBe("idle");

    // Record the initial updatedAt timestamp
    const initialUpdatedAt = agent.updatedAt;
    expect(initialUpdatedAt).toBeTruthy();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(initialUpdatedAt) + 1_500);

    // Clear captured messages before the "click" action
    messages.length = 0;

    // Simulate opening the agent in the UI:
    // fetch timeline window + fetch current agent snapshot.
    await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 200,
    });
    const refreshedResult = await ctx.client.fetchAgent({ agentId: agent.id });

    // Verify agent is still idle
    expect(refreshedResult?.agent.status).toBe("idle");

    // CRITICAL: The timestamp should NOT have changed
    // Just opening/clicking an agent should not update its updatedAt
    expect(refreshedResult?.agent.updatedAt).toBe(initialUpdatedAt);

    // Also clear attention (what happens when opening an agent with notification)
    await ctx.client.clearAgentAttention(agent.id);

    // Get the state again after clearing attention
    await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 200,
    });
    const clearResult = await ctx.client.fetchAgent({ agentId: agent.id });

    // Timestamp should STILL not have changed
    expect(clearResult?.agent.updatedAt).toBe(initialUpdatedAt);

    // Cleanup
    rmSync(cwd, { recursive: true, force: true });
  }, 60000);

  test("sending message DOES update timestamp", async () => {
    const cwd = tmpCwd();

    // Create a Codex agent
    const agent = await ctx.client.createAgent({
      provider: "codex",
      model: CODEX_TEST_MODEL,
      thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
      cwd,
      title: "Timestamp Update Test Agent",
    });

    expect(agent.id).toBeTruthy();
    expect(agent.status).toBe("idle");

    // Record the initial updatedAt timestamp
    const initialUpdatedAt = new Date(agent.updatedAt);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(initialUpdatedAt.getTime() + 1_500);

    // Send a message (this SHOULD update the timestamp)
    await ctx.client.sendMessage(agent.id, "Say 'test' and nothing else");

    // Wait for agent to complete
    const finalState = await ctx.client.waitForFinish(agent.id, 120000);
    expect(finalState.status).toBe("idle");

    // The timestamp SHOULD have been updated (should be later than initial)
    const finalUpdatedAt = new Date(finalState.final?.updatedAt ?? 0);
    expect(finalUpdatedAt.getTime()).toBeGreaterThan(initialUpdatedAt.getTime());

    // Cleanup
    rmSync(cwd, { recursive: true, force: true });
  }, 180000);
});

describe("cancelAgent", () => {
  test("cancels a running agent mid-execution", async () => {
    const cwd = tmpCwd();

    await ctx.client.fetchAgents({
      subscribe: {},
    });

    // Create Codex agent
    const agent = await ctx.client.createAgent({
      provider: "codex",
      model: CODEX_TEST_MODEL,
      thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
      cwd,
      title: "Cancel Test Agent",
    });

    expect(agent.id).toBeTruthy();
    expect(agent.status).toBe("idle");

    // Clear message queue before sending prompt
    messages.length = 0;

    // Send a prompt that triggers a long-running operation
    await ctx.client.sendMessage(agent.id, "Hold this turn");

    // Wait for the agent to begin running (fetch_agent RPC; no agent_update subscription race)
    await ctx.client.waitForAgentUpsert(
      agent.id,
      (snapshot) => snapshot.status === "running",
      30000,
    );

    const afterCancel = await withinVirtualDeadline(3_000, async () => {
      await ctx.client.cancelAgent(agent.id);
      return ctx.client.waitForFinish(agent.id, 10_000);
    });
    expect(["idle", "error"]).toContain(afterCancel.status);
    expect(interrupts).toBe(1);

    // Cleanup
    rmSync(cwd, { recursive: true, force: true });
  }, 60000);
});

function sawAgentMode(agentId: string, mode: string, from: number): boolean {
  return messages
    .slice(from)
    .some(
      (message) =>
        message.type === "agent_update" &&
        message.payload.kind === "upsert" &&
        message.payload.agent.id === agentId &&
        message.payload.agent.currentModeId === mode,
    );
}

describe("setAgentMode", () => {
  test("switches agent mode and persists across messages", async () => {
    const cwd = tmpCwd();

    await ctx.client.fetchAgents({
      subscribe: {},
    });

    // Create a Codex agent in "auto" mode
    const agent = await ctx.client.createAgent({
      provider: "codex",
      model: CODEX_TEST_MODEL,
      thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
      cwd,
      title: "Mode Switch Test Agent",
      modeId: "auto",
    });

    expect(agent.id).toBeTruthy();
    expect(agent.status).toBe("idle");

    expect(agent.currentModeId).toBe("auto");

    // Clear message queue before mode switch
    messages.length = 0;
    const startPosition = messages.length;

    // Switch to "read-only" mode
    await ctx.client.setAgentMode(agent.id, "read-only");

    // Wait for agent_update upsert reflecting the new mode
    await expect
      .poll(() => sawAgentMode(agent.id, "read-only", startPosition), { timeout: 10_000 })
      .toBe(true);

    // Now verify the mode persists: send a message and check the mode is still "read-only"
    messages.length = 0;
    await ctx.client.sendMessage(agent.id, "Say 'hello' and nothing else");

    const finalState = await ctx.client.waitForFinish(agent.id, 120000);

    // Mode should still be "read-only" after the message
    expect(finalState.final?.currentModeId).toBe("read-only");

    // Also verify runtimeInfo has the updated modeId
    expect(finalState.final?.runtimeInfo?.modeId).toBe("read-only");

    // Switch to another mode: "full-access"
    messages.length = 0;
    const position2 = messages.length;

    await ctx.client.setAgentMode(agent.id, "full-access");

    // Wait for agent_update upsert
    await expect
      .poll(() => sawAgentMode(agent.id, "full-access", position2), { timeout: 10_000 })
      .toBe(true);

    // Cleanup
    rmSync(cwd, { recursive: true, force: true });
  }, 30_000);
});

describe("listAgents", () => {
  test("returns current agents and reflects create/delete operations", async () => {
    const cwd1 = tmpCwd();
    const cwd2 = tmpCwd();

    // Initially, there should be no agents (fresh session)
    const initialAgents = await ctx.client.fetchAgents();
    expect(initialAgents.entries).toHaveLength(0);

    // Create first agent
    const agent1 = await ctx.client.createAgent({
      provider: "codex",
      model: CODEX_TEST_MODEL,
      thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
      cwd: cwd1,
      title: "List Test Agent 1",
    });

    expect(agent1.id).toBeTruthy();
    expect(agent1.status).toBe("idle");

    // fetchAgents should now return 1 agent
    const afterFirst = await ctx.client.fetchAgents();
    expect(afterFirst.entries).toHaveLength(1);
    expect(afterFirst.entries[0]?.agent.id).toBe(agent1.id);
    // Title may or may not be set depending on timing
    expect(afterFirst.entries[0]?.agent.cwd).toBe(cwd1);

    // Create second agent
    const agent2 = await ctx.client.createAgent({
      provider: "codex",
      model: CODEX_TEST_MODEL,
      thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
      cwd: cwd2,
      title: "List Test Agent 2",
    });

    expect(agent2.id).toBeTruthy();
    expect(agent2.status).toBe("idle");

    // fetchAgents should now return 2 agents
    const afterSecond = await ctx.client.fetchAgents();
    expect(afterSecond.entries).toHaveLength(2);

    // Verify both agents are present with correct IDs and states
    const ids = afterSecond.entries.map((entry) => entry.agent.id);
    expect(ids).toContain(agent1.id);
    expect(ids).toContain(agent2.id);

    const agent1State = afterSecond.entries.find((entry) => entry.agent.id === agent1.id)?.agent;
    const agent2State = afterSecond.entries.find((entry) => entry.agent.id === agent2.id)?.agent;

    // Title may or may not be set depending on timing
    expect(agent1State?.cwd).toBe(cwd1);
    expect(agent1State?.status).toBe("idle");

    // Title may or may not be set depending on timing
    expect(agent2State?.cwd).toBe(cwd2);
    expect(agent2State?.status).toBe("idle");

    // Delete first agent
    await ctx.client.deleteAgent(agent1.id);

    // fetchAgents should now return only 1 agent
    const afterDelete = await ctx.client.fetchAgents();
    expect(afterDelete.entries).toHaveLength(1);
    expect(afterDelete.entries[0]?.agent.id).toBe(agent2.id);
    expect(afterDelete.entries[0]?.agent.cwd).toBe(cwd2);

    // Verify agent1 is no longer in the list
    const deletedAgent = afterDelete.entries.find((entry) => entry.agent.id === agent1.id);
    expect(deletedAgent).toBeUndefined();

    // Cleanup
    await ctx.client.deleteAgent(agent2.id);
    rmSync(cwd1, { recursive: true, force: true });
    rmSync(cwd2, { recursive: true, force: true });
  }, 60000); // 1 minute timeout
});
