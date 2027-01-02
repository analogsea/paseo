import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import type { DaemonTransport } from "./daemon-client-transport-types.js";
import { stageProtectedReplacement } from "./protected-replacement.js";
import { DaemonClientCore } from "./daemon-client-core.js";

function testTransport() {
  type Event = "open" | "close" | "error" | "message";
  const handlers = new Map<Event, (...args: never[]) => void>();
  function listen<T extends unknown[]>(event: Event, handler: (...args: T) => void) {
    handlers.set(event, handler);
    return () => {
      handlers.delete(event);
    };
  }
  const send = vi.fn();
  const close = vi.fn();
  const transport: DaemonTransport = {
    send,
    close,
    onOpen: (handler) => listen("open", handler),
    onClose: (handler) => listen("close", handler),
    onError: (handler) => listen("error", handler),
    onMessage: (handler) => listen("message", handler),
  };
  function receive(frame: unknown) {
    const handler = handlers.get("message") as ((data: string) => void) | undefined;
    handler?.(JSON.stringify(frame));
  }
  return {
    transport,
    send,
    close,
    receive,
    open: () => handlers.get("open")?.(),
    disconnect: () => handlers.get("close")?.(),
  };
}

function fixture(options: { protectedMode?: boolean; startCommit?: () => boolean } = {}) {
  const { transport, send, close, receive, open, disconnect } = testTransport();
  const controller = new AbortController();
  const startCommit = vi.fn(options.startCommit ?? (() => true));
  const info: ServerInfoStatusPayload = {
    status: "server_info",
    serverId: "fixture-daemon",
    sourceId: "owner",
    hostname: "fixture",
    version: "0.49.2",
    passwordConfigured: true,
    writeAuthority: "owner",
    permissions: ["workspace.read", "workspace.write"],
    features: { writeAuthority: true },
  };
  const result = stageProtectedReplacement({
    transport,
    predecessor: info,
    isProtected: () => options.protectedMode !== false,
    hello: {
      type: "hello",
      clientId: "distinct-fixture-candidate",
      clientType: "cli",
      protocolVersion: 1,
      writeAuthority: "candidate",
    },
    deadlineAt: Date.now() + 500,
    signal: controller.signal,
    startCommit,
    requestId: "takeover-attempt",
    grant: "x".repeat(43),
  });
  function acknowledge(changes: Partial<ServerInfoStatusPayload> = {}) {
    receive({
      type: "session",
      message: {
        type: "status",
        payload: { ...info, writeAuthority: "candidate", ...changes },
      },
    });
  }
  function receipt(payload: unknown, requestId = "takeover-attempt") {
    receive({
      type: "session",
      message: {
        type: "session.write_authority.takeover.response",
        payload: { requestId, result: payload },
      },
    });
  }
  return {
    result,
    send,
    close,
    startCommit,
    controller,
    acknowledge,
    receipt,
    receive,
    open,
    disconnect,
  };
}

describe("private protected candidate", () => {
  afterEach(() => vi.useRealTimers());

  it.each<Partial<ServerInfoStatusPayload>>([
    { writeAuthority: undefined },
    { writeAuthority: "owner" as const },
    { serverId: "different-daemon" },
    { permissions: ["workspace.read", "workspace.read"] },
  ])("withholds the grant from an ineligible acknowledgment %#", async (changes) => {
    vi.useFakeTimers();
    const candidate = fixture();
    candidate.open();
    candidate.receive({ type: "pong" });
    candidate.acknowledge(changes);
    expect(candidate.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(candidate.send.mock.calls[0]?.[0])).toMatchObject({
      type: "hello",
      clientId: "distinct-fixture-candidate",
      writeAuthority: "candidate",
    });
    expect(candidate.startCommit).not.toHaveBeenCalled();
    expect(await candidate.result).toEqual({ kind: "refused", reason: "ineligible" });
    expect(candidate.close).toHaveBeenCalledTimes(1);
  });

  it("cannot send a candidate hello on an unprotected transport", async () => {
    vi.useFakeTimers();
    const candidate = fixture({ protectedMode: false });
    candidate.open();
    expect(candidate.send).not.toHaveBeenCalled();
    expect(await candidate.result).toEqual({ kind: "canceled", reason: "unavailable" });
  });

  it("cancels before commit and discards a late open", async () => {
    vi.useFakeTimers();
    const candidate = fixture();
    candidate.controller.abort();
    candidate.open();
    candidate.acknowledge();
    expect(candidate.send).not.toHaveBeenCalled();
    expect(await candidate.result).toEqual({ kind: "canceled", reason: "caller" });
  });

  it("checks the absolute deadline at acknowledgment even before the timeout callback ran", async () => {
    vi.useFakeTimers();
    const candidate = fixture();
    candidate.open();
    vi.setSystemTime(Date.now() + 501);
    candidate.acknowledge();
    expect(candidate.startCommit).not.toHaveBeenCalled();
    expect(await candidate.result).toEqual({ kind: "canceled", reason: "deadline" });
  });

  it("checks the predecessor immediately before sending the grant", async () => {
    vi.useFakeTimers();
    const candidate = fixture({ startCommit: () => false });
    candidate.open();
    candidate.acknowledge();
    expect(candidate.send).toHaveBeenCalledTimes(1);
    expect(await candidate.result).toEqual({ kind: "canceled", reason: "predecessor_changed" });
  });

  it("recovers the identical winner receipt after caller cancellation and ignores a foreign attempt", async () => {
    vi.useFakeTimers();
    const candidate = fixture();
    candidate.open();
    candidate.acknowledge();
    expect(candidate.startCommit).toHaveBeenCalledTimes(1);
    candidate.controller.abort();
    candidate.receipt({ kind: "transferred", outcomes: [] }, "unrelated-attempt");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(candidate.send).toHaveBeenCalledTimes(3);
    expect(candidate.send.mock.calls[2]).toEqual(candidate.send.mock.calls[1]);
    const outcomes = [{ requestId: "accepted-send", kind: "send_accepted" }];
    candidate.receipt({ kind: "transferred", outcomes });
    expect(await candidate.result).toMatchObject({ kind: "verified", outcomes });
    expect(candidate.close).not.toHaveBeenCalled();
  });

  it("preserves unknown if the candidate disconnects after commit", async () => {
    vi.useFakeTimers();
    const candidate = fixture();
    candidate.open();
    candidate.acknowledge();
    candidate.disconnect();
    expect(await candidate.result).toEqual({ kind: "unknown" });
    expect(candidate.send).toHaveBeenCalledTimes(2);
  });

  it("cannot promote an outcome kind that is absent from the landed decoder", async () => {
    vi.useFakeTimers();
    const candidate = fixture();
    candidate.open();
    candidate.acknowledge();
    expect(JSON.parse(candidate.send.mock.calls[1]?.[0]).message).not.toHaveProperty(
      "supportsScopedAttentionClear",
    );
    candidate.receipt({
      kind: "transferred",
      outcomes: [{ requestId: "future-clear", kind: "attention_clear_applied" }],
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await candidate.result).toEqual({ kind: "unknown" });
  });
});

async function guardedClient() {
  const io = testTransport();
  const client = new DaemonClientCore({
    clientId: "fixture",
    url: "ws://127.0.0.1:1234/ws",
    transportFactory: () => io.transport,
    reconnect: { enabled: false },
    livenessHeartbeat: false,
  });
  const connected = client.connect();
  io.open();
  io.receive({
    type: "session",
    message: {
      type: "status",
      payload: {
        status: "server_info",
        serverId: "fixture-daemon",
        hostname: "fixture",
        version: "0.49.2",
        features: {
          turnScopedStop: true,
          permissionResponseAttempts: true,
          workspaceBoundAgentMessages: true,
        },
      },
    },
  });
  await connected;
  return { client, ...io };
}

describe("guarded action correlation", () => {
  it("publishes a fresh wire ID before each guarded dispatch and ignores a late receipt", async () => {
    const { client, send, receive } = await guardedClient();
    const calls: string[] = [];
    const onAttempt = ({ requestId }: { requestId: string }) => {
      expect(send.mock.calls.some(([frame]) => String(frame).includes(requestId))).toBe(false);
      calls.push(requestId);
    };
    const response = (type: string, requestId: string, payload: object) => {
      receive({ type: "session", message: { type, payload: { ...payload, requestId } } });
    };
    try {
      const sendOptions = { onAttempt, messageId: "same-intent", expectedWorkspaceId: "work" };
      const first = client.sendAgentMessage("agent", "same", sendOptions);
      expect(calls).toHaveLength(1);
      const second = client.sendAgentMessage("agent", "same", sendOptions);
      expect(calls).toHaveLength(2);
      const stop = client.cancelAgent("agent", { turnId: "current-turn", onAttempt });
      const permission = client.respondToPermissionAttempt(
        "agent",
        "permission",
        { behavior: "deny" },
        5_000,
        onAttempt,
      );
      expect(new Set(calls).size).toBe(4);
      const frames = send.mock.calls.slice(1).map(([frame]) => JSON.parse(frame).message);
      expect(frames.map(({ requestId }) => requestId)).toEqual(calls);
      expect(frames[0].messageId).toBe("same-intent");
      expect(frames[1].messageId).toBe("same-intent");
      const sendReceipt = { accepted: true, disposition: "turn_started", agentId: "agent" };
      response("send_agent_message_response", calls[0], sendReceipt);
      await first;
      const settled = vi.fn();
      void second.then(settled);
      response("send_agent_message_response", calls[0], sendReceipt);
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      response("send_agent_message_response", calls[1], sendReceipt);
      await second;
      response("cancel_agent_response", calls[2], { agentId: "agent", cancelled: true });
      await expect(stop).resolves.toBe(true);
      response("agent.permission.respond.response", calls[3], {
        agentId: "agent",
        permissionId: "permission",
        resolution: { behavior: "deny" },
      });
      await expect(permission).resolves.toMatchObject({ requestId: calls[3] });
    } finally {
      await client.close();
    }
  });

  it("never dispatches if the attempt observer throws or retires its source", async () => {
    const { client, send } = await guardedClient();
    try {
      await expect(
        client.respondToPermissionAttempt(
          "agent",
          "permission",
          { behavior: "deny" },
          5_000,
          () => {
            throw new Error("observer refused the attempt");
          },
        ),
      ).rejects.toThrow("observer refused the attempt");
      await expect(
        client.cancelAgent("agent", {
          turnId: "current-turn",
          onAttempt: () => {
            void client.close();
          },
        }),
      ).rejects.toThrow("Transport not connected");
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });
});
