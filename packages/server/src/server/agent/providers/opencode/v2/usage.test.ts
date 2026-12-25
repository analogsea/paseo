import type { ModelInfo, TokenUsageInfo } from "@opencode/client";
import { describe, expect, test } from "vitest";
import { OpenCodeV2AgentClient } from "./agent.js";
import { V2Harness } from "../test-utils/v2-harness.js";
import { createTestLogger } from "../../../../../test-utils/test-logger.js";
import type { AgentUsage } from "../../../agent-sdk-types.js";

function model(context: number): ModelInfo {
  return {
    id: "model",
    modelID: "model",
    providerID: "test",
    name: "Model",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
    time: { released: 1 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context, output: 10_000 },
  };
}

function stepEnded(harness: V2Harness, id: string, tokens: TokenUsageInfo) {
  harness.push({
    id,
    created: 2,
    type: "session.step.ended",
    durable: { aggregateID: "session", seq: 1, version: 1 },
    data: {
      sessionID: "session",
      assistantMessageID: "answer",
      finish: "tool-calls",
      cost: 0.1,
      tokens,
    },
  });
}

describe("OpenCode v2 context usage", () => {
  test("reports each step's context against the model limit, in step order", async () => {
    const harness = new V2Harness();
    harness.info.model = { providerID: "test", id: "model" };
    harness.info.tokens = {
      input: 900,
      output: 90,
      reasoning: 0,
      cache: { read: 40, write: 0 },
    };
    harness.info.cost = 0.5;
    const firstLookup = Promise.withResolvers<void>();
    const releaseFirstLookup = Promise.withResolvers<void>();
    let lookups = 0;
    harness.api.model.list = async (input) => {
      if (++lookups === 1) {
        firstLookup.resolve();
        await releaseFirstLookup.promise;
      }
      return {
        location: { directory: input.location.directory },
        data: [model(200_000)],
      };
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
    });
    const usage: AgentUsage[] = [];
    const reported = Promise.withResolvers<void>();
    session.subscribe((event) => {
      if (event.type !== "usage_updated") return;
      usage.push(event.usage);
      if (usage.length === 2) reported.resolve();
    });
    try {
      stepEnded(harness, "step-1", {
        input: 100,
        output: 10,
        reasoning: 5,
        cache: { read: 1_000, write: 20 },
      });
      stepEnded(harness, "step-2", {
        input: 300,
        output: 10,
        reasoning: 5,
        cache: { read: 1_000, write: 20 },
      });
      await firstLookup.promise;
      releaseFirstLookup.resolve();
      await reported.promise;
      expect(usage).toHaveLength(2);
      expect(lookups).toBe(1);
      expect(usage.map((entry) => entry.contextWindowUsedTokens)).toEqual([1_135, 1_335]);
      expect(usage[1]).toEqual({
        inputTokens: 900,
        outputTokens: 90,
        cachedInputTokens: 40,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalCostUsd: 0.5,
        contextWindowUsedTokens: 1_335,
        contextWindowMaxTokens: 200_000,
      });
    } finally {
      releaseFirstLookup.resolve();
      await session.close();
    }
  });
});
