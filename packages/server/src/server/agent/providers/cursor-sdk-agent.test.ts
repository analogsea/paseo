import { mkdtempSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BroadcastChannel } from "node:worker_threads";
import type {
  InteractionUpdate,
  RunResult,
  SDKMessage,
  SDKModel,
  SDKUserMessage,
  SendOptions,
} from "@cursor/sdk";
import { AgentTimelineItemPayloadSchema } from "@getpaseo/protocol/messages";
import { buildToolCallDisplayModel } from "@getpaseo/protocol/tool-call-display";
import { afterEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import { createDaemonTestContext } from "../../test-utils/daemon-test-context.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import { openOwnedCursorExecution } from "../execution-owner/cursor-owned-execution.js";
import { supportsExecutionOwner } from "../execution-owner/execution-owner.js";
import { hasHeldMessages } from "../held-messages.js";
import { startAgentRun } from "../agent-prompt.js";
import { AgentManager } from "../agent-manager.js";
import { runProviderRefreshWithDeadline } from "../provider-refresh-deadline.js";
import type {
  AgentSessionConfig,
  AgentStreamEvent,
  AgentTimelineItem,
} from "../agent-sdk-types.js";
import { CursorQuestions } from "./cursor-sdk-questions.js";
import * as maintenance from "./cursor-sdk-maintenance.js";
import { CursorTurnJournal, type CursorHistoryTurn } from "./cursor-sdk-turn-journal.js";
import {
  clearUnusedCursorReservation,
  CursorSdkAgentClient,
  type CursorSdkClientOptions,
} from "./cursor-sdk-agent.js";
import {
  CursorSdkAvailabilityError,
  listCursorSdkModels as listCursorModels,
} from "./cursor-sdk-availability.js";

vi.mock("../execution-owner/execution-owner.js", async (load) => ({
  ...(await load<typeof import("../execution-owner/execution-owner.js")>()),
  supportsExecutionOwner: vi.fn(async () => false),
}));
vi.mock("../execution-owner/cursor-owned-execution.js", () => ({
  openOwnedCursorExecution: vi.fn(),
}));

const assertMockLaunchAvailable = () => {};

const provider = "cursor-sdk";
const emptyCostFetcher = { fetchWindow: async () => ({ events: [], complete: true }) };
const agentId = "agent-test";
const runId = "run-test";
const eventIds = { agent_id: agentId, run_id: runId };
const model: SDKModel = {
  id: "model",
  displayName: "Cursor Test Model",
  parameters: [
    {
      id: "reasoning",
      displayName: "Reasoning",
      values: [{ value: "low" }, { value: "high", displayName: "High" }],
    },
  ],
  variants: [{ params: [{ id: "reasoning", value: "low" }], displayName: "Low", isDefault: true }],
};

function makeRun(messages: SDKMessage[], result: RunResult, createdAt = Date.UTC(2026, 10, 21)) {
  return {
    id: result.id,
    createdAt,
    status: result.status,
    supports: () => true,
    stream: async function* () {
      yield* messages;
    },
    wait: vi.fn(async () => result),
    cancel: vi.fn(async () => {}),
  };
}

const stores: string[] = [];
// These tests seed and inspect the JSONL tables directly; cursor-sdk-store.test.ts covers SQLite.
const jsonlStore: CursorSdkClientOptions = {
  openStore: async ({ root, sdk }) => new sdk.JsonlLocalAgentStore(root),
};

afterEach(async () => {
  vi.mocked(supportsExecutionOwner).mockReset();
  vi.mocked(openOwnedCursorExecution).mockReset();
  for (const store of stores.splice(0)) await rm(store, { recursive: true, force: true });
});

function fixture(initialReservation?: string, options: CursorSdkClientOptions = {}) {
  const modelList = vi.fn(async (_apiKey: string) => [model]);
  const storePath = mkdtempSync(join(tmpdir(), "paseo-cursor-adapter-"));
  stores.push(storePath);
  const cwd = realpathSync(process.cwd());
  let reservation = initialReservation;
  let latestCheckpoint: { rootBlobId: string } | null = null;
  const sdk = {
    JsonlLocalAgentStore: class {
      readonly agents = {
        get: async () => ({ agentId, cwd, activeRunId: reservation, latestCheckpoint }),
        update: async ({ agent }: { agent: { latestCheckpoint: typeof latestCheckpoint } }) => {
          latestCheckpoint = agent.latestCheckpoint;
        },
      };
      readonly runs = {
        get: vi.fn(async ({ runId: requestedId }: { runId: string }) => {
          if (reservation) return { runId: reservation, turnNumber: 1, status: "queued" };
          if (requestedId === "summary-run")
            return {
              runId: requestedId,
              status: "finished",
              latestCheckpointRef: { rootBlobId: "original" },
            };
          if (requestedId === "interrupted")
            return {
              runId: requestedId,
              status: "cancelled",
              latestCheckpointRef: latestCheckpoint,
            };
          return undefined;
        }),
        list: async () => ({ items: [] }),
      };
    },
    Agent: {
      create: vi.fn(),
      resume: vi.fn(),
      cancelRun: vi.fn(async () => {
        reservation = undefined;
      }),
      messages: { list: vi.fn().mockResolvedValue([]) },
    },
  };
  const send = vi.fn<(_message: SDKUserMessage, _options: SendOptions) => Promise<unknown>>();
  const agent = { agentId, send, [Symbol.asyncDispose]: vi.fn(async () => {}) };
  sdk.Agent.create.mockResolvedValue(agent);
  sdk.Agent.resume.mockResolvedValue(agent);
  const load = vi.fn(async () => sdk) as unknown as NonNullable<
    ConstructorParameters<typeof CursorSdkAgentClient>[1]
  >;
  const client = new CursorSdkAgentClient(
    { env: { CURSOR_API_KEY: "test-key" } },
    load,
    modelList,
    undefined,
    storePath,
    emptyCostFetcher,
    { ...jsonlStore, ...options },
  );
  const config: AgentSessionConfig = { provider, cwd: process.cwd(), model: "model" };
  return {
    client,
    config,
    sdk,
    load,
    send,
    modelList,
    storePath,
    agent,
    setHead: (rootBlobId: string) => {
      latestCheckpoint = { rootBlobId };
    },
    head: () => latestCheckpoint,
  };
}

function exchange(id: string, text: string, answer: string): CursorHistoryTurn {
  return {
    id,
    nativeRunId: id,
    createdAt: "2024-04-01T00:00:00.000Z",
    user: { type: "user_message", messageId: id, text },
    steers: [],
    joined: true,
    terminal: { status: "finished", fallback: answer },
  };
}
it("asks for an incremental handoff with traceable evidence", () => {
  const prompt = maintenance.cursorSummaryPrompt;
  for (const part of [
    "previous summary",
    "## Goal",
    "## Constraints",
    "## Decisions",
    "## Progress",
    "## Evidence",
    "## Next steps",
    "secrets",
  ])
    expect(prompt).toContain(part);
});

it("caps the recent budget and supports summary-only handoffs", () => {
  try {
    vi.stubEnv("PASEO_CURSOR_RECENT_TOKENS", undefined);
    expect(maintenance.cursorRecentTokenBudget()).toBe(15000);
    vi.stubEnv("PASEO_CURSOR_RECENT_TOKENS", "5000");
    expect(maintenance.cursorRecentTokenBudget(12000)).toBe(3000);
    expect(maintenance.cursorRecentTokenBudget(200000)).toBe(5000);
    vi.stubEnv("PASEO_CURSOR_RECENT_TOKENS", "0");
    expect(maintenance.cursorRecentTokenBudget()).toBe(0);
    vi.stubEnv("PASEO_CURSOR_RECENT_TOKENS", "-3");
    expect(maintenance.cursorRecentTokenBudget()).toBe(15000);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps a bounded suffix of whole exchanges without crossing compactions or failed turns", () => {
  const old = exchange("old", "OLD", "obsolete");
  const last = exchange("last", "Final request\nKeep '雪'", "Approved.");
  last.steers = [{ after: 1, user: { ...last.user, text: "New condition" } }];
  const tail = maintenance.recentCursorContext([last], 15000);
  expect(tail).toContain("Approved.");
  expect(tail).toContain("New condition");
  expect(tail).toContain("雪");
  const previous = maintenance.recentCursorContext([old, last], 15000);
  expect(previous.indexOf("OLD")).toBeGreaterThan(0);
  expect(previous.indexOf("OLD")).toBeLessThan(previous.indexOf("Approved."));
  expect(JSON.parse(tail.split("\n").at(-1)!)).toEqual({
    users: [last.user.text, "New condition"],
    assistant: "Approved.",
  });
  const budget = Math.ceil(Buffer.byteLength(tail) / 4);
  expect(maintenance.recentCursorContext([old, last], budget)).toBe(tail);
  expect(maintenance.recentCursorContext([last], budget - 1)).toBe("");
  expect(maintenance.recentCursorContext([last], 0)).toBe("");
  for (const boundary of [
    { compact: true as const },
    { summarized: true as const },
    { recovered: true as const, unresolvedNativeFollowUp: true as const },
    { terminal: { status: "cancelled" as const } },
    { terminal: { status: "error" as const, message: "failed" } },
    { terminal: undefined },
    { user: { ...old.user, text: "x".repeat(61000) } },
  ]) {
    expect(maintenance.recentCursorContext([old, { ...old, ...boundary }, last], 15000)).toBe(tail);
  }
});
it("compacts without tools and restores the saved summary once after a restart", async () => {
  const { client, config, sdk, send, setHead, head, storePath } = fixture();
  const chat = await client.createSession(config);
  const journal = new CursorTurnJournal(storePath, agentId);
  await journal.save(exchange("earlier", "Keep the exact heading", "Heading recorded."));
  setHead("original");
  send.mockResolvedValueOnce(
    makeRun([], { id: "summary-run", status: "finished", result: "Keep cobalt." }, 1000),
  );
  await chat.run("/compact");
  expect(sdk.Agent.resume).toHaveBeenLastCalledWith(
    agentId,
    expect.objectContaining({ tools: [], mcpServers: {} }),
  );
  expect(head()).toEqual({ rootBlobId: "original" });
  const handle = chat.describePersistence()!;
  await chat.close();
  const resumed = await client.resumeSession(handle, config, { agentId: "paseo-test" });
  send.mockResolvedValueOnce(
    makeRun([], { id: "first", status: "finished", result: "cobalt" }, 2000),
  );
  await resumed.run("Which color?");
  expect(head()).toBeNull();
  const handoff = send.mock.calls[1][0].text;
  expect(handoff).toContain("Paseo agent paseo-test");
  expect(handoff).toContain("Cursor SDK session agent-test");
  expect(handoff).toContain("Compaction preserves both IDs");
  expect(handoff).toContain("Keep cobalt.");
  expect(handoff).toContain("Keep the exact heading");
  expect(handoff).toContain("Heading recorded.");
  expect(handoff.indexOf("Heading recorded.")).toBeLessThan(handoff.indexOf("Which color?"));
  expect(send.mock.calls[1][0].text).toContain("Which color?");
  expect(sdk.Agent.resume.mock.calls.at(-1)?.[1].tools).toBeUndefined();
  send.mockResolvedValueOnce(makeRun([], { id: "second", status: "finished", result: "ok" }, 3000));
  await resumed.run("Continue");
  expect(send.mock.calls[2][0].text).toBe("Continue");
  await resumed.close();
});

it("keeps a cancelled post-compact checkpoint and retries the handoff", async () => {
  const { client, config, send, setHead, head, storePath } = fixture();
  await new CursorTurnJournal(storePath, agentId).save(
    exchange("earlier", "Copy this phrase", "Ready"),
  );
  const chat = await client.createSession(config);
  setHead("original");
  send.mockResolvedValueOnce(
    makeRun([], { id: "summary-run", status: "finished", result: "Keep cobalt." }, 1000),
  );
  await chat.run("/compact");
  send.mockResolvedValueOnce(makeRun([], { id: "interrupted", status: "cancelled" }, 2000));
  await chat.run("Stop here");
  setHead("partial");
  send.mockResolvedValueOnce(
    makeRun([], { id: "retry", status: "finished", result: "cobalt" }, 3000),
  );
  await chat.run("Which color?");
  expect(head()).toEqual({ rootBlobId: "partial" });
  expect(send.mock.calls[2][0].text).toContain("Keep cobalt.");
  expect(send.mock.calls[2][0].text).toContain("Copy this phrase");
  expect(send.mock.calls[2][0].text).not.toContain("Stop here");
  await chat.close();
});

it("keeps the current checkpoint when a manual summary has no text", async () => {
  const { client, config, send, setHead, head } = fixture();
  const chat = await client.createSession(config);
  setHead("original");
  send.mockResolvedValueOnce(
    makeRun([], { id: "summary-run", status: "finished", result: "  " }, 1000),
  );
  await expect(chat.run("/compact")).rejects.toThrow("empty conversation summary");
  expect(head()).toEqual({ rootBlobId: "original" });
  await chat.close();
});

it("checks explicit launch models against the account catalog", async () => {
  const { client, modelList } = fixture();
  modelList.mockResolvedValue([{ ...model, aliases: ["known-alias"] }]);
  const check = (requestedModel: string) =>
    runProviderRefreshWithDeadline({
      label: "Cursor SDK",
      timeoutMs: 5_000,
      operation: (context) => client.checkModelAvailability({ model: requestedModel }, context),
    });

  await expect(check("unknown")).resolves.toEqual({ available: false, models: ["model"] });
  await expect(check("known-alias")).resolves.toEqual({ available: true });
  await expect(check("default")).resolves.toEqual({ available: true });
  expect(modelList).toHaveBeenCalledTimes(1);
  modelList.mockResolvedValue([]);
  await expect(client.fetchCatalog({ scope: "global", force: true })).rejects.toMatchObject({
    code: "catalog_unavailable",
  });
  await expect(check("known-alias")).resolves.toEqual({ available: true });
  expect(modelList).toHaveBeenCalledTimes(2);
});

it("shares credential-scoped discovery across workspaces and draft controls", async () => {
  const catalogStarted = Promise.withResolvers<void>();
  const pendingCatalog = Promise.withResolvers<SDKModel[]>();
  const listModels = vi.fn(async (_key: string) => {
    catalogStarted.resolve();
    return pendingCatalog.promise;
  });
  const settings = { env: { CURSOR_API_KEY: "original-credential" } };
  const client = new CursorSdkAgentClient(settings, undefined, listModels);
  const global = { scope: "global", force: false } as const;
  const workspace = { scope: "workspace", cwd: "/other", force: true } as const;
  const key = await client.getCatalogCacheKey(global);
  expect(key).toBe(await client.getCatalogCacheKey(workspace));
  expect(key).not.toContain(settings.env.CURSOR_API_KEY);
  expect(listModels).not.toHaveBeenCalled();

  const pull = client.fetchCatalog(global);
  await catalogStarted.promise;
  const scopedPull = client.fetchCatalog(workspace);
  const draft = client.listControls({ provider, cwd: "/other" });
  pendingCatalog.resolve([model]);
  await expect(pull).resolves.toEqual(await scopedPull);
  await expect(draft).resolves.toMatchObject({ model: model.id });
  expect(listModels).toHaveBeenCalledTimes(1);

  settings.env.CURSOR_API_KEY = "replacement-credential";
  expect(await client.getCatalogCacheKey(global)).not.toBe(key);
  listModels.mockRejectedValue(new CursorSdkAvailabilityError("invalid_key", 401));
  await expect(client.listControls({ provider, cwd: "/other" })).rejects.toMatchObject({
    code: "invalid_key",
    status: 401,
  });
  expect(listModels.mock.calls.map(([credential]) => credential)).toEqual([
    "original-credential",
    "replacement-credential",
  ]);
});

it("keeps a shared catalog probe alive when one reader cancels", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const pending = Promise.withResolvers<SDKModel[]>();
  const listModels = vi.fn(async (_key: string, signal: AbortSignal) => {
    started.resolve(signal);
    return pending.promise;
  });
  const client = new CursorSdkAgentClient(
    { env: { CURSOR_API_KEY: "test-key" } },
    undefined,
    listModels,
  );
  const abort = new AbortController();
  const canceled = client.fetchCatalog(
    {},
    {
      signal: abort.signal,
      runActivity: (_name, operation) => operation(),
    },
  );
  const signal = await started.promise;
  const remaining = client.fetchCatalog({});
  await new Promise<void>((resolve) => setImmediate(resolve));
  const rejected = expect(canceled).rejects.toThrow("caller canceled");
  abort.abort(new Error("caller canceled"));
  await rejected;

  expect(signal.aborted).toBe(false);
  pending.resolve([model]);
  await expect(remaining).resolves.toMatchObject({ models: [{ id: model.id }] });
  expect(listModels).toHaveBeenCalledTimes(1);
});

const replayError = "Agent turn stopped after repeated resume attempts made no progress";
const reconnect = "reconnect";
const turnEnded = "turn-ended";
const turnEndedWithoutUsage = "turn-ended-without-usage";
const toolRequested = "tool-requested";

function replayText(text: string): SDKMessage {
  return {
    ...eventIds,
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

const replayThinking = { ...eventIds, type: "thinking", text: "Check the final result." } as const;
const replayTool = {
  ...eventIds,
  type: "tool_call",
  call_id: "check",
  name: "readFile",
  status: "completed",
} as const;

async function runWithReplay(
  sequence: Array<
    | SDKMessage
    | typeof reconnect
    | typeof turnEnded
    | typeof turnEndedWithoutUsage
    | typeof toolRequested
  >,
  result: Omit<RunResult, "id">,
) {
  const { client, config, send, storePath } = fixture();
  send.mockImplementationOnce(async (_input, options) => {
    const messages: SDKMessage[] = [];
    // The producer is already ahead when Paseo begins reading the stream.
    for (const step of sequence) {
      if (step === reconnect) {
        options.local?.onConnectionStateChange?.({ state: "reconnecting", attempt: 1 });
        continue;
      }
      let update: InteractionUpdate;
      if (step === turnEnded) {
        const usage = {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 2,
        };
        update = { type: "turn-ended", usage };
        messages.push({ ...eventIds, type: "usage", usage });
      } else if (step === turnEndedWithoutUsage) {
        update = { type: "turn-ended" };
      } else if (step === toolRequested) {
        update = { type: "tool-requests-listed", callCount: 1 };
      } else {
        messages.push(step);
        switch (step.type) {
          case "assistant":
            update = {
              type: "text-delta",
              text: step.message.content
                .map((block) => (block.type === "text" ? block.text : ""))
                .join(""),
            };
            break;
          case "thinking":
            update = { type: "thinking-delta", text: step.text };
            break;
          case "tool_call":
            update = {
              type: "tool-call-completed",
              callId: step.call_id,
              toolCall: { name: step.name },
            } as InteractionUpdate;
            break;
          default:
            throw new Error("Unexpected message in replay fixture");
        }
      }
      await options.onDelta?.({ update });
    }
    return makeRun(messages, { id: runId, ...result });
  });
  const session = await client.createSession(config);
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  try {
    const completion = await session.run("Check the result").catch((error: unknown) => error);
    const journal = new CursorTurnJournal(storePath, agentId);
    const [turn] = await journal.read();
    return { events, completion, items: await journal.readItems(turn.id), turn };
  } finally {
    await session.close();
  }
}

describe("Cursor SDK reconnect replay", () => {
  const report = "The requested check passed.";
  const prefix = [
    replayTool,
    replayText("The requested "),
    replayText("check passed."),
    turnEnded,
  ] as const;
  const replay = [reconnect, replayThinking, replayText(report)] as const;
  const textOf = (items: AgentTimelineItem[]) =>
    items.flatMap((item) => (item.type === "assistant_message" ? [item.text] : [])).join("");

  it("keeps the queued original output and leaves the replay out of the journal", async () => {
    const { events, completion, items } = await runWithReplay([...prefix, ...replay], {
      status: "finished",
      result: report.repeat(2),
    });
    expect(completion).toMatchObject({ finalText: report });
    expect(textOf(items)).toBe(report);
    expect(items.map((item) => item.type)).toEqual([
      "tool_call",
      "assistant_message",
      "assistant_message",
    ]);
    expect(
      events
        .filter((event) => event.type === "timeline")
        .map((event) => event.item)
        .slice(1),
    ).toEqual(items);
  });

  it("completes a confirmed final replay when the SDK exhausts no-progress retries", async () => {
    const { events, completion, turn } = await runWithReplay(
      [
        ...prefix,
        reconnect,
        replayText("The check completed successfully."),
        turnEnded,
        reconnect,
        replayText("The check was successful."),
        turnEnded,
      ],
      { status: "error", error: { message: replayError } },
    );
    expect(completion).toMatchObject({ finalText: report });
    expect(turn.terminal).toEqual({ status: "finished", fallback: report });
    expect(events.at(-1)).toMatchObject({ type: "turn_completed" });
  });

  it("uses the native turn end when the SDK sends no usage row", async () => {
    const { completion, items } = await runWithReplay(
      [...prefix.slice(0, -1), turnEndedWithoutUsage, ...replay],
      { status: "finished", result: report },
    );
    expect(completion).toMatchObject({ finalText: report });
    expect(textOf(items)).toBe(report);
  });

  it("preserves a new image split across deltas and the text before it", async () => {
    const image = "\n\n![New result](./result.png)\n\n";
    const split = image.indexOf("![") + 1;
    const { items } = await runWithReplay(
      [...prefix, ...replay, replayText(image.slice(0, split)), replayText(image.slice(split))],
      { status: "finished", result: report },
    );
    expect(textOf(items)).toBe(report.repeat(2) + image);
  });

  it("releases the resumed text on cancellation", async () => {
    const { completion, items, events } = await runWithReplay([...prefix, ...replay], {
      status: "cancelled",
    });
    expect(completion).toMatchObject({ canceled: true });
    expect(textOf(items)).toBe(report.repeat(2));
    expect(events.at(-1)).toMatchObject({ type: "turn_canceled" });
  });

  it("flushes held output before a tool and continues in order", async () => {
    const { completion, items } = await runWithReplay(
      [...prefix, ...replay, { ...replayTool, call_id: "next" }, replayText("New answer.")],
      { status: "finished", result: "New answer." },
    );
    expect(completion).toMatchObject({ finalText: "New answer." });
    expect(items.slice(3)).toMatchObject([
      { type: "reasoning", text: replayThinking.text },
      { type: "assistant_message", text: report },
      { type: "tool_call", callId: `${runId}:next` },
      { type: "assistant_message", text: "New answer." },
    ]);
  });

  it("handles another reconnect after an earlier retry did real work", async () => {
    const { items } = await runWithReplay(
      [replayText("I will run the check."), reconnect, toolRequested, ...prefix, ...replay],
      { status: "finished", result: report },
    );
    expect(textOf(items)).toBe("I will run the check." + report);
    expect(items.some((item) => item.type === "tool_call")).toBe(true);
  });

  it("keeps prior partial text out of a later recovered final result", async () => {
    const partial = "The requested";
    const { completion, items } = await runWithReplay(
      [replayText(partial), reconnect, replayText(report), turnEnded, ...replay],
      { status: "error", error: { message: replayError } },
    );
    expect(completion).toMatchObject({ finalText: report });
    expect(textOf(items)).toBe(partial + report);
  });

  it("does not use a turn-ended update from a retry to qualify earlier partial text", async () => {
    const { completion, items } = await runWithReplay(
      [...prefix.slice(0, -1), reconnect, turnEnded, reconnect, replayText(report)],
      { status: "error", error: { message: replayError } },
    );
    expect(completion).toEqual(new Error(replayError));
    expect(textOf(items)).toBe(report.repeat(2));
  });

  it("keeps repeated text in an uninterrupted run", async () => {
    const { items } = await runWithReplay([...prefix, ...replay.slice(1)], {
      status: "finished",
      result: report.repeat(2),
    });
    expect(textOf(items)).toBe(report.repeat(2));
  });

  it("keeps an extended answer after a partially streamed original", async () => {
    const { items } = await runWithReplay([replayText("The requested "), ...replay], {
      status: "finished",
      result: report,
    });
    expect(textOf(items)).toBe("The requested " + report);
  });

  it.each([
    {
      label: "an unfinished model call",
      before: prefix.slice(0, -1),
      after: [],
      message: replayError,
    },
    {
      label: "a pending tool request",
      before: prefix,
      after: [toolRequested],
      message: replayError,
    },
    { label: "an independent error", before: prefix, after: [], message: "Authentication failed." },
  ])("keeps output and failure for $label", async ({ before, after, message }) => {
    const { completion, items, events } = await runWithReplay([...before, ...replay, ...after], {
      status: "error",
      error: { message },
    });
    expect(completion).toEqual(new Error(message));
    expect(textOf(items)).toBe(report.repeat(2));
    expect(events.at(-1)).toMatchObject({ type: "turn_failed", error: message });
  });
});

describe("Cursor SDK provider", () => {
  it("reuses the direct agent if an available execution owner fails enrollment", async () => {
    const { client, config, sdk, send, agent } = fixture();
    vi.mocked(supportsExecutionOwner).mockResolvedValueOnce(true);
    vi.mocked(openOwnedCursorExecution).mockRejectedValueOnce(new Error("Owner did not enroll."));
    send.mockResolvedValueOnce(makeRun([], { id: runId, status: "finished" }));
    const session = await client.createSession(config);
    try {
      await session.run("Use the original direct session");
      expect(openOwnedCursorExecution).toHaveBeenCalledOnce();
      expect(agent[Symbol.asyncDispose]).not.toHaveBeenCalled();
      expect(sdk.Agent.resume).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
    } finally {
      await session.close();
    }
  });

  it("logs SDK reconnects with their trigger", async () => {
    const logger = pino({ level: "silent" });
    const warn = vi.spyOn(logger, "warn");
    const { client, config, send } = fixture(undefined, { logger });
    send.mockImplementationOnce(async (_message, options) => {
      options.local?.onConnectionStateChange?.({
        state: "reconnecting",
        attempt: 2,
        trigger: { stallAborted: true },
      });
      return makeRun([], { id: runId, status: "finished" });
    });
    const session = await client.createSession(config);
    try {
      await session.run("Reconnect once");
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        {
          cursorAgentId: agentId,
          model: "model",
          state: "reconnecting",
          attempt: 2,
          trigger: { stallAborted: true },
        },
        "cursor_sdk.connection_state",
      );
    } finally {
      await session.close();
    }
  });

  it("joins an enrolled owner if disposing the direct agent fails before dispatch", async () => {
    const { client, config, sdk, send, agent, storePath } = fixture();
    const finish = vi.fn(async () => {});
    const prepare = vi.fn();
    const ownedSend = vi.fn();
    vi.mocked(supportsExecutionOwner).mockResolvedValueOnce(true);
    vi.mocked(openOwnedCursorExecution).mockImplementationOnce(
      async (_, __, ___, generation, enroll) => {
        await enroll(
          {
            backend: "windows-job",
            generation,
            hostId: "a".repeat(64),
            receipt: join(storePath, "not-written"),
          },
          assertMockLaunchAvailable,
        );
        return { finish, prepare, send: ownedSend };
      },
    );
    agent[Symbol.asyncDispose].mockRejectedValueOnce(new Error("Direct disposal failed."));
    const session = await client.createSession(config);
    try {
      await expect(session.run("Do not dispatch")).rejects.toThrow("Direct disposal failed.");
      await vi.waitFor(() => expect(finish).toHaveBeenCalledExactlyOnceWith(true, false));
      expect(prepare).not.toHaveBeenCalled();
      expect(ownedSend).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(sdk.Agent.resume).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it("can retry after clearing the first SDK reservation fails before owner admission", async () => {
    const { client, config, sdk, send, agent, storePath } = fixture("unused-reservation");
    sdk.Agent.cancelRun.mockRejectedValueOnce(new Error("Reservation could not be cleared."));
    vi.mocked(supportsExecutionOwner).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    const abandoned = vi.fn();
    const attachQuestionHandler = vi.fn();
    const prepare = vi.fn(async () => {});
    const ownedSend = vi.fn().mockResolvedValue(makeRun([], { id: runId, status: "finished" }));
    vi.mocked(openOwnedCursorExecution).mockImplementation(
      async (_, __, ___, generation, enroll) => {
        try {
          await enroll(
            {
              backend: "windows-job",
              generation,
              hostId: "a".repeat(64),
              receipt: join(storePath, "not-written"),
            },
            assertMockLaunchAvailable,
          );
        } catch (error) {
          abandoned();
          throw error;
        }
        return {
          attachQuestionHandler,
          attachSpeakHandler: vi.fn(),
          attachModelCallHandler: vi.fn(),
          finish: async () => {},
          prepare,
          send: ownedSend,
        };
      },
    );
    const session = await client.createSession(config);
    try {
      await expect(session.run("First attempt")).rejects.toThrow(
        "Reservation could not be cleared.",
      );
      expect(abandoned).toHaveBeenCalledOnce();
      expect(agent[Symbol.asyncDispose]).not.toHaveBeenCalled();
      expect(ownedSend).not.toHaveBeenCalled();
      await session.interrupt();
      await session.run("Retry the turn");
      expect(sdk.Agent.cancelRun).toHaveBeenCalledTimes(2);
      expect(attachQuestionHandler).toHaveBeenCalledExactlyOnceWith(
        expect.any(Function),
        expect.any(Function),
      );
      expect(attachQuestionHandler.mock.invocationCallOrder[0]).toBeLessThan(
        prepare.mock.invocationCallOrder[0],
      );
      expect(attachQuestionHandler.mock.invocationCallOrder[0]).toBeLessThan(
        ownedSend.mock.invocationCallOrder[0],
      );
      expect(prepare).toHaveBeenCalledOnce();
      expect(ownedSend).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it("lists commands from a daemon launched with inherited agent identity", async () => {
    vi.stubEnv("PASEO_AGENT_ID", "launcher-agent");
    vi.stubEnv("PASEO_AGENT_CWD", "/launcher-workspace");
    vi.stubEnv("PASEO_WORKSPACE_ID", "launcher-workspace");
    const { client: cursorClient, sdk, send } = fixture();
    const onLaunchContext = vi.fn();
    try {
      const ctx = await createDaemonTestContext({
        providerOverrides: { [provider]: { enabled: true } },
        agentClients: {
          ...createTestAgentClients({ onLaunchContext }),
          [provider]: cursorClient,
        },
      });
      try {
        const cwd = await realpath(ctx.daemon.paseoHome);
        vi.stubEnv("HOME", cwd);
        vi.stubEnv("USERPROFILE", cwd);
        vi.stubEnv("CODEX_HOME", join(cwd, ".codex"));
        const draft = { provider, cwd, model: model.id };
        const commands = await ctx.client.listCommands({
          agentId: "__new_agent__",
          draftConfig: draft,
        });
        expect(commands).toMatchObject({ commands: [], error: null });
        expect(sdk.Agent.create).not.toHaveBeenCalled();

        const { workspace } = await ctx.client.createWorkspace({
          source: { kind: "directory", path: cwd },
          title: "Isolated command discovery",
        });
        if (!workspace) throw new Error("Failed to create test workspace");
        const cursor = await ctx.client.createAgent({ ...draft, workspaceId: workspace.id });
        expect(sdk.Agent.create).toHaveBeenCalledOnce();
        await expect(ctx.client.listCommands({ agentId: cursor.id })).resolves.toMatchObject({
          commands: [{ name: "compact", kind: "command" }],
          error: null,
        });
        expect(send).not.toHaveBeenCalled();

        const managed = await ctx.client.createAgent({
          provider: "codex",
          cwd,
          workspaceId: workspace.id,
        });
        expect(onLaunchContext).toHaveBeenCalledWith(
          expect.objectContaining({
            env: expect.objectContaining({
              PASEO_AGENT_ID: managed.id,
              PASEO_AGENT_CWD: cwd,
              PASEO_WORKSPACE_ID: workspace.id,
            }),
          }),
          expect.anything(),
        );
        expect(process.env.PASEO_AGENT_ID).toBeUndefined();
        expect(process.env.PASEO_AGENT_CWD).toBeUndefined();
        expect(process.env.PASEO_WORKSPACE_ID).toBeUndefined();
      } finally {
        await ctx.cleanup();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("requires a credential before opening an agent", async () => {
    vi.stubEnv("CURSOR_API_KEY", "");
    try {
      const { config, load } = fixture();
      const client = new CursorSdkAgentClient(
        undefined,
        load,
        undefined,
        async () => undefined,
        undefined,
        undefined,
        jsonlStore,
      );
      const manager = new AgentManager({
        clients: { [provider]: client },
        logger: pino({ level: "silent" }),
      });
      await expect(
        manager.createAgent(config, undefined, { workspaceId: undefined }),
      ).rejects.toThrow("Sign in to Cursor SDK");
      await expect(client.createSession(config)).rejects.toThrow("Sign in to Cursor SDK");
      expect(load).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses a new stored sign-in for discovery, create, and resume on the same client", async () => {
    vi.stubEnv("CURSOR_API_KEY", "");
    try {
      let storedKey: string | undefined;
      const { config, load, modelList, sdk } = fixture();
      const client = new CursorSdkAgentClient(
        undefined,
        load,
        modelList,
        async () => storedKey,
        undefined,
        undefined,
        jsonlStore,
      );
      await expect(client.isAvailable()).rejects.toThrow("Sign in to Cursor SDK");
      storedKey = "stored-key";
      expect(await client.isAvailable()).toBe(true);
      const session = await client.createSession(config);
      expect(modelList).toHaveBeenCalledWith(storedKey, expect.any(AbortSignal));
      expect(sdk.Agent.create).toHaveBeenCalledWith(expect.objectContaining({ apiKey: storedKey }));
      await session.close();
      storedKey = "new-stored-key";
      const resumed = await client.resumeSession({
        provider,
        sessionId: agentId,
        metadata: { cwd: config.cwd },
      });
      expect(sdk.Agent.resume).toHaveBeenCalledWith(
        agentId,
        expect.objectContaining({ apiKey: storedKey }),
      );
      await resumed.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["stop", "rotate", "skill", "lateRotate"] as const)(
    "revalidates a pending %s change during native credential rebinding",
    async (change) => {
      vi.stubEnv("CURSOR_API_KEY", "");
      const { config, load, modelList, sdk, agent, send, storePath } = fixture();
      const enteredResume = Promise.withResolvers<void>();
      const releaseResume = Promise.withResolvers<void>();
      const enteredSkills = Promise.withResolvers<void>();
      const releaseSkills = Promise.withResolvers<void>();
      const replacementSend = vi
        .fn()
        .mockResolvedValue(makeRun([], { id: runId, status: "finished" }));
      const rebound = { ...agent, send: replacementSend };
      let key: string | undefined = "original";
      const client = new CursorSdkAgentClient(
        undefined,
        load,
        modelList,
        async () => key,
        storePath,
        emptyCostFetcher,
        jsonlStore,
      );
      const session = await client.createSession(config);
      try {
        key = undefined;
        await expect(session.startTurn("signed out")).rejects.toThrow("Sign in to Cursor SDK");
        await session.interrupt();
        expect(send).not.toHaveBeenCalled();

        key = "replacement";
        sdk.Agent.resume
          .mockImplementationOnce(async () => {
            enteredResume.resolve();
            await releaseResume.promise;
            return rebound;
          })
          .mockResolvedValue(rebound);
        const resolveCursorSkills = vi.fn(async () => {
          if (change === "skill") {
            throw new Error("Cursor skill changed. Select it again from the skill menu.");
          }
          enteredSkills.resolve();
          await releaseSkills.promise;
          return [];
        });
        const hasSkill = change === "skill" || change === "lateRotate";
        const start = hasSkill
          ? session.startTurn(
              [
                { type: "text", text: "blocked dispatch" },
                {
                  type: "cursor_skill",
                  reference: {
                    name: "sample-skill",
                    scope: "workspace",
                    id: "a".repeat(64),
                    revision: "b".repeat(64),
                  },
                },
              ],
              { resolveCursorSkills },
            )
          : session.startTurn("blocked dispatch");
        void start.catch(() => {});
        await Promise.race([enteredResume.promise, start]);
        expect(agent[Symbol.asyncDispose]).toHaveBeenCalledOnce();
        const stop = change === "stop" ? session.interrupt() : undefined;
        if (change === "rotate") key = "latest";
        expect(resolveCursorSkills).not.toHaveBeenCalled();
        releaseResume.resolve();
        if (change === "lateRotate") {
          await Promise.race([enteredSkills.promise, start]);
          key = "latest";
          releaseSkills.resolve();
        }
        const errors = {
          stop: "stopped before dispatch",
          rotate: "sign-in changed",
          skill: "Select it again from the skill menu",
          lateRotate: "sign-in changed",
        };
        await expect(start).rejects.toThrow(errors[change]);
        expect(resolveCursorSkills).toHaveBeenCalledTimes(hasSkill ? 1 : 0);
        await (stop ?? session.interrupt());
        expect(send).not.toHaveBeenCalled();
        expect(replacementSend).not.toHaveBeenCalled();
        expect(session.describePersistence()?.nativeHandle).toBe(agentId);
        expect(sdk.Agent.resume).toHaveBeenCalledWith(
          agentId,
          expect.objectContaining({ apiKey: "replacement" }),
        );
        await session.run("retry after credentials settle");
        expect(replacementSend).toHaveBeenCalledOnce();
        if (change === "rotate" || change === "lateRotate") {
          expect(sdk.Agent.resume).toHaveBeenLastCalledWith(
            agentId,
            expect.objectContaining({ apiKey: "latest" }),
          );
        }
      } finally {
        releaseResume.resolve();
        releaseSkills.resolve();
        await session.close();
        vi.unstubAllEnvs();
      }
    },
  );

  it("rejects other modes and cloud handles before opening the SDK agent", async () => {
    const { client, config, load } = fixture();
    const handle = { provider, sessionId: agentId, metadata: { cwd: config.cwd } };
    const otherMode = { ...config, modeId: "sandboxed" };
    await expect(client.createSession(otherMode)).rejects.toThrow("only Unrestricted mode");
    await expect(client.resumeSession(handle, otherMode)).rejects.toThrow("only Unrestricted mode");
    await expect(
      client.resumeSession({ ...handle, sessionId: "bc-cloud" }, config),
    ).rejects.toThrow("saved local agent");
    expect(load).not.toHaveBeenCalled();
  });

  it("discovers model parameters and reapplies effective MCP, instructions and selections after a resume", async () => {
    const { client, config, sdk, send, modelList } = fixture();
    const catalog = await client.fetchCatalog({ scope: "global", force: true });
    expect(catalog.models).toEqual([
      {
        provider,
        id: "model",
        label: "Cursor Test Model",
        isDefault: true,
        metadata: { parameters: model.parameters, variants: model.variants },
      },
    ]);
    expect(modelList).toHaveBeenCalledExactlyOnceWith("test-key", expect.any(AbortSignal));
    const cwd = await realpath(config.cwd);
    const configured = {
      ...config,
      providerOptions: { cursor_model_reasoning: "high" },
      systemPrompt: "Project instructions",
      daemonAppendSystemPrompt: "Daemon instructions",
      mcpServers: { configured: { type: "http", url: "http://127.0.0.1/configured" } },
    } satisfies AgentSessionConfig;
    const launch = { mcpServers: { runtime: { type: "stdio" as const, command: "runtime-mcp" } } };
    const session = await client.createSession(configured, launch);
    expect(sdk.Agent.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        disallowedTools: ["askQuestion", "task"],
        local: expect.objectContaining({ sandboxOptions: { enabled: false }, autoReview: false }),
      }),
    );
    expect(await session.getCurrentMode()).toBe("unrestricted");
    const handle = session.describePersistence()!;
    expect(handle).toEqual({
      provider,
      sessionId: agentId,
      nativeHandle: agentId,
      metadata: { cwd },
    });
    await session.close();
    const resumed = await client.resumeSession(
      handle,
      { ...configured, daemonAppendSystemPrompt: "Updated" },
      launch,
    );
    expect(sdk.Agent.resume).toHaveBeenCalledExactlyOnceWith(
      agentId,
      expect.objectContaining({
        apiKey: "test-key",
        disallowedTools: ["askQuestion", "task"],
        local: expect.objectContaining({
          cwd,
          sandboxOptions: { enabled: false },
          autoReview: false,
          settingSources: [],
        }),
        mcpServers: { ...configured.mcpServers, ...launch.mcpServers },
        model: { id: "model", params: [{ id: "reasoning", value: "high" }] },
      }),
    );
    expect(sdk.Agent.resume.mock.calls[0][1]).not.toHaveProperty("systemPrompt");
    expect(resumed.controls).toEqual([
      {
        type: "select",
        key: "cursor_model_reasoning",
        label: "Reasoning",
        defaultValue: "low",
        choices: [
          { label: "low", value: "low" },
          { label: "High", value: "high" },
        ],
      },
    ]);
    send.mockResolvedValue(makeRun([], { id: runId, status: "finished", result: "answer" }));
    await resumed.run("a follow-up");
    expect(send).toHaveBeenCalledExactlyOnceWith(
      {
        text: "<paseo_instructions>\nProject instructions\n\nUpdated\n</paseo_instructions>\n\na follow-up",
      },
      expect.objectContaining({
        model: { id: "model", params: [{ id: "reasoning", value: "high" }] },
      }),
    );
    await resumed.close();
  });

  it("sends instructions once per context window and again after a summary or a change", async () => {
    const { client, config, send } = fixture();
    const configured = { ...config, systemPrompt: "Project instructions" };
    const block = (text: string, instructions = "Project instructions") =>
      `<paseo_instructions>\n${instructions}\n</paseo_instructions>\n\n${text}`;
    let at = 1000;
    const next = (status: RunResult["status"] = "finished", messages: SDKMessage[] = []) => {
      at += 1000;
      send.mockResolvedValueOnce(makeRun(messages, { id: `run-${at}`, status, result: "ok" }, at));
    };
    const summary = { type: "summary", ...eventIds, status: "completed" } as SDKMessage;

    const session = await client.createSession(configured);
    next("cancelled");
    await session.run("cancelled");
    next();
    await session.run("first");
    next();
    await session.run("second");
    next("finished", [summary]);
    await session.run("summarized");
    next();
    await session.run("after summary");
    const handle = session.describePersistence()!;
    await session.close();

    const resumed = await client.resumeSession(handle, configured);
    next();
    await resumed.run("resumed");
    await resumed.close();

    const changed = await client.resumeSession(handle, {
      ...configured,
      daemonAppendSystemPrompt: "Updated",
    });
    next();
    await changed.run("changed");
    next();
    await changed.run("unchanged");
    await changed.close();

    expect(send.mock.calls.map(([message]) => message.text)).toEqual([
      // Cursor may drop a cancelled run's message, so the next turn sends again.
      block("cancelled"),
      block("first"),
      "second",
      "summarized",
      block("after summary"),
      "resumed",
      block("changed", "Project instructions\n\nUpdated"),
      "unchanged",
    ]);
  });

  it("uses the final result for terminal status and replays the same ordered tool updates", async () => {
    const { client, config, send } = fixture();
    const messages = [
      {
        ...eventIds,
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "prompt" }] },
      },
      { ...eventIds, type: "thinking", text: "reason" },
      {
        ...eventIds,
        type: "tool_call",
        call_id: "call",
        name: "shell",
        status: "running",
        args: { command: "pwd" },
      },
      {
        ...eventIds,
        type: "tool_call",
        call_id: "call",
        name: "shell",
        status: "completed",
        result: "done",
      },
      {
        ...eventIds,
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
      },
      { ...eventIds, type: "status", status: "FINISHED" },
    ] satisfies SDKMessage[];
    const error = { message: "Final failure", code: "bad_run" };
    const run = makeRun(messages, { id: runId, status: "error", error });
    send.mockResolvedValue(run);
    const session = await client.createSession(config);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    await expect(session.run("prompt")).rejects.toThrow(error.message);
    expect(
      events.filter((event) => event.type.startsWith("turn_")).map((event) => event.type),
    ).toEqual(["turn_started", "turn_failed"]);
    expect(events.at(-1)).toMatchObject({
      type: "turn_failed",
      error: error.message,
      code: error.code,
    });
    const live = events.flatMap((event) => (event.type === "timeline" ? [event.item] : []));
    expect(live.map((item) => item.type)).toEqual([
      "user_message",
      "reasoning",
      "tool_call",
      "tool_call",
      "assistant_message",
    ]);
    expect(live[3]).toMatchObject({
      callId: runId + ":call",
      status: "completed",
      detail: { input: { command: "pwd" }, output: "done" },
    });
    const replay = (await Array.fromAsync(session.streamHistory())).flatMap((event) =>
      event.type === "timeline" ? [event.item] : [],
    );
    expect(replay).toEqual([
      ...live,
      { type: "assistant_message", text: `[System Error] ${error.message}\n\ncode: ${error.code}` },
    ]);
    await session.close();
  });

  it("shows Cursor questions and searches live and on replay with sparse completions", async () => {
    const { client, config, send } = fixture();
    const ask = {
      name: "mcp",
      call_id: "ask",
      args: { providerIdentifier: "custom-user-tools", toolName: "ask_question", args: {} },
      result: {
        status: "success",
        value: {
          isError: true,
          content: [{ text: { text: "The human dismissed the question." } }],
        },
      },
    };
    const grep = {
      name: "grep",
      call_id: "grep",
      args: { pattern: "setup-ci-tools", path: ".github/workflows" },
      result: { status: "success", value: { workspaceResults: {} } },
    };
    const glob = {
      name: "glob",
      call_id: "glob",
      args: { globPattern: ".github/**/*", targetDirectory: "/repo" },
      result: { status: "success", value: { files: [], totalFiles: 0 } },
    };
    const tools = [ask, grep, glob];
    const events: SDKMessage[] = tools.flatMap(({ name, call_id, args, result }) => {
      const call = { ...eventIds, type: "tool_call" as const, name, call_id };
      return [
        { ...call, status: "running", args },
        { ...call, status: "completed", result, ...(name === "grep" ? {} : { args: {} }) },
      ];
    });
    send.mockResolvedValue(makeRun(events, { id: runId, status: "finished" }));
    const session = await client.createSession(config);
    const live: AgentStreamEvent[] = [];
    session.subscribe((event) => live.push(event));
    await session.run("Inspect the workflow, then ask a question.");
    const calls = (timeline: AgentStreamEvent[]) =>
      timeline.flatMap((event) =>
        event.type === "timeline" && event.item.type === "tool_call" ? [event.item] : [],
      );
    const liveCalls = calls(live);
    expect(liveCalls.map((item) => item.status)).toEqual([
      "running",
      "failed",
      "running",
      "completed",
      "running",
      "completed",
    ]);
    expect(liveCalls.map(buildToolCallDisplayModel)).toEqual([
      { displayName: "Ask question" },
      { displayName: "Ask question", errorText: "The human dismissed the question." },
      { displayName: "Search", summary: grep.args.pattern },
      { displayName: "Search", summary: grep.args.pattern },
      { displayName: "Search", summary: glob.args.globPattern },
      { displayName: "Search", summary: glob.args.globPattern },
    ]);
    expect(liveCalls[1]).toMatchObject({
      name: "custom-user-tools.ask_question",
      detail: { type: "unknown", input: {}, output: "The human dismissed the question." },
      metadata: { cursorSdk: { name: "mcp", input: ask.args, output: ask.result } },
    });
    for (const [index, call] of [grep, glob].entries()) {
      expect(liveCalls[index * 2 + 3].metadata?.cursorSdk).toMatchObject({
        input: call.args,
        output: call.result,
      });
    }
    const replay = calls(await Array.fromAsync(session.streamHistory()));
    expect(replay).toEqual(
      liveCalls.map((item) =>
        AgentTimelineItemPayloadSchema.parse(JSON.parse(JSON.stringify(item))),
      ),
    );
    await session.close();
  });

  it("shows MCP images live without hiding the final answer", async () => {
    const { client, config, send } = fixture();
    const call = { ...eventIds, type: "tool_call" as const, name: "mcp", call_id: "shot" };
    const args = { providerIdentifier: "browser", toolName: "screenshot", args: {} };
    const png = Buffer.from("not really a png").toString("base64");
    const result = {
      status: "success",
      value: { isError: false, content: [{ image: { data: png, mimeType: "image/png" } }] },
    };
    send.mockResolvedValue(
      makeRun(
        [
          { ...call, status: "running", args },
          { ...call, status: "completed", args, result },
        ],
        { id: runId, status: "finished", result: "final answer" },
      ),
    );
    const session = await client.createSession(config);
    const live: AgentStreamEvent[] = [];
    session.subscribe((event) => live.push(event));
    await session.run("Take a screenshot.");
    const items = live.flatMap((event) => (event.type === "timeline" ? [event.item] : []));
    expect(items.map((item) => item.type)).toEqual([
      "user_message",
      "tool_call",
      "tool_call",
      "assistant_message",
      "assistant_message",
    ]);
    expect(items[2]).toMatchObject({ detail: { type: "unknown", input: {}, output: "[image]" } });
    expect(items[3]).toMatchObject({
      text: expect.stringMatching(/^\n\n!\[Image\]\(file:\/\/.*paseo-attachments.*\.png\)\n\n$/),
    });
    expect(items[4]).toEqual({ type: "assistant_message", text: "final answer" });
    await session.close();
  });

  it("records CLI and desktop prompts once when Cursor omits user events, including after resume", async () => {
    const { client, config, sdk, send } = fixture();
    const manager = new AgentManager({
      clients: { [provider]: client },
      logger: pino({ level: "silent" }),
    });
    const prompt = "Repeat this prompt";
    const first = makeRun([], { id: "first", status: "finished", result: "first answer" }, 1000);
    const second = makeRun([], { id: "second", status: "finished", result: "second answer" }, 2000);
    send.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const agent = await manager.createAgent(
      { ...config, systemPrompt: "Do not show this instruction" },
      undefined,
      { workspaceId: undefined },
    );
    await manager.runAgent(agent.id, prompt);
    await manager.runAgent(agent.id, prompt, { clientMessageId: "ui-prompt" });
    const live = await manager.getTimelineRows(agent.id);
    expect(live.map(({ item }) => item)).toEqual([
      { type: "user_message", text: prompt, messageId: expect.stringMatching(/:user$/) },
      { type: "assistant_message", text: "first answer" },
      { type: "user_message", text: prompt, clientMessageId: "ui-prompt", messageId: "ui-prompt" },
      { type: "assistant_message", text: "second answer" },
    ]);
    await manager.closeAgent(agent.id);

    const session = await client.resumeSession(
      { provider, sessionId: agentId, metadata: { cwd: config.cwd } },
      config,
      undefined,
      { purpose: "history" },
    );
    const history = (await Array.fromAsync(session.streamHistory())).flatMap((event) =>
      event.type === "timeline" ? [[event.turnId, event.item]] : [],
    );
    expect(history).toEqual(live.map(({ turnId, item }) => [turnId, item]));
    expect(sdk.Agent.resume).not.toHaveBeenCalled();
    await session.close();
  });

  it("blocks a replacement until both the cancel request and local SDK controller settle", async () => {
    const { client, config, send } = fixture();
    const started = Promise.withResolvers<void>();
    const canceled = Promise.withResolvers<void>();
    const executionSettled = Promise.withResolvers<void>();
    const result = { id: runId, status: "cancelled" } satisfies RunResult;
    const tool = {
      ...eventIds,
      type: "tool_call",
      call_id: "active",
      name: "read",
      status: "running",
      args: { path: "test.txt" },
    } satisfies SDKMessage;
    const cancelled = { ...eventIds, type: "status", status: "CANCELLED" } satisfies SDKMessage;
    const thinking = { ...eventIds, type: "thinking", text: "Run the shell" } satisfies SDKMessage;
    const run = {
      ...makeRun([], result),
      status: "running",
      stream: async function* () {
        yield thinking;
        yield tool;
        started.resolve();
        await canceled.promise;
        yield cancelled;
      },
      cancel: async () => canceled.resolve(),
      wait: async () => {
        await executionSettled.promise;
        return result;
      },
    };
    send
      .mockResolvedValueOnce(run)
      .mockResolvedValue(makeRun([], { id: "next", status: "finished" }));
    const session = await client.createSession(config);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    const turn = session.run("first");
    await started.promise;
    const stop = session.interrupt();
    await canceled.promise;
    await expect(session.startTurn("too early")).rejects.toThrow("still running or stopping");
    executionSettled.resolve();
    const output = await turn;
    expect(output.canceled).toBe(true);
    await stop;
    const live = events.flatMap((event) => (event.type === "timeline" ? [event.item] : []));
    const running = {
      type: "tool_call",
      callId: runId + ":active",
      name: "read",
      status: "running",
      error: null,
      detail: { type: "read", filePath: "test.txt" },
      metadata: { cursorSdk: { projection: 3, input: tool.args, output: null } },
    };
    const canceledTool = { ...running, status: "canceled" };
    expect(
      live.map((item) => AgentTimelineItemPayloadSchema.parse(JSON.parse(JSON.stringify(item)))),
    ).toEqual([
      { type: "user_message", text: "first", messageId: expect.stringMatching(/:user$/) },
      { type: "reasoning", text: thinking.text },
      running,
      canceledTool,
    ]);
    const replay = await Array.fromAsync(session.streamHistory());
    const turnId = events.find((event) => event.type === "turn_started")?.turnId;
    expect(replay).toEqual(
      live.map((item) => ({
        type: "timeline",
        provider,
        turnId,
        timestamp: expect.any(String),
        item,
      })),
    );
    await session.run("replacement");
    expect(send.mock.calls.map(([prompt]) => prompt.text)).toEqual(["first", "replacement"]);
    await session.close();
  });
  it("keeps an explicit Queue held when native join cannot confirm Stop", async () => {
    const { client, config, send } = fixture();
    const logger = pino({ level: "silent" });
    const manager = new AgentManager({
      clients: { [provider]: client },
      logger,
      rescueTimeouts: { interruptSessionMs: 100 },
    });
    const release = Promise.withResolvers<void>();
    const run = {
      ...makeRun([], { id: runId, status: "cancelled" }),
      status: "running",
      stream: async function* () {
        await release.promise;
        yield { ...eventIds, type: "status", status: "CANCELLED" } satisfies SDKMessage;
      },
      cancel: async () => release.resolve(),
      wait: async () => {
        throw new Error("SDK failed to join the tool controller");
      },
    };
    send.mockResolvedValue(run);
    const agent = await manager.createAgent(config, undefined, { workspaceId: undefined });
    await expect(startAgentRun(manager, agent.id, "first", logger)).resolves.toMatchObject({
      disposition: "turn_started",
    });
    await manager.waitForAgentRunStart(agent.id);
    expect(send).toHaveBeenCalledOnce();
    await expect(
      startAgentRun(manager, agent.id, "explicit queue", logger, {
        activeTurnBehavior: "queue",
      }),
    ).resolves.toMatchObject({ disposition: "queued" });
    expect((await manager.cancelAgentRun(agent.id)).status).toBe("refused");
    expect(manager.hasInFlightRun(agent.id)).toBe(true);
    expect(hasHeldMessages(manager, agent.id)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

it.each([
  [401, "invalid_key"],
  [403, "catalog_forbidden"],
  [429, "catalog_rate_limited"],
] as const)("publishes only a safe catalog error for HTTP %i", async (status, code) => {
  const sdk = `export class CursorSdkError extends Error { status = ${status}; }
    export const Cursor = { models: { list: async ({ apiKey }) => {
      throw new CursorSdkError(apiKey);
    } } };`;
  const result = listCursorModels(
    "fake-credential",
    new AbortController().signal,
    "data:text/javascript," + encodeURIComponent(sdk),
  );
  await expect(result).rejects.toMatchObject({
    code,
    status,
    message: expect.not.stringContaining("fake-credential"),
  });
});

it("aborts a stalled model catalog worker", async () => {
  const name = "cursor-sdk-model-test-" + crypto.randomUUID();
  const channel = new BroadcastChannel(name);
  const controller = new AbortController();
  const started = Promise.withResolvers<unknown>();
  channel.addEventListener("message", (event) => started.resolve(event.data), { once: true });
  const sdk = `import { BroadcastChannel } from "node:worker_threads";
    export const Cursor = { models: { list: async ({ apiKey }) => {
      const channel = new BroadcastChannel(${JSON.stringify(name)});
      channel.postMessage(apiKey);
      return new Promise(() => {});
    } } };`;
  const result = listCursorModels(
    "fake-credential",
    controller.signal,
    "data:text/javascript," + encodeURIComponent(sdk),
  );
  try {
    await expect(started.promise).resolves.toBe("fake-credential");
    controller.abort(new Error("catalog deadline"));
    await expect(result).rejects.toThrow("catalog deadline");
  } finally {
    channel.close();
    controller.abort();
  }
});

it("clears an SDK first turn reservation on interactive resume without clearing a later run", async () => {
  const { Agent, JsonlLocalAgentStore, createAgentPlatform } = await import("@cursor/sdk");
  const root = await mkdtemp(join(tmpdir(), "paseo-cursor-reservation-"));
  try {
    const cwd = await realpath(root);
    const storeDir = join(cwd, "store");
    await mkdir(storeDir);
    const store = new JsonlLocalAgentStore(storeDir);
    const local = { cwd, store };
    const agent = await Agent.create({ local });
    await agent[Symbol.asyncDispose]();
    const id = agent.agentId;
    const platform = await createAgentPlatform({ localStore: store, workspaceRef: cwd });
    await expect(platform.store.createFollowUpRun(id, {})).rejects.toThrow(
      "already has active run",
    );
    const reserved = (await store.runs.list({ filter: { agentIds: [id] } })).items[0];
    await clearUnusedCursorReservation(Agent, store, id, cwd);
    expect((await store.runs.get({ agentId: id, runId: reserved.runId }))?.status).toBe(
      "cancelled",
    );
    const resumed = await Agent.resume(id, { local });
    expect(resumed.agentId).toBe(id);
    const next = await platform.store.createFollowUpRun(id, {});
    await clearUnusedCursorReservation(Agent, store, id, cwd);
    expect((await store.agents.get({ agentId: id }))?.activeRunId).toBe(next.runId);
    await resumed[Symbol.asyncDispose]();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps the canonical model and parameters when a new account changes its aliases", async () => {
  vi.stubEnv("CURSOR_API_KEY", "");
  const { config, load, sdk, agent, send, storePath } = fixture();
  const fast = "cursor_model_fast";
  const accountModel = (values: string[], aliases?: string[]): SDKModel => ({
    id: "default",
    displayName: "Auto",
    aliases,
    parameters: [{ id: "fast", values: values.map((value) => ({ value })) }],
    variants: [{ isDefault: true, displayName: "Fast", params: [{ id: "fast", value: "true" }] }],
  });
  const catalogs = {
    original: [
      { id: "auto-smart", displayName: "Auto", aliases: ["default"] },
      accountModel(["true", "false"], ["auto"]),
    ],
    replacement: [
      { id: "auto-smart", displayName: "Auto", aliases: ["auto"] },
      accountModel(["true"]),
    ],
    unavailable: [{ id: "auto-smart", displayName: "Auto", aliases: ["auto"] }],
  };
  let key: keyof typeof catalogs = "original";
  const catalog = vi.fn(async (apiKey: string) => catalogs[apiKey as keyof typeof catalogs]);
  const client = new CursorSdkAgentClient(
    undefined,
    load,
    catalog,
    async () => key,
    storePath,
    emptyCostFetcher,
    jsonlStore,
  );
  const session = await client.createSession({ ...config, model: "default" });
  try {
    const result = makeRun([], { id: runId, status: "finished" });
    const replacementSend = vi.fn().mockResolvedValue(result);
    send.mockResolvedValue(result);
    sdk.Agent.resume.mockResolvedValue({ ...agent, send: replacementSend });
    await session.run("original account");
    expect(send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        model: { id: "auto", params: [{ id: "fast", value: "true" }] },
      }),
    );

    await session.applyOptions?.({ [fast]: false });
    key = "replacement";
    await expect(session.startTurn("unsupported selected Fast")).rejects.toThrow(
      "Unsupported Cursor SDK model option",
    );
    await session.interrupt();
    expect(sdk.Agent.resume).not.toHaveBeenCalled();
    expect(agent[Symbol.asyncDispose]).not.toHaveBeenCalled();
    await expect(session.applyOptions?.({ [fast]: false })).rejects.toThrow(
      "Unsupported Cursor SDK model option",
    );
    await session.applyOptions?.({ [fast]: true });
    await session.run("rotated account");
    await session.run("same rotated account again");
    const selection = { id: "default", params: [{ id: "fast", value: "true" }] };
    expect(sdk.Agent.resume).toHaveBeenCalledExactlyOnceWith(
      agentId,
      expect.objectContaining({ apiKey: "replacement", model: selection }),
    );
    expect(replacementSend.mock.calls.map((call) => call[1].model)).toEqual([selection, selection]);
    expect(catalog.mock.calls.map(([apiKey]) => apiKey)).toEqual(["original", "replacement"]);
    expect((await session.getRuntimeInfo()).model).toBe("default");
    expect(session.controls?.[0]).toMatchObject({ choices: [{ value: "true" }] });

    key = "unavailable";
    await expect(session.startTurn("unavailable account")).rejects.toThrow("unavailable");
    await session.interrupt();
    expect(sdk.Agent.resume).toHaveBeenCalledOnce();
    expect(replacementSend).toHaveBeenCalledTimes(2);
  } finally {
    await session.close();
    vi.unstubAllEnvs();
  }
});

it("coalesces SDK question callback replay and fences a stopped turn", async () => {
  const emit = vi.fn();
  const questions = new CursorQuestions(emit);
  const controller = new AbortController();
  const tool = questions.tool(controller.signal);
  const input = {
    questions: [{ question: "Pick one", options: ["Yes", "Maybe"], is_multi_select: true }],
  };
  const context = { sessionId: "task-session", toolCallId: "same-call" };

  const malformed = { questions: [{ question: "Pick one", options: [true, false] }] };
  const invalid = await tool.execute(malformed, context);
  expect(invalid).toMatchObject({ isError: true });
  expect(JSON.stringify(invalid)).toContain("questions[0].options[0]");
  const answer = tool.execute(input, context);
  const changed = { questions: [{ ...input.questions[0], question: "A different question" }] };
  expect(tool.execute(input, context)).toBe(answer);
  expect(await tool.execute(changed, context)).toMatchObject({ isError: true });
  const [request] = questions.requests();
  expect(request.title).toBe("Pick one");
  expect(request.input?.questions).toEqual([
    {
      header: "Question 1",
      question: "Pick one",
      options: [{ label: "Yes" }, { label: "Maybe" }],
      multiSelect: true,
      allowOther: true,
    },
  ]);
  expect(emit).toHaveBeenCalledTimes(1);
  expect(() =>
    questions.respond(request.id, {
      behavior: "allow",
      updatedInput: { answers: { Wrong: "No" } },
    }),
  ).toThrow("valid answer");
  expect(questions.requests()).toEqual([request]);
  questions.respond(request.id, {
    behavior: "allow",
    updatedInput: { answers: { "Question 1": "Yes, My write-in" } },
  });
  expect(await answer).toEqual({ answers: { "Question 1": "Yes, My write-in" } });
  expect(tool.execute(input, context)).toBe(answer);
  expect(await tool.execute(changed, context)).toMatchObject({ isError: true });

  const other = tool.execute(input, { ...context, sessionId: "another-task" });
  const [pending] = questions.requests();
  controller.abort();
  expect(await other).toMatchObject({ isError: true });
  expect(questions.requests()).toEqual([]);
  expect(() => questions.respond(pending.id, { behavior: "allow" })).toThrow("no longer pending");
  expect(await tool.execute(input, context)).toMatchObject({ isError: true });
});

it("accepts dual header and question-text keys from the app form and normalizes to headers", async () => {
  const emit = vi.fn();
  const questions = new CursorQuestions(emit);
  const controller = new AbortController();
  const tool = questions.tool(controller.signal);
  const q1 = "What should SPIRIT.md frame?";
  const q2 = "How should the fork relate to upstream?";
  const q3 = "Which arenas sit at the center?";
  const input = {
    questions: [
      { question: q1, options: ["Both", "Fork charter"] },
      { question: q2, options: ["Upstream-first", "Workloads-first"] },
      { question: q3, options: ["Compiler", "Kernel", "Loop"], is_multi_select: true },
    ],
  };

  const result = tool.execute(input, { sessionId: "app-form", toolCallId: "multi-1" });
  const [request] = questions.requests();

  expect(() =>
    questions.respond(request.id, {
      behavior: "allow",
      updatedInput: {
        answers: {
          "Question 1": "Both",
          [q1]: "Both",
          "Question 2": "Upstream-first",
          [q2]: "Upstream-first",
          "Question 3": "Compiler, Kernel",
          [q3]: "Compiler, Kernel",
          Extra: "Unexpected",
        },
      },
    }),
  ).toThrow("valid answer");
  expect(() =>
    questions.respond(request.id, {
      behavior: "allow",
      updatedInput: {
        answers: {
          "Question 1": "Both",
          [q1]: "Fork charter",
          "Question 2": "Upstream-first",
          [q2]: "Upstream-first",
          "Question 3": "Compiler, Kernel",
          [q3]: "Compiler, Kernel",
        },
      },
    }),
  ).toThrow("valid answer");
  expect(questions.requests()).toEqual([request]);

  questions.respond(request.id, {
    behavior: "allow",
    updatedInput: {
      answers: {
        "Question 1": "Both",
        [q1]: "Both",
        "Question 2": "Upstream-first",
        [q2]: "Upstream-first",
        "Question 3": "Compiler, Kernel",
        [q3]: "Compiler, Kernel",
      },
    },
  });
  expect(await result).toEqual({
    answers: {
      "Question 1": "Both",
      "Question 2": "Upstream-first",
      "Question 3": "Compiler, Kernel",
    },
  });
  expect(emit).toHaveBeenLastCalledWith({
    type: "permission_resolved",
    provider,
    requestId: request.id,
    resolution: {
      behavior: "allow",
      updatedInput: {
        answers: {
          "Question 1": "Both",
          "Question 2": "Upstream-first",
          "Question 3": "Compiler, Kernel",
        },
      },
    },
  });
  expect(questions.requests()).toEqual([]);

  const overlapResult = tool.execute(
    {
      questions: [
        { question: "Question 2", options: ["Alpha", "Beta"] },
        { question: "Same?", options: ["One", "Two"] },
        { question: "Same?", options: ["Three", "Four"] },
      ],
    },
    { sessionId: "app-form", toolCallId: "overlap-1" },
  );
  const [overlapRequest] = questions.requests();
  questions.respond(overlapRequest.id, {
    behavior: "allow",
    updatedInput: {
      answers: {
        "Question 1": "Alpha",
        "Question 2": "One",
        "Question 3": "Four",
        "Same?": "Four",
      },
    },
  });
  expect(await overlapResult).toEqual({
    answers: {
      "Question 1": "Alpha",
      "Question 2": "One",
      "Question 3": "Four",
    },
  });
});

test("rewind moves the session to a fork and sends the next prompt there", async () => {
  const storePath = await mkdtemp(join(tmpdir(), "paseo-cursor-rewind-"));
  stores.push(storePath);
  const cwd = await realpath(process.cwd());
  const realSdk = await import("@cursor/sdk");
  const store = new realSdk.JsonlLocalAgentStore(storePath);
  const time = Date.UTC(2026, 10, 21);
  const ref = (rootBlobId: string) => ({ schemaVersion: 1 as const, rootBlobId });
  await store.agents.create({
    agent: {
      agentId,
      cwd,
      status: "idle",
      createdAt: time,
      updatedAt: time,
      latestCheckpoint: ref("b2"),
    },
  });
  const journal = new CursorTurnJournal(storePath, agentId);
  for (const [turn, start, latest] of [
    [1, null, "b1"],
    [2, "b1", "b2"],
  ] as const) {
    await store.checkpoints.create({ agentId, blobId: latest, data: new Uint8Array([turn]) });
    await store.runs.create({
      run: {
        agentId,
        runId: `run-${turn}`,
        turnNumber: turn,
        status: "finished",
        createdAt: time + turn,
        updatedAt: time + turn,
        startedAt: time + turn,
        endedAt: time + turn,
        startCheckpointRef: start && ref(start),
        latestCheckpointRef: ref(latest),
      },
    });
    const record: CursorHistoryTurn = {
      id: `turn-${turn}`,
      nativeRunId: `run-${turn}`,
      createdAt: new Date(time + turn).toISOString(),
      user: { type: "user_message", text: `prompt ${turn}`, messageId: `message-${turn}` },
      steers: [],
      joined: true,
      terminal: { status: "finished" },
    };
    await journal.admit(record, record.user.text);
  }
  const agents = new Map<string, { agentId: string; send: ReturnType<typeof vi.fn> }>();
  const open = (id: string) => {
    const agent = {
      agentId: id,
      send: vi.fn(async () => makeRun([], { id: `run-next-${id}`, status: "finished" })),
      [Symbol.asyncDispose]: vi.fn(async () => {}),
    };
    agents.set(id, agent);
    return agent;
  };
  const sdk = {
    ...realSdk,
    JsonlLocalAgentStore: function JsonlLocalAgentStore() {
      return store;
    },
    Agent: {
      create: vi.fn(),
      resume: vi.fn(async (id: string) => open(id)),
      cancelRun: vi.fn(),
      messages: { list: vi.fn(async () => []) },
    },
  };
  const client = new CursorSdkAgentClient(
    { env: { CURSOR_API_KEY: "test-key" } },
    vi.fn(async () => sdk) as unknown as NonNullable<
      ConstructorParameters<typeof CursorSdkAgentClient>[1]
    >,
    vi.fn(async () => [model]),
    undefined,
    storePath,
    emptyCostFetcher,
    jsonlStore,
  );
  const session = await client.resumeSession(
    { provider, sessionId: agentId, nativeHandle: agentId, metadata: { cwd } },
    { model: "model" },
    { agentId: "paseo-test" },
  );
  try {
    await session.revertConversation!({ messageId: "message-2" });
    const forkId = session.id!;
    expect(forkId).not.toBe(agentId);
    expect(session.describePersistence()).toMatchObject({
      sessionId: forkId,
      nativeHandle: forkId,
    });
    expect((await store.agents.get({ agentId: forkId }))?.latestCheckpoint).toEqual(ref("b1"));
    expect(agents.get(agentId)?.[Symbol.asyncDispose]).toHaveBeenCalled();
    const history = (await Array.fromAsync(session.streamHistory())).flatMap((event) =>
      event.type === "timeline" && event.item.type === "user_message" ? [event.item.text] : [],
    );
    expect(history).toEqual(["prompt 1"]);

    await session.run("next");
    expect(agents.get(forkId)?.send).toHaveBeenCalledOnce();
    const prompt = agents.get(forkId)?.send.mock.calls[0][0].text;
    expect(prompt).toContain("Paseo agent paseo-test");
    expect(prompt).toContain(`Cursor SDK session ${forkId}`);
    expect(prompt).not.toContain(agentId);
    expect(agents.get(agentId)?.send).not.toHaveBeenCalled();
    expect((await store.agents.get({ agentId }))?.latestCheckpoint).toEqual(ref("b2"));
  } finally {
    await session.close();
  }
});

test("reports model context limits in catalog, forwards model-call-completed deltas, and emits max updates on model/option changes", async () => {
  const realSdk = await import("@cursor/sdk");
  const storePath = await mkdtemp(join(tmpdir(), "paseo-cursor-context-"));
  stores.push(storePath);
  const cwd = await mkdtemp(join(tmpdir(), "paseo-cursor-context-cwd-"));
  stores.push(cwd);

  const neonModel: SDKModel = {
    id: "gemini-4-neon",
    displayName: "Gemini 4 Neon",
    parameters: [{ id: "context", values: [{ value: "300k" }, { value: "1m" }] }],
    variants: [
      { displayName: "300K", isDefault: true, params: [{ id: "context", value: "300k" }] },
      { displayName: "1M", params: [{ id: "context", value: "1m" }] },
    ],
  };
  const autoModel: SDKModel = { id: "default", displayName: "Auto", aliases: ["auto"] };

  const store = new realSdk.JsonlLocalAgentStore(storePath);
  const contextAgentId = "agent-context-test";
  await store.agents.create({
    agent: {
      agentId: contextAgentId,
      cwd,
      status: "idle",
      activeRunId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  });

  const nativeSend = vi.fn(
    async (_input: unknown, options?: { onDelta?: (arg: { update: unknown }) => void }) => {
      options?.onDelta?.({
        update: {
          type: "model-call-completed",
          modelCallId: "mc-1",
          usage: {
            inputTokens: 8_000,
            outputTokens: 500,
            cacheReadTokens: 4_000,
            cacheWriteTokens: 0,
          },
        },
      });
      options?.onDelta?.({
        update: {
          type: "model-call-completed",
          modelCallId: "mc-2",
          usage: {
            inputTokens: 11_000,
            outputTokens: 600,
            cacheReadTokens: 8_000,
            cacheWriteTokens: 0,
          },
        },
      });
      return makeRun([], {
        id: "run-ctx-1",
        status: "finished",
        usage: {
          inputTokens: 19_000,
          cacheReadTokens: 12_000,
          cacheWriteTokens: 0,
          outputTokens: 1_100,
          totalTokens: 20_100,
        },
      });
    },
  );

  const sdk = {
    ...realSdk,
    JsonlLocalAgentStore: function JsonlLocalAgentStore() {
      return store;
    },
    Agent: {
      create: vi.fn(async () => ({
        agentId: contextAgentId,
        send: nativeSend,
        [Symbol.asyncDispose]: vi.fn(async () => {}),
      })),
      resume: vi.fn(),
      cancelRun: vi.fn(),
      messages: { list: vi.fn(async () => []) },
    },
  };
  const client = new CursorSdkAgentClient(
    { env: { CURSOR_API_KEY: "test-key" } },
    vi.fn(async () => sdk) as unknown as NonNullable<
      ConstructorParameters<typeof CursorSdkAgentClient>[1]
    >,
    vi.fn(async () => [neonModel, autoModel]),
    undefined,
    storePath,
    emptyCostFetcher,
    jsonlStore,
  );

  const catalog = await client.fetchCatalog({});
  expect(catalog.models.find((m) => m.id === "gemini-4-neon")?.contextWindowMaxTokens).toBe(
    300_000,
  );
  expect(catalog.models.find((m) => m.id === "default")?.contextWindowMaxTokens).toBeUndefined();

  const session = await client.createSession({ provider, cwd, model: "gemini-4-neon" });
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  try {
    const result = await session.run("inspect context");
    expect(result.usage).toMatchObject({
      contextWindowUsedTokens: 11_600,
      contextWindowMaxTokens: 300_000,
    });

    events.length = 0;
    await session.applyOptions!({ cursor_model_context: "1m" });
    expect(events).toContainEqual({
      type: "usage_updated",
      provider,
      sessionOnly: true,
      usage: { contextWindowMaxTokens: 1_000_000 },
    });
    expect(await session.readLastUsage!()).toMatchObject({
      contextWindowUsedTokens: 11_600,
      contextWindowMaxTokens: 1_000_000,
    });

    events.length = 0;
    await session.setModel("auto");
    expect(events).toContainEqual({
      type: "usage_updated",
      provider,
      sessionOnly: true,
      usage: {},
      clearContextWindowMax: true,
    });
    expect((await session.readLastUsage!())?.contextWindowMaxTokens).toBeUndefined();
  } finally {
    await session.close();
  }
});

test("history-mode resume honors updated cursor_model_context and auto model without reverting to turn max", async () => {
  const realSdk = await import("@cursor/sdk");
  const storePath = await mkdtemp(join(tmpdir(), "paseo-cursor-history-ctx-"));
  stores.push(storePath);
  const cwd = await mkdtemp(join(tmpdir(), "paseo-cursor-history-ctx-cwd-"));
  stores.push(cwd);

  const histAgentId = "agent-history-ctx";
  const store = new realSdk.JsonlLocalAgentStore(storePath);
  await store.agents.create({
    agent: {
      agentId: histAgentId,
      cwd,
      status: "idle",
      activeRunId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  });
  const journal = new CursorTurnJournal(storePath, histAgentId);
  await journal.admit(
    {
      id: "turn-1",
      nativeRunId: "run-1",
      createdAt: new Date().toISOString(),
      user: { type: "user_message", text: "hi", messageId: "m1" },
      steers: [],
      joined: true,
      terminal: { status: "finished" },
      lastUsage: {
        inputTokens: 5_000,
        outputTokens: 500,
        totalTokens: 5_500,
        contextWindowUsedTokens: 5_500,
        contextWindowMaxTokens: 300_000,
      },
    },
    "hi",
  );

  const sdk = {
    ...realSdk,
    JsonlLocalAgentStore: function JsonlLocalAgentStore() {
      return store;
    },
    Agent: {
      create: vi.fn(),
      resume: vi.fn(),
      cancelRun: vi.fn(),
      messages: { list: vi.fn(async () => []) },
    },
  };
  const client = new CursorSdkAgentClient(
    { env: { CURSOR_API_KEY: "test-key" } },
    vi.fn(async () => sdk) as unknown as NonNullable<
      ConstructorParameters<typeof CursorSdkAgentClient>[1]
    >,
    vi.fn(async () => []),
    undefined,
    storePath,
    emptyCostFetcher,
    jsonlStore,
  );
  const handle = {
    provider,
    sessionId: histAgentId,
    nativeHandle: histAgentId,
    metadata: { cwd },
  };

  const session1m = await client.resumeSession(
    handle,
    { model: "gemini-4-neon", providerOptions: { cursor_model_context: "1m" } },
    undefined,
    { purpose: "history" },
  );
  expect(await session1m.readLastUsage!()).toMatchObject({
    contextWindowUsedTokens: 5_500,
    contextWindowMaxTokens: 1_000_000,
  });

  const sessionAuto = await client.resumeSession(
    handle,
    { model: "auto", providerOptions: {} },
    undefined,
    { purpose: "history" },
  );
  const autoUsage = await sessionAuto.readLastUsage!();
  expect(autoUsage?.contextWindowUsedTokens).toBe(5_500);
  expect(autoUsage?.contextWindowMaxTokens).toBeUndefined();
});

test("tracks session cost across turns and preserves ancestor cost after rewind without storing totalCostUsd in turn journals", async () => {
  const realSdk = await import("@cursor/sdk");
  const storePath = await mkdtemp(join(tmpdir(), "paseo-cursor-cost-agent-"));
  stores.push(storePath);
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "paseo-cursor-cost-agent-cwd-"));
  stores.push(cwd);

  const costAgentId = "agent-cost-root";
  const store = new realSdk.JsonlLocalAgentStore(storePath);
  const now = Date.now();
  await store.agents.create({
    agent: {
      agentId: costAgentId,
      cwd,
      status: "idle",
      activeRunId: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  await store.runs.create({
    run: {
      agentId: costAgentId,
      runId: "run-cost-1",
      requestId: "req-cost-1",
      turnNumber: 1,
      status: "finished",
      createdAt: now,
      updatedAt: now + 1_000,
      startedAt: now,
      endedAt: now + 1_000,
      usage: {
        inputTokens: 1_000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 1_200,
      },
      startCheckpointRef: null,
      latestCheckpointRef: null,
    },
  });

  const costFetcher = {
    fetchWindow: vi.fn(async ({ conversationIds }: { conversationIds: ReadonlySet<string> }) => ({
      complete: true,
      events: conversationIds.has(costAgentId)
        ? [
            {
              eventId: "ev-cost-1",
              conversationId: costAgentId,
              cents: 147,
              accountedTokens: 5_000,
            },
          ]
        : [],
    })),
  };

  const sdk = {
    ...realSdk,
    JsonlLocalAgentStore: function JsonlLocalAgentStore() {
      return store;
    },
    Agent: {
      create: vi.fn(),
      resume: vi.fn(async (id: string) => ({
        agentId: id,
        send: vi.fn(async () => makeRun([], { id: "run-cost-1", status: "finished" })),
        [Symbol.asyncDispose]: vi.fn(async () => {}),
      })),
      cancelRun: vi.fn(),
      messages: { list: vi.fn(async () => []) },
    },
  };

  const client = new CursorSdkAgentClient(
    { env: { CURSOR_API_KEY: "test-key" } },
    vi.fn(async () => sdk) as unknown as NonNullable<
      ConstructorParameters<typeof CursorSdkAgentClient>[1]
    >,
    vi.fn(async () => [{ id: "model", displayName: "Model" }]),
    undefined,
    storePath,
    costFetcher,
    jsonlStore,
  );
  const session = await client.resumeSession(
    { provider, sessionId: costAgentId, nativeHandle: costAgentId, metadata: { cwd } },
    { model: "model" },
  );
  const costEvents: AgentStreamEvent[] = [];
  session.subscribe((event) => {
    if (event.type === "usage_updated" && event.usage.totalCostUsd !== undefined) {
      costEvents.push(event);
    }
  });
  try {
    await vi.waitFor(() => {
      expect(costEvents).toContainEqual({
        type: "usage_updated",
        provider,
        usage: { totalCostUsd: 1.47 },
        turnId: undefined,
        sessionOnly: true,
      });
    });
    // Per-turn journal must not store totalCostUsd (F3).
    const read = await session.readLastUsage!();
    expect(read?.totalCostUsd).toBeUndefined();
  } finally {
    await session.close();
  }
});
