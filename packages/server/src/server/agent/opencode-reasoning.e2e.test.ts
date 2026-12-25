import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import type { AgentStreamEventPayload } from "../messages.js";

describe("OpenCode reasoning events (e2e)", () => {
  let ctx: DaemonTestContext;
  let agentCwd: string;

  beforeEach(async () => {
    ctx = await createDaemonTestContext();
    agentCwd = await mkdtemp(path.join(os.tmpdir(), "opencode-reasoning-test-"));
  });

  afterEach(async () => {
    await ctx.cleanup();
    await rm(agentCwd, { recursive: true, force: true });
  }, 60_000);

  test("delivers a provider's reasoning events through the daemon once each", async () => {
    const allEvents: Array<{
      event: AgentStreamEventPayload;
      timestamp: string;
    }> = [];

    // Subscribe to all events
    ctx.client.on((event) => {
      if (event.type === "agent_stream") {
        allEvents.push({
          event: event.event,
          timestamp: event.timestamp,
        });
      }
    });

    // Create agent with gpt-5 nano model
    const agent = await ctx.client.createAgent({
      provider: "opencode",
      cwd: agentCwd,
      model: "opencode/gpt-5-nano",
      title: "reasoning-test",
    });

    expect(agent.id).toBeTruthy();

    await ctx.client.subscribeAgentTimeline(agent.id, () => {}).ready;

    // Send a message that should trigger reasoning
    await ctx.client.sendMessage(agent.id, "What is 2+2? Think step by step.");

    // Wait for agent to complete
    const finalState = await ctx.client.waitForFinish(agent.id, 120_000);

    expect(finalState.status).toBe("idle");
    const reasoning = allEvents.flatMap(({ event }) =>
      event.type === "timeline" && event.item.type === "reasoning" ? [event.item.text] : [],
    );
    expect(reasoning).toEqual(["Two and two make four."]);

    // Delete the agent
    await ctx.client.deleteAgent(agent.id);
  }, 180_000);
});
