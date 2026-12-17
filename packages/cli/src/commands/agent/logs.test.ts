import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type {
  ConnectionState,
  DaemonClient,
  FetchAgentTimelinePayload,
  TimelineSubscription,
} from "@getpaseo/client/internal/daemon-client";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client-core";
import { followTimeline, type TimelineFollowRecord } from "../../utils/timeline-follow.js";
import { createTimelineFollowOutput } from "../../utils/timeline-follow-output.js";
import { toCommandError } from "../../output/index.js";
import {
  createFollowTranscriptWriter,
  formatAgentActivityTranscript,
  fetchOneShotTimelineItems,
  runFollowMode,
  parseTimelineOptions,
} from "./logs.js";

function page(seq: number, hasOlder: boolean): FetchAgentTimelinePayload {
  return {
    requestId: "request",
    agentId: "agent",
    agent: null,
    direction: "tail",
    projection: "projected",
    epoch: "epoch",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
    startCursor: { epoch: "epoch", seq },
    endCursor: { epoch: "epoch", seq },
    hasOlder,
    hasNewer: false,
    error: null,
    entries: [
      {
        provider: "codex",
        item: { type: "user_message", text: `row ${seq}` },
        timestamp: "2026-01-01T00:00:00Z",
        seqStart: seq,
        seqEnd: seq,
        sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
        collapsed: [],
      },
    ],
  };
}

describe("one-shot timeline paging", () => {
  it("retries only oversized pages at the same cursor with a smaller limit", async () => {
    const requests: Array<Parameters<DaemonClient["fetchAgentTimeline"]>[1]> = [];
    const client = {
      async fetchAgentTimeline(
        _agentId: string,
        options?: Parameters<DaemonClient["fetchAgentTimeline"]>[1],
      ) {
        requests.push(options);
        if (requests.length === 1) return page(3, true);
        if (requests.length === 2) throw new Error("Logical message too large");
        return page(1, false);
      },
    };
    expect(await fetchOneShotTimelineItems(client, "agent", undefined, undefined)).toEqual([
      { type: "user_message", text: "row 1" },
      { type: "user_message", text: "row 3" },
    ]);
    expect(
      requests.map((request) => [request?.direction, request?.limit, request?.cursor]),
    ).toEqual([
      ["tail", 200, undefined],
      ["before", 200, { epoch: "epoch", seq: 3 }],
      ["before", 100, { epoch: "epoch", seq: 3 }],
    ]);
  });

  it("fails promptly if a single-row page is still oversized", async () => {
    let calls = 0;
    const client = {
      async fetchAgentTimeline() {
        calls++;
        throw new Error("Logical message too large");
      },
    };
    await expect(fetchOneShotTimelineItems(client, "agent", undefined, 1)).rejects.toThrow(
      "even at limit 1",
    );
    expect(calls).toBe(1);
  });

  it("does not retry other errors", async () => {
    let calls = 0;
    const client = {
      async fetchAgentTimeline() {
        calls++;
        throw new Error("disconnected");
      },
    };
    await expect(fetchOneShotTimelineItems(client, "agent", undefined, undefined)).rejects.toThrow(
      "disconnected",
    );
    expect(calls).toBe(1);
  });
  it.each([
    ["zero", { ...page(2, true), startCursor: { epoch: "epoch", seq: 0 } }],
    [
      "unsafe",
      { ...page(2, true), startCursor: { epoch: "epoch", seq: Number.MAX_SAFE_INTEGER + 1 } },
    ],
    ["wrong epoch", { ...page(2, true), startCursor: { epoch: "other", seq: 2 } }],
    ["past first row", { ...page(2, true), startCursor: { epoch: "epoch", seq: 3 } }],
    ["missing", { ...page(2, true), startCursor: null }],
    ["reset", { ...page(2, true), reset: true }],
    ["stale", { ...page(2, true), staleCursor: true }],
    ["gap", { ...page(2, true), gap: true }],
  ])("rejects %s on the first page", async (_name, response) => {
    const client = { fetchAgentTimeline: async () => response };
    await expect(
      fetchOneShotTimelineItems(client, "agent", undefined, undefined),
    ).rejects.toThrow();
  });

  it("rejects a repeated cursor and an epoch change", async () => {
    for (const next of [page(2, true), { ...page(1, false), epoch: "other" }]) {
      const pages = [page(2, true), next];
      const client = { fetchAgentTimeline: async () => pages.shift()! };
      await expect(
        fetchOneShotTimelineItems(client, "agent", undefined, undefined),
      ).rejects.toThrow();
    }
  });

  it("keeps older matches when timestamps are not monotonic", async () => {
    const newer = {
      ...page(3, true),
      entries: [{ ...page(3, true).entries[0], timestamp: "2000-01-01T00:00:00Z" }],
    };
    const older = {
      ...page(1, false),
      entries: [{ ...page(1, false).entries[0], timestamp: "2100-01-01T00:00:00Z" }],
    };
    const pages = [newer, older];
    const client = { fetchAgentTimeline: async () => pages.shift()! };
    expect(
      await fetchOneShotTimelineItems(client, "agent", Date.parse("2050-01-01"), undefined),
    ).toEqual([{ type: "user_message", text: "row 1" }]);
  });
});

function collect(items: readonly AgentTimelineItem[], turnId?: string): string {
  let output = "";
  const writer = createFollowTranscriptWriter((chunk) => {
    output += chunk;
  });
  for (const item of items) {
    writer.push(item, turnId);
  }
  writer.end();
  return output;
}

describe("createFollowTranscriptWriter", () => {
  it("matches one-shot logs when reasoning and assistant text alternate", () => {
    const items: AgentTimelineItem[] = [
      { type: "reasoning", text: "Check " },
      { type: "reasoning", text: "the commands." },
      { type: "assistant_message", text: "I will list the commands.", messageId: "msg_1" },
      { type: "reasoning", text: "Then summarize." },
      { type: "assistant_message", text: "Done.", messageId: "msg_2" },
    ];

    expect(collect(items).trimEnd()).toBe(formatAgentActivityTranscript(items));
  });

  it("keeps a word that arrives split across fragments intact", () => {
    const output = collect([
      { type: "assistant_message", text: "the paseo-pr", messageId: "msg_1" },
      { type: "assistant_message", text: "-cycle label\n", messageId: "msg_1" },
    ]);

    expect(output).toBe("the paseo-pr-cycle label\n");
  });

  it("streams text as it arrives without inventing a line break", () => {
    const chunks: string[] = [];
    const writer = createFollowTranscriptWriter((chunk) => {
      chunks.push(chunk);
    });

    writer.push({
      type: "assistant_message",
      text: "first line",
      messageId: "msg_1",
    });
    expect(chunks.join("")).toBe("first line");

    writer.push({
      type: "assistant_message",
      text: "\nsecond",
      messageId: "msg_1",
    });
    expect(chunks.join("")).toBe("first line\nsecond");

    writer.push({
      type: "assistant_message",
      text: " line\n",
      messageId: "msg_1",
    });
    expect(chunks.join("")).toBe("first line\nsecond line");

    writer.end();
    expect(chunks.join("")).toBe("first line\nsecond line\n");
  });

  it("emits the same transcript the one-shot command prints for the same items", () => {
    const items: AgentTimelineItem[] = [
      {
        type: "assistant_message",
        text: "Plan for paseo-pr",
        messageId: "msg_1",
      },
      {
        type: "assistant_message",
        text: "-cycle:\n- build\n- test\n",
        messageId: "msg_1",
      },
      { type: "error", message: "boom" },
      { type: "assistant_message", text: "done", messageId: "msg_2" },
    ];

    expect(collect(items).trimEnd()).toBe(formatAgentActivityTranscript(items));
  });

  it("starts a new message when the messageId changes", () => {
    const output = collect([
      { type: "assistant_message", text: "first", messageId: "msg_1" },
      { type: "assistant_message", text: "second", messageId: "msg_2" },
    ]);

    expect(output).toBe("first\nsecond\n");
  });

  it("does not merge fragments across turns", () => {
    let output = "";
    const writer = createFollowTranscriptWriter((chunk) => {
      output += chunk;
    });

    writer.push({ type: "assistant_message", text: "first" }, "turn_1");
    writer.push({ type: "assistant_message", text: "second" }, "turn_2");
    writer.end();

    expect(output).toBe("first\nsecond\n");
  });

  it("prints one row per tool call when interleaved calls receive status updates", () => {
    const first = {
      type: "tool_call",
      callId: "a",
      name: "Bash",
      status: "running",
      detail: { type: "unknown", input: "ls", output: null },
      error: null,
    } as const;
    const second = { ...first, callId: "b" };
    const items: AgentTimelineItem[] = [first, second, { ...first, status: "completed" }];
    expect(collect(items)).toBe(collect([first, second]));
  });

  it("recognizes calls in the printed history and forgets them when the turn ends", () => {
    const call = {
      type: "tool_call",
      callId: "a",
      name: "Bash",
      status: "running",
      detail: { type: "unknown", input: "ls", output: null },
      error: null,
    } as const;
    const chunks: string[] = [];
    const writer = createFollowTranscriptWriter((chunk) => chunks.push(chunk), undefined, {
      items: [call],
      tailCount: 1,
    });
    writer.push({ ...call, status: "completed" });
    expect(chunks.join("")).toBe("[Bash]\n");
    writer.end();
    writer.push(call);
    expect(chunks.join("")).toBe("[Bash]\n[Bash]\n");
  });

  it.each([
    { tail: 2, expected: "[Bash]\n[Thought] Before after\n" },
    { tail: 1, expected: "[Thought] Before after\n[Bash]\n" },
  ])("uses the printed history when following with --tail $tail", ({ tail, expected }) => {
    const call = {
      type: "tool_call",
      callId: "a",
      name: "Bash",
      status: "running",
      detail: { type: "unknown", input: "ls", output: null },
      error: null,
    } as const;
    const history: AgentTimelineItem[] = [
      call,
      { type: "reasoning", text: "Before " },
      { type: "reasoning", text: "after" },
    ];
    let output = "";
    const writer = createFollowTranscriptWriter(
      (chunk) => {
        output += chunk;
      },
      undefined,
      { items: history, tailCount: tail },
    );
    writer.push({ ...call, status: "completed" });
    expect(output).toBe(expected);
  });

  it("prints the thought prefix once for a merged reasoning stream", () => {
    const output = collect([
      { type: "reasoning", text: "checking the" },
      { type: "reasoning", text: " lockfile\nthen the build\n" },
    ]);

    expect(output).toBe("[Thought] checking the lockfile\nthen the build\n");
  });

  it("keeps reasoning blocks separate across hidden timeline items", () => {
    let output = "";
    const writer = createFollowTranscriptWriter((chunk) => {
      output += chunk;
    }, "reasoning");
    writer.push({ type: "reasoning", text: "checking files" });
    writer.push({
      type: "tool_call",
      callId: "tool_1",
      name: "Bash",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: "ls", output: "files" },
    });
    writer.push({ type: "reasoning", text: "running tests" });
    writer.end();

    expect(output).toBe("[Thought] checking files\n[Thought] running tests\n");
  });

  it("keeps interior blank lines and drops trailing whitespace", () => {
    const output = collect([
      {
        type: "assistant_message",
        text: "  # Title\n\nBody\n\n  ",
        messageId: "msg_1",
      },
    ]);

    expect(output).toBe("# Title\n\nBody\n");
  });
});

function createFollowTestClient(overrides?: {
  initialState?: ConnectionState;
  fetchAgentTimeline?: DaemonClient["fetchAgentTimeline"];
  subscribeAgentTimeline?: DaemonClient["subscribeAgentTimeline"];
  emitDisconnectedOnClose?: boolean;
}) {
  let state: ConnectionState = overrides?.initialState ?? { status: "connected" };
  const listeners = new Set<(status: ConnectionState) => void>();
  let onTimeline: Parameters<DaemonClient["subscribeAgentTimeline"]>[1] | undefined;
  let unsubscribedTimeline = 0;
  let timelineSubscriptions = 0;
  let closeCalls = 0;
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const defaultReady = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const emitConnectionState = (next: ConnectionState) => {
    state = next;
    for (const listener of Array.from(listeners)) {
      listener(next);
    }
  };

  const defaultFetch: DaemonClient["fetchAgentTimeline"] = async () => ({
    ...page(1, false),
    entries: [],
  });

  const defaultSubscribe: DaemonClient["subscribeAgentTimeline"] = (_agentId, handler) => {
    onTimeline = handler;
    timelineSubscriptions++;
    const stop = Object.assign(
      () => {
        unsubscribedTimeline++;
      },
      {
        ready: defaultReady,
        release: async () => {
          unsubscribedTimeline++;
        },
        subscriptionId: "sub_1",
      },
    ) satisfies TimelineSubscription;
    return stop;
  };

  const client = {
    subscribeConnectionStatus(listener: (status: ConnectionState) => void) {
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
      };
    },
    fetchAgentTimeline: overrides?.fetchAgentTimeline ?? defaultFetch,
    subscribeAgentTimeline: overrides?.subscribeAgentTimeline ?? defaultSubscribe,
    async close() {
      closeCalls++;
      if (overrides?.emitDisconnectedOnClose) {
        emitConnectionState({ status: "disconnected", reason: "Client closed" });
      }
    },
  };

  return {
    client,
    emitConnectionState,
    emitTimeline: (message: Parameters<NonNullable<typeof onTimeline>>[0]) => onTimeline?.(message),
    resolveReady: () => resolveReady(),
    rejectReady: (error: unknown) => rejectReady(error),
    get connectionListenerCount() {
      return listeners.size;
    },
    get timelineSubscriptions() {
      return timelineSubscriptions;
    },
    get unsubscribedTimeline() {
      return unsubscribedTimeline;
    },
    get closeCalls() {
      return closeCalls;
    },
  };
}

function assertCleanDisconnectError(error: unknown) {
  expect(error).toEqual({
    code: "DAEMON_CONNECTION_LOST",
    message: expect.any(String),
    details: expect.any(String),
  });
  expect(error).not.toBeInstanceOf(Error);
  const commandError = toCommandError(error);
  expect(commandError).toEqual({
    code: "DAEMON_CONNECTION_LOST",
    message: expect.any(String),
    details: expect.any(String),
  });
  expect("name" in commandError).toBe(false);
  expect(String(commandError.details)).not.toMatch(/^\s+at\s+/m);
}

describe("runFollowMode", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { tail: "0", label: "no history" },
    { tail: "1", label: "last 1 entry" },
    { tail: "3", label: "last 3 entries" },
    { tail: undefined, label: "last 10 entries" },
  ])("prints the text follow notice on stdout for tail $tail", async ({ tail, label }) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const controller = new AbortController();
    const harness = createFollowTestClient();

    const run = runFollowMode({
      client: harness.client,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail },
      sinceTimestampMs: undefined,
      signal: controller.signal,
    });

    try {
      expect(harness.timelineSubscriptions).toBe(1);
      expect(log).not.toHaveBeenCalled();
      harness.resolveReady();
      await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
      expect(log).toHaveBeenCalledWith(`\n--- Following logs (${label}; Ctrl+C to stop) ---\n`);
      expect(error).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await run;
    }
  });

  it("stops cleanly without warning or stack trace when the daemon disconnects during history fetch", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    let rejectHistory!: (error: unknown) => void;
    const harness = createFollowTestClient({
      fetchAgentTimeline: () =>
        new Promise((_resolve, reject) => {
          rejectHistory = reject;
        }),
    });

    const runPromise = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
      sinceTimestampMs: undefined,
    });

    harness.resolveReady();
    await vi.waitFor(() => expect(rejectHistory).toBeTypeOf("function"));
    // Reproduce DaemonClientCore.handleTransportClosed: in-flight RPCs reject before disconnected state emits.
    rejectHistory(new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST"));
    harness.emitConnectionState({ status: "disconnected", reason: "Connection lost" });

    let caught: unknown;
    try {
      await runPromise;
    } catch (error) {
      caught = error;
    }

    assertCleanDisconnectError(caught);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Timeline gap"));
    expect(harness.timelineSubscriptions).toBe(1);
    expect(harness.closeCalls).toBe(1);
    expect(harness.connectionListenerCount).toBe(0);
  });

  it("reports an explicit gap if bootstrap history cannot be read", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const harness = createFollowTestClient({
      fetchAgentTimeline: async () => {
        throw new DaemonConnectionError("Request timed out", "DAEMON_REQUEST_TIMEOUT");
      },
    });

    const runPromise = runFollowMode({
      client: harness.client,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "1" },
      sinceTimestampMs: undefined,
    });
    harness.resolveReady();

    await expect(runPromise).rejects.toMatchObject({ code: "DAEMON_REQUEST_TIMEOUT" });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Timeline gap"));
    expect(harness.unsubscribedTimeline).toBe(1);
    expect(harness.closeCalls).toBe(1);
  });

  it("stops with DAEMON_CONNECTION_LOST when the daemon disconnects during subscription setup", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const harness = createFollowTestClient();

    const runPromise = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
      sinceTimestampMs: undefined,
    });

    await vi.waitFor(() => {
      expect(harness.timelineSubscriptions).toBe(1);
    });
    harness.emitConnectionState({ status: "disconnected", reason: "Connection lost" });

    let caught: unknown;
    try {
      await runPromise;
    } catch (error) {
      caught = error;
    }

    assertCleanDisconnectError(caught);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Timeline gap"));
    expect(harness.unsubscribedTimeline).toBe(1);
    expect(harness.closeCalls).toBe(1);
  });

  it("normalizes DAEMON_CONNECTION_LOST if subscription.ready rejects directly", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const harness = createFollowTestClient();

    const runPromise = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
      sinceTimestampMs: undefined,
    });

    await vi.waitFor(() => {
      expect(harness.timelineSubscriptions).toBe(1);
    });
    harness.rejectReady(new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST"));

    let caught: unknown;
    try {
      await runPromise;
    } catch (error) {
      caught = error;
    }

    assertCleanDisconnectError(caught);
    expect(harness.unsubscribedTimeline).toBe(1);
    expect(harness.closeCalls).toBe(1);
  });

  it("ignores transient reconnects and stops on terminal disconnect during live stream", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const harness = createFollowTestClient();

    const runPromise = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
      sinceTimestampMs: undefined,
    });

    await vi.waitFor(() => {
      expect(harness.timelineSubscriptions).toBe(1);
    });
    harness.resolveReady();
    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Following logs"));
    });

    harness.emitConnectionState({
      status: "disconnected",
      nextRetryAt: new Date(Date.now() + 1000).toISOString(),
    });
    await Promise.resolve();
    expect(harness.closeCalls).toBe(0);

    harness.emitConnectionState({ status: "disconnected", reason: "Daemon stopped" });

    let caught: unknown;
    try {
      await runPromise;
    } catch (error) {
      caught = error;
    }

    assertCleanDisconnectError(caught);
    expect(harness.unsubscribedTimeline).toBe(1);
    expect(harness.closeCalls).toBe(1);
    expect(harness.connectionListenerCount).toBe(0);
  });

  it("rejects immediately when the client is already terminally disconnected", async () => {
    let fetchCalls = 0;
    const harness = createFollowTestClient({
      initialState: { status: "disconnected", reason: "Already closed" },
      fetchAgentTimeline: async () => {
        fetchCalls++;
        return { ...page(1, false), entries: [] };
      },
    });

    let caught: unknown;
    try {
      await runFollowMode({
        client: harness.client as unknown as DaemonClient,
        agentId: "agent_1",
        options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
        sinceTimestampMs: undefined,
      });
    } catch (error) {
      caught = error;
    }

    assertCleanDisconnectError(caught);
    expect(fetchCalls).toBe(0);
    expect(harness.timelineSubscriptions).toBe(0);
    expect(harness.connectionListenerCount).toBe(0);
    expect(harness.closeCalls).toBe(1);
  });

  it("detaches the disconnect watcher before client.close() on clean stop", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const stopController = new AbortController();
    const harness = createFollowTestClient({ emitDisconnectedOnClose: true });

    const runPromise = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
      sinceTimestampMs: undefined,
      signal: stopController.signal,
    });

    await vi.waitFor(() => {
      expect(harness.timelineSubscriptions).toBe(1);
    });
    harness.resolveReady();
    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Following logs"));
    });

    stopController.abort();
    await expect(runPromise).resolves.toBeUndefined();
    expect(harness.unsubscribedTimeline).toBe(1);
    expect(harness.closeCalls).toBe(1);
    expect(harness.connectionListenerCount).toBe(0);
  });
});

describe("timeline follow coverage", () => {
  it("deduplicates bootstrap overlaps, paginates interleaved revisions, and applies continuity changes", async () => {
    const timestamp = "2026-01-01T00:00:00Z";
    const events: TimelineFollowRecord[] = [];
    const entry = (seq: number) => page(seq, false).entries[0];
    const tool = {
      ...entry(2),
      item: {
        type: "tool_call",
        name: "edit",
        callId: "edit-1",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "example", unifiedDiff: "+public" },
      } satisfies AgentTimelineItem,
      seqEnd: 5,
      sourceSeqRanges: [
        { startSeq: 2, endSeq: 2 },
        { startSeq: 5, endSeq: 5 },
      ],
    };
    const initial = Promise.withResolvers<FetchAgentTimelinePayload>();
    const replies = [
      initial.promise,
      Promise.resolve({ ...page(3, false), hasNewer: true, entries: [tool, entry(3)] }),
      Promise.resolve({
        ...page(5, false),
        window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
        entries: [tool, entry(4)],
      }),
      Promise.resolve({ ...page(1, false), reset: true, staleCursor: true, epoch: "next" }),
      Promise.resolve({
        ...page(1, false),
        epoch: "next",
        startCursor: { epoch: "next", seq: 1 },
        endCursor: { epoch: "next", seq: 1 },
        window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
      }),
      Promise.resolve({ ...page(8, false), epoch: "next", gap: true }),
    ];
    const fetchTimeline = vi.fn(async () => {
      const next = replies.shift();
      if (!next) throw new Error("unexpected read");
      return next;
    });
    const harness = createFollowTestClient({ fetchAgentTimeline: fetchTimeline });
    const run = followTimeline({
      client: harness.client,
      agentId: "agent",
      emit: (record) => events.push(record),
    });
    const rejection = run.catch((error: unknown) => error);
    harness.resolveReady();
    await vi.waitFor(() => expect(fetchTimeline).toHaveBeenCalledTimes(1));
    const live = (epoch: string, seq: number) =>
      harness.emitTimeline({
        type: "agent_stream",
        payload: {
          agentId: "agent",
          epoch,
          seq,
          timestamp,
          event: {
            type: "timeline",
            provider: "codex",
            item: entry(seq).item,
          },
        },
      });
    live("epoch", 1);
    live("epoch", 2);
    initial.resolve({ ...page(1, false), window: { minSeq: 1, maxSeq: 1, nextSeq: 2 } });
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events.map((record) => record.type)).toEqual(["timeline", "ready", "timeline"]);

    harness.emitTimeline({
      type: "agent.timeline.subscription_restored",
      payload: { agentId: "agent", subscriptionId: "new" },
    });
    live("epoch", 5);
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({ type: "reconnected", cursor: { seq: 5 } }),
    );
    expect(
      events.flatMap((record) => (record.type === "timeline" ? [record.cursor.seq] : [])),
    ).toEqual([1, 2, 3, 4, 5]);
    expect(events.at(-2)).toMatchObject({
      source: "replay",
      item: tool.item,
      seqStart: 2,
      seqEnd: 5,
    });

    harness.emitTimeline({
      type: "agent.timeline.rewind",
      payload: { agentId: "agent", epoch: "epoch", seq: 6, retireFromSeq: 2 },
    });
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({ type: "rewind", cursor: { seq: 6 }, retireFromSeq: 2 }),
    );

    harness.emitTimeline({
      type: "agent.timeline.replacement",
      payload: { agentId: "agent", epoch: "next" },
    });
    live("epoch", 6);
    live("next", 2);
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        type: "timeline",
        source: "live",
        cursor: { epoch: "next", seq: 2 },
      }),
    );
    expect(events.filter((record) => record.type === "replacement")).toEqual([
      { type: "replacement", cursor: { epoch: "next", seq: 0 } },
    ]);
    live("next", 8);
    expect(await rejection).toMatchObject({
      message: expect.stringContaining("no longer has the rows"),
    });
    expect(events.at(-1)).toMatchObject({ type: "gap", cursor: { epoch: "next", seq: 2 } });
    expect(harness.closeCalls).toBe(1);
  });

  it.each([0, 1])(
    "prints buffered rows in source order with a startup tail of %i",
    async (historyLimit) => {
      const initial = Promise.withResolvers<FetchAgentTimelinePayload>();
      const fetchAgentTimeline = vi.fn(() => initial.promise);
      const harness = createFollowTestClient({ fetchAgentTimeline });
      const controller = new AbortController();
      const records: TimelineFollowRecord[] = [];
      const result = followTimeline({
        client: harness.client,
        agentId: "agent",
        historyLimit,
        signal: controller.signal,
        emit: (record) => records.push(record),
      });
      try {
        // First transport dies before the first ack. The SDK only signals readiness
        // when the next transport acknowledges, without a subscription_restored event.
        harness.emitConnectionState({
          status: "disconnected",
          nextRetryAt: new Date().toISOString(),
        });
        harness.emitConnectionState({ status: "connected" });
        harness.resolveReady();
        await vi.waitFor(() => expect(fetchAgentTimeline).toHaveBeenCalledTimes(1));
        for (const seq of [1, 2, 3]) {
          harness.emitTimeline({
            type: "agent_stream",
            payload: {
              agentId: "agent",
              epoch: "epoch",
              seq,
              timestamp: "2026-01-01T00:00:00Z",
              event: {
                type: "timeline",
                provider: "codex",
                item: page(seq, false).entries[0].item,
              },
            },
          });
        }
        initial.resolve({ ...page(2, false), window: { minSeq: 1, maxSeq: 2, nextSeq: 3 } });
        await vi.waitFor(() => expect(records).toHaveLength(4));
        expect(records.map((record) => [record.type, record.cursor?.seq])).toEqual(
          historyLimit === 0
            ? [
                ["ready", 0],
                ["timeline", 1],
                ["timeline", 2],
                ["timeline", 3],
              ]
            : [
                ["timeline", 1],
                ["timeline", 2],
                ["ready", 2],
                ["timeline", 3],
              ],
        );
      } finally {
        controller.abort();
        await result;
      }
    },
  );

  it("discards the superseded buffered epoch after a startup replacement", async () => {
    const initial = Promise.withResolvers<FetchAgentTimelinePayload>();
    const fetchAgentTimeline = vi.fn(() => initial.promise);
    const harness = createFollowTestClient({ fetchAgentTimeline });
    const controller = new AbortController();
    const records: TimelineFollowRecord[] = [];
    const result = followTimeline({
      client: harness.client,
      agentId: "agent",
      historyLimit: 1,
      signal: controller.signal,
      emit: (record) => records.push(record),
    });
    const frame = (epoch: string, seq: number) =>
      harness.emitTimeline({
        type: "agent_stream",
        payload: {
          agentId: "agent",
          epoch,
          seq,
          timestamp: "2026-01-01T00:00:00Z",
          event: { type: "timeline", provider: "codex", item: page(seq, false).entries[0].item },
        },
      });
    try {
      harness.resolveReady();
      await vi.waitFor(() => expect(fetchAgentTimeline).toHaveBeenCalledTimes(1));
      frame("old", 5);
      harness.emitTimeline({
        type: "agent.timeline.replacement",
        payload: { agentId: "agent", epoch: "new" },
      });
      frame("new", 2);
      frame("new", 3);
      initial.resolve({
        ...page(2, false),
        epoch: "new",
        startCursor: { epoch: "new", seq: 2 },
        endCursor: { epoch: "new", seq: 2 },
        window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
      });
      await vi.waitFor(() => expect(records).toHaveLength(3));
      expect(
        records.map((record) => [record.type, record.cursor?.epoch, record.cursor?.seq]),
      ).toEqual([
        ["timeline", "new", 2],
        ["ready", "new", 2],
        ["timeline", "new", 3],
      ]);
    } finally {
      controller.abort();
      await result;
    }
  });

  it("deduplicates live positions included in a revised row from an older history page", async () => {
    const older = Promise.withResolvers<FetchAgentTimelinePayload>();
    const fetchAgentTimeline = vi
      .fn<DaemonClient["fetchAgentTimeline"]>()
      .mockResolvedValueOnce({ ...page(2, true), window: { minSeq: 1, maxSeq: 2, nextSeq: 3 } })
      .mockReturnValueOnce(older.promise);
    const harness = createFollowTestClient({ fetchAgentTimeline });
    const controller = new AbortController();
    const records: TimelineFollowRecord[] = [];
    const result = followTimeline({
      client: harness.client,
      agentId: "agent",
      historyLimit: 2,
      signal: controller.signal,
      emit: (record) => records.push(record),
    });
    const send = (seq: number) =>
      harness.emitTimeline({
        type: "agent_stream",
        payload: {
          agentId: "agent",
          epoch: "epoch",
          seq,
          timestamp: "2026-01-01T00:00:00Z",
          event: { type: "timeline", provider: "codex", item: page(seq, false).entries[0].item },
        },
      });
    try {
      harness.resolveReady();
      await vi.waitFor(() => expect(fetchAgentTimeline).toHaveBeenCalledTimes(2));
      send(3);
      send(4);
      older.resolve({
        ...page(1, false),
        entries: [
          {
            ...page(1, false).entries[0],
            seqEnd: 3,
            sourceSeqRanges: [
              { startSeq: 1, endSeq: 1 },
              { startSeq: 3, endSeq: 3 },
            ],
          },
        ],
      });
      await vi.waitFor(() => expect(records).toHaveLength(4));
      expect(records.map((record) => [record.type, record.cursor?.seq])).toEqual([
        ["timeline", 1],
        ["timeline", 2],
        ["ready", 2],
        ["timeline", 4],
      ]);
    } finally {
      controller.abort();
      await result;
    }
  });

  it("prints only the missing assistant suffix after replay across a steer", () => {
    const output: string[] = [];
    const emit = createTimelineFollowOutput({
      agentId: "agent",
      structured: false,
      printItem: (item) => {
        if (item.type === "assistant_message" || item.type === "user_message")
          output.push(item.text);
      },
      printLifecycle: () => {},
      notice: () => {},
    });
    const record = (seq: number, item: AgentTimelineItem) => ({
      type: "timeline" as const,
      source: "live" as const,
      cursor: { epoch: "epoch", seq },
      timestamp: "2026-01-01T00:00:00Z",
      turnId: "turn",
      item,
    });
    emit(record(1, { type: "assistant_message", text: "A", messageId: "message" }));
    emit(record(2, { type: "user_message", text: "steer" }));
    emit({
      ...record(3, { type: "assistant_message", text: "AB", messageId: "message" }),
      source: "replay",
      seqStart: 1,
      seqEnd: 3,
    });
    expect(output).toEqual(["A", "steer", "B"]);
  });

  it("publishes edit tool detail and permission identity while dropping private provider fields", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const emit = createTimelineFollowOutput({
        agentId: "agent",
        structured: true,
        full: true,
        printItem: () => {},
        printLifecycle: () => {},
        notice: () => {},
      });
      const cursor = { epoch: "epoch", seq: 1 };
      const timestamp = "2026-01-01T00:00:00Z";
      const detail = { type: "edit", filePath: "example", unifiedDiff: "+public" } as const;
      emit({
        type: "timeline",
        cursor,
        timestamp,
        source: "live",
        item: {
          type: "tool_call",
          callId: "edit-1",
          name: "edit",
          status: "completed",
          error: null,
          metadata: { provider: "private-tool-metadata" },
          detail,
        },
      });
      emit({
        type: "lifecycle",
        cursor,
        timestamp,
        event: {
          type: "permission_requested",
          provider: "codex",
          request: {
            id: "request",
            provider: "codex",
            name: "ask",
            kind: "question",
            metadata: { provider: "private-permission-metadata" },
          },
        },
      });
      expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
        {
          type: "timeline",
          agentId: "agent",
          cursor,
          timestamp,
          source: "live",
          item: { type: "tool_call", callId: "edit-1", name: "edit", status: "completed", detail },
        },
        {
          type: "permission_requested",
          agentId: "agent",
          cursor,
          timestamp,
          provider: "codex",
          requestId: "request",
          name: "ask",
          kind: "question",
        },
      ]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("structured timeline options", () => {
  it("keeps an epoch cursor and exact limit", () => {
    expect(parseTimelineOptions({ before: "epoch:12", limit: "3", json: true })).toEqual({
      limit: 3,
      cursor: { epoch: "epoch", seq: 12 },
      searchCursor: undefined,
      tail: undefined,
      json: true,
    });
    expect(parseTimelineOptions({ before: "epoch:12" }).limit).toBe(200);
    expect(parseTimelineOptions({ limit: "0" }).limit).toBe(0);
  });
  it.each([
    { limit: "2x" },
    { limit: "-1" },
    { before: "12" },
    { before: "epoch:" },
    { cursor: "2" },
    { search: " " },
    { search: "x", limit: "2" },
    { follow: true, limit: "2" },
    { follow: true, before: "epoch:12" },
  ])("refuses invalid options %j", (options) => {
    expect(() => parseTimelineOptions(options)).toThrow();
  });
  it("renders notifications and nested plugin data during follow", () => {
    expect(
      collect([
        { type: "notification", level: "warning", message: "attention" },
        {
          type: "plugin",
          id: "p1",
          pluginId: "example",
          kind: "result",
          version: 1,
          data: { nested: [1, "two"] },
        },
      ]),
    ).toBe('[warning] attention\n[Plugin example/result] {"nested":[1,"two"]}\n');
  });
});
