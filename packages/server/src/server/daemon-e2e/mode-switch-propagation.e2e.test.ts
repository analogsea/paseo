import { describe, test, expect, beforeAll, afterAll, vi } from "vitest";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import type { SessionOutboundMessage } from "../messages.js";

type AgentUpdateMessage = Extract<SessionOutboundMessage, { type: "agent_update" }>;
type AgentUpdatePayload = AgentUpdateMessage["payload"];
type AgentUpsertPayload = Extract<AgentUpdatePayload, { kind: "upsert" }>;

function collectAgentUpdates(client: DaemonClient): {
  updates: AgentUpdatePayload[];
  unsub: () => void;
} {
  const updates: AgentUpdatePayload[] = [];
  const unsub = client.on("agent_update", (message) => {
    if (message.type === "agent_update") {
      updates.push(message.payload);
    }
  });
  return { updates, unsub };
}

function lastUpsertFor(
  updates: AgentUpdatePayload[],
  agentId: string,
): AgentUpsertPayload | undefined {
  return updates.findLast(
    (u): u is AgentUpsertPayload => u.kind === "upsert" && u.agent.id === agentId,
  );
}

async function waitForMode(updates: AgentUpdatePayload[], agentId: string, modeId: string) {
  await vi.waitFor(
    () => expect(lastUpsertFor(updates, agentId)?.agent.currentModeId).toBe(modeId),
    { timeout: 10_000 },
  );
}

describe("mode-switch update propagation", () => {
  let ctx: DaemonTestContext;

  beforeAll(async () => {
    ctx = await createDaemonTestContext();
  }, 30000);

  afterAll(async () => {
    if (ctx) await ctx.cleanup();
  }, 30000);

  test("agent_update event arrives with updated currentModeId after setAgentMode", async () => {
    const { updates, unsub } = collectAgentUpdates(ctx.client);

    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd: "/tmp",
      modeId: "default",
    });
    expect(agent.currentModeId).toBe("default");

    await ctx.client.setAgentMode(agent.id, "bypassPermissions");
    await waitForMode(updates, agent.id, "bypassPermissions");
    unsub();
  });

  test("updatedAt is bumped when mode changes", async () => {
    const { updates, unsub } = collectAgentUpdates(ctx.client);

    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd: "/tmp",
      modeId: "default",
    });

    await waitForMode(updates, agent.id, "default");

    const updatedAtBefore = lastUpsertFor(updates, agent.id)?.agent.updatedAt;

    await ctx.client.setAgentMode(agent.id, "bypassPermissions");
    await waitForMode(updates, agent.id, "bypassPermissions");

    const updatedAtAfter = lastUpsertFor(updates, agent.id)?.agent.updatedAt;

    expect(updatedAtBefore).toBeTruthy();
    expect(updatedAtAfter).toBeTruthy();
    expect(updatedAtAfter).not.toBe(updatedAtBefore);

    unsub();
  });

  test("mode switch is visible in second client bootstrap snapshot", async () => {
    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd: "/tmp",
      modeId: "default",
    });
    await ctx.client.setAgentMode(agent.id, "plan");

    const client2 = new DaemonClient({
      url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    });
    await client2.connect();

    const bootstrapResult = await client2.fetchAgents({
      subscribe: {},
    });

    const found = bootstrapResult.entries.find((e) => e.agent.id === agent.id);
    expect(found?.agent.currentModeId).toBe("plan");

    const { updates: client2Updates, unsub } = collectAgentUpdates(client2);

    await ctx.client.setAgentMode(agent.id, "acceptEdits");
    await waitForMode(client2Updates, agent.id, "acceptEdits");

    unsub();
    await client2.close();
  });

  test("rapid mode switches settle to the final value", async () => {
    const { updates, unsub } = collectAgentUpdates(ctx.client);

    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd: "/tmp",
      modeId: "default",
    });

    await ctx.client.setAgentMode(agent.id, "bypassPermissions");
    await ctx.client.setAgentMode(agent.id, "plan");
    await ctx.client.setAgentMode(agent.id, "acceptEdits");

    await waitForMode(updates, agent.id, "acceptEdits");
    // The snapshot is read after every switch; nothing older may arrive before the reply.
    const settled = await ctx.client.fetchAgent(agent.id);
    expect(settled?.agent.currentModeId).toBe("acceptEdits");
    expect(lastUpsertFor(updates, agent.id)?.agent.currentModeId).toBe("acceptEdits");

    unsub();
  });

  test("mode switch immediately after creation reflects correct mode", async () => {
    const { updates, unsub } = collectAgentUpdates(ctx.client);

    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd: "/tmp",
      modeId: "default",
    });
    await ctx.client.setAgentMode(agent.id, "bypassPermissions");

    await waitForMode(updates, agent.id, "bypassPermissions");

    unsub();
  });
});
