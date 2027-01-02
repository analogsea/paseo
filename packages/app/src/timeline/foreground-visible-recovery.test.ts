import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  DaemonClient,
  FetchAgentTimelinePayload,
} from "@getpaseo/client/internal/daemon-client";
import {
  ForegroundVisibleRecovery,
  projectVisibleRecovery,
  readVisibleRecoveryDisplay,
  VISIBLE_RECOVERY_DELAY_MS,
  VISIBLE_RECOVERY_FOREGROUND_BUDGET_MS,
  type VisibleRecoveryTarget,
} from "./foreground-visible-recovery";

const base = { epoch: "epoch", startSeq: 1, endSeq: 2 };
const target = { serverId: "server", agentId: "agent", base, tail: [] };
const page: FetchAgentTimelinePayload = {
  requestId: "read",
  agentId: target.agentId,
  agent: null,
  direction: "after",
  projection: "projected",
  epoch: base.epoch,
  reset: false,
  staleCursor: false,
  gap: false,
  window: { minSeq: 3, maxSeq: 3, nextSeq: 4 },
  startCursor: { epoch: base.epoch, seq: 3 },
  endCursor: { epoch: base.epoch, seq: 3 },
  hasOlder: true,
  hasNewer: false,
  entries: [
    {
      seqStart: 3,
      seqEnd: 3,
      sourceSeqRanges: [{ startSeq: 3, endSeq: 3 }],
      collapsed: [],
      provider: "mock",
      item: { type: "assistant_message", text: "The verified answer" },
      timestamp: "2027-01-02T00:00:00.000Z",
    },
  ],
  error: null,
  visibleRecovery: { kind: "delta", status: "idle" },
};

function fakeTarget() {
  let listener = () => {};
  let finish!: (value: FetchAgentTimelinePayload) => void;
  const fetch = vi.fn(
    () =>
      new Promise<FetchAgentTimelinePayload>((resolve) => {
        finish = resolve;
      }),
  );
  const client = {
    connect: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    getLastServerInfoMessage: vi.fn(
      (): NonNullable<ReturnType<DaemonClient["getLastServerInfoMessage"]>> => ({
        status: "server_info" as const,
        protocolVersion: 1,
        hostname: "host",
        version: "0.49.2",
        serverId: "server",
        sourceId: "principal",
        desktopManaged: false,
        passwordConfigured: false,
        localCredentialAuth: false,
        permissions: ["workspace.read"],
        features: { visibleTimelineRecovery: true },
      }),
    ),
    fetchVisibleAgentRecovery: fetch,
  } satisfies NonNullable<ReturnType<VisibleRecoveryTarget["open"]>>;
  const unsubscribe = vi.fn();
  const candidate = {
    ...target,
    sourceId: "principal",
    isCurrent: vi.fn(() => true),
    ordinaryOwed: vi.fn(() => true),
    canDial: vi.fn(() => true),
    canRead: vi.fn(() => true),
    flushOrdinaryStream: vi.fn(),
    subscribe: vi.fn((changed: () => void) => {
      listener = changed;
      return unsubscribe;
    }),
    open: vi.fn(() => client),
  } satisfies VisibleRecoveryTarget;
  return {
    candidate,
    client,
    changed: () => listener(),
    finish: (value = page) => finish(value),
    unsubscribe,
  };
}

test("retains a matching ordinary partial row and unrelated local submission", () => {
  const preview = projectVisibleRecovery(target, page);
  expect(preview).toBeDefined();
  const answer = preview!.tail[0]!;
  expect(answer.kind).toBe("assistant_message");
  if (answer.kind !== "assistant_message") throw new Error("Expected assistant row");
  const local = {
    kind: "user_message" as const,
    id: "local",
    clientMessageId: "submitted",
    text: "Draft sent on the ordinary client",
    timestamp: new Date("2027-01-02T00:00:00.000Z"),
  };
  expect(readVisibleRecoveryDisplay(preview!, [local], [answer])).toEqual({
    tail: [answer, local],
    head: [],
  });
  expect(
    readVisibleRecoveryDisplay(preview!, [], [{ ...answer, text: "Wrong answer" }]),
  ).toBeUndefined();
  expect(readVisibleRecoveryDisplay(preview!, [local], [])).toEqual({
    tail: [answer, local],
    head: [],
  });
});

describe("foreground visible recovery", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test("only projects an exact bounded suffix through the normal reducer", () => {
    expect(projectVisibleRecovery(target, page)).toMatchObject({
      serverId: "server",
      agentId: "agent",
      tail: [
        {
          kind: "assistant_message",
          text: "The verified answer",
          timelineCursor: { epoch: "epoch", seq: 3 },
        },
      ],
      baseTail: target.tail,
    });
    expect(target.tail).toEqual([]);
    expect(projectVisibleRecovery(target, { ...page, epoch: "new" })).toBeUndefined();
    expect(
      projectVisibleRecovery(target, { ...page, endCursor: { epoch: "epoch", seq: 4 } }),
    ).toBeUndefined();
    expect(
      projectVisibleRecovery(target, {
        ...page,
        visibleRecovery: { kind: "fallback", reason: "budget" },
      }),
    ).toBeUndefined();
    expect(
      projectVisibleRecovery(target, { ...page, startCursor: { epoch: "epoch", seq: 2 } }),
    ).toBeUndefined();
  });

  test("refuses a missing row even if the envelope reaches the requested end", () => {
    const entry = page.entries[0]!;
    expect(
      projectVisibleRecovery(target, {
        ...page,
        endCursor: { epoch: base.epoch, seq: 5 },
        window: { minSeq: 3, maxSeq: 5, nextSeq: 6 },
        entries: [
          entry,
          {
            ...entry,
            seqStart: 5,
            seqEnd: 5,
            sourceSeqRanges: [{ startSeq: 5, endSeq: 5 }],
            item: { type: "assistant_message", text: "A later answer" },
          },
        ],
      }),
    ).toBeUndefined();
    expect(
      projectVisibleRecovery(target, {
        ...page,
        entries: [{ ...entry, sourceSeqRanges: [] }],
      }),
    ).toBeUndefined();
  });

  test.each([
    { type: "assistant_message", text: "![A diagram][external]" },
    { type: "assistant_message", text: "<img src='https://example.test/image'>" },
    {
      type: "user_message",
      text: "attached",
      images: [{ id: "file", fileName: "file", mimeType: "image/png", size: 1, path: "file" }],
    },
  ] satisfies FetchAgentTimelinePayload["entries"][number]["item"][])(
    "leaves media and attachments to the ordinary transcript",
    (item) => {
      expect(
        projectVisibleRecovery(target, { ...page, entries: [{ ...page.entries[0]!, item }] }),
      ).toBeUndefined();
    },
  );

  test("skips initial launch and a foreground with an ordinary answer", async () => {
    const runtime = new ForegroundVisibleRecovery();
    const fake = fakeTarget();
    runtime.setVisible(true, () => fake.candidate);
    await vi.advanceTimersByTimeAsync(VISIBLE_RECOVERY_DELAY_MS);
    expect(fake.candidate.open).not.toHaveBeenCalled();
    fake.candidate.ordinaryOwed.mockReturnValue(false);
    runtime.setVisible(false, () => undefined);
    runtime.setVisible(true, () => fake.candidate);
    await vi.advanceTimersByTimeAsync(VISIBLE_RECOVERY_DELAY_MS);
    expect(fake.candidate.open).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("one read despite duplicate foreground, with publication owned only by the panel", async () => {
    const runtime = new ForegroundVisibleRecovery();
    const fake = fakeTarget();
    runtime.setVisible(false, () => undefined);
    runtime.setVisible(true, () => fake.candidate);
    runtime.setVisible(true, () => fake.candidate);
    await vi.advanceTimersByTimeAsync(VISIBLE_RECOVERY_DELAY_MS);
    expect(fake.client.fetchVisibleAgentRecovery).toHaveBeenCalledExactlyOnceWith(
      "agent",
      { epoch: "epoch", seq: 2 },
      expect.any(Number),
    );
    fake.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.getSnapshot()?.tail[0]).toMatchObject({
      kind: "assistant_message",
      text: "The verified answer",
    });
    expect(fake.candidate.ordinaryOwed()).toBe(true);
    expect(fake.client.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    fake.candidate.ordinaryOwed.mockReturnValue(false);
    fake.changed();
    expect(runtime.getSnapshot()).toBeUndefined();
    expect(fake.unsubscribe).toHaveBeenCalledTimes(1);
  });

  test.each(["navigation", "deadline", "ordinary reconnect"] as const)(
    "closes on %s and discards a later offer",
    async (cause) => {
      const runtime = new ForegroundVisibleRecovery();
      const fake = fakeTarget();
      runtime.setVisible(false, () => undefined);
      runtime.setVisible(true, () => fake.candidate);
      await vi.advanceTimersByTimeAsync(VISIBLE_RECOVERY_DELAY_MS);
      if (cause === "navigation") {
        fake.candidate.isCurrent.mockReturnValue(false);
        fake.changed();
      } else if (cause === "deadline") {
        await vi.advanceTimersByTimeAsync(
          VISIBLE_RECOVERY_FOREGROUND_BUDGET_MS - VISIBLE_RECOVERY_DELAY_MS - 1,
        );
        expect(fake.client.close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(fake.client.close).toHaveBeenCalledTimes(1);
      } else {
        fake.candidate.canRead.mockReturnValue(false);
      }
      fake.finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.client.close).toHaveBeenCalledTimes(1);
      expect(runtime.getSnapshot()).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  test("does not dial if foreground dispatch has already spent the whole budget", async () => {
    const runtime = new ForegroundVisibleRecovery();
    const fake = fakeTarget();
    runtime.setVisible(false, () => undefined);
    runtime.setVisible(
      true,
      () => fake.candidate,
      performance.now() - VISIBLE_RECOVERY_FOREGROUND_BUDGET_MS,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.candidate.open).not.toHaveBeenCalled();
    expect(fake.unsubscribe).toHaveBeenCalledTimes(1);
  });

  test("does not dial while an acknowledged ordinary suffix is still pending", async () => {
    const runtime = new ForegroundVisibleRecovery();
    const fake = fakeTarget();
    fake.candidate.canDial.mockReturnValue(false);
    runtime.setVisible(false, () => undefined);
    runtime.setVisible(true, () => fake.candidate);
    await vi.advanceTimersByTimeAsync(VISIBLE_RECOVERY_DELAY_MS);
    expect(fake.candidate.open).not.toHaveBeenCalled();
    expect(fake.unsubscribe).toHaveBeenCalledTimes(1);
  });

  test("rechecks peer identity and permissions before the timeline request", async () => {
    const runtime = new ForegroundVisibleRecovery();
    const fake = fakeTarget();
    fake.client.getLastServerInfoMessage.mockReturnValue({
      ...fake.client.getLastServerInfoMessage(),
      serverId: "foreign-server",
    });
    runtime.setVisible(false, () => undefined);
    runtime.setVisible(true, () => fake.candidate);
    await vi.advanceTimersByTimeAsync(VISIBLE_RECOVERY_DELAY_MS);
    expect(fake.client.fetchVisibleAgentRecovery).not.toHaveBeenCalled();
    expect(fake.client.close).toHaveBeenCalledTimes(1);
  });

  test("discards a reply when the peer's advertised permissions have changed", async () => {
    const runtime = new ForegroundVisibleRecovery();
    const fake = fakeTarget();
    runtime.setVisible(false, () => undefined);
    runtime.setVisible(true, () => fake.candidate);
    await vi.advanceTimersByTimeAsync(VISIBLE_RECOVERY_DELAY_MS);
    expect(fake.client.fetchVisibleAgentRecovery).toHaveBeenCalledTimes(1);
    fake.client.getLastServerInfoMessage.mockReturnValue({
      ...fake.client.getLastServerInfoMessage(),
      passwordConfigured: true,
    });
    fake.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.getSnapshot()).toBeUndefined();
    expect(fake.client.close).toHaveBeenCalledTimes(1);
  });

  test("closes a stalled connect at the foreground deadline without reading", async () => {
    const runtime = new ForegroundVisibleRecovery();
    const fake = fakeTarget();
    let completeHandshake!: () => void;
    fake.client.connect.mockImplementation(
      () =>
        new Promise((resolve) => {
          completeHandshake = resolve;
        }),
    );
    runtime.setVisible(false, () => undefined);
    runtime.setVisible(true, () => fake.candidate);
    await vi.advanceTimersByTimeAsync(VISIBLE_RECOVERY_FOREGROUND_BUDGET_MS);
    expect(fake.client.connect).toHaveBeenCalledTimes(1);
    expect(fake.client.close).toHaveBeenCalledTimes(1);
    completeHandshake();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.client.fetchVisibleAgentRecovery).not.toHaveBeenCalled();
    expect(runtime.getSnapshot()).toBeUndefined();
  });
});
