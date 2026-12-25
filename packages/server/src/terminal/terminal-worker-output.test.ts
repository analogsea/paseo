import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import type { LocalTerminalSession, ServerMessage } from "./terminal.js";
import { createTerminalReplayController } from "./terminal-replay.js";
import { attachFramedSocket, FrameDecoder } from "./terminal-worker-frames.js";
import type { TerminalWorkerToParentMessage } from "./terminal-worker-protocol.js";
import { forwardTerminalOutput } from "./terminal-worker-output.js";

afterEach(() => vi.useRealTimers());

test("ordinary PTY output does not extract full terminal state in the worker", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let emit!: (message: ServerMessage) => void;
  const unsubscribe = vi.fn();
  const session = {
    id: "worker-terminal",
    subscribe(listener: typeof emit) {
      emit = listener;
      return unsubscribe;
    },
    getReplayPreamble: () => "",
    serializeReplay: vi.fn(),
    captureLines: vi.fn(),
    getState: vi.fn(),
  };
  const send = vi.fn();
  const { outputCoalescer, unsubscribeMessage } = forwardTerminalOutput(
    session as unknown as LocalTerminalSession,
    send,
  );
  try {
    for (let revision = 1; revision <= 8; revision++) {
      emit({ type: "output", data: "k", revision });
      await vi.advanceTimersByTimeAsync(15);
    }
    await vi.advanceTimersByTimeAsync(16);
    expect(session.getState).not.toHaveBeenCalled();
    expect(session.serializeReplay).not.toHaveBeenCalled();
    expect(session.captureLines).not.toHaveBeenCalled();
    expect(send.mock.calls.map(([message]) => message)).toEqual(
      Array.from({ length: 8 }, (_, index) => ({
        type: "terminalMessage",
        terminalId: session.id,
        message: { type: "output", data: "k", revision: index + 1 },
        replayPreamble: "",
      })),
    );
  } finally {
    unsubscribeMessage();
    outputCoalescer.dispose();
  }
});

test("forwards the PTY burst and its final revision within one worker flush window", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let emit!: (message: ServerMessage) => void;
  const session = {
    id: "worker-terminal",
    subscribe(listener: typeof emit) {
      emit = listener;
      return vi.fn();
    },
    getReplayPreamble: () => "",
    serializeReplay: () => ({
      metadata: { rows: 1, cols: 80, retainedHistoryLines: 0, revision: 0, replayPreamble: "" },
      data: Buffer.from("snapshot"),
    }),
  } as unknown as LocalTerminalSession;
  const controller = createTerminalReplayController({
    getSession: (id) => (id === session.id ? session : undefined),
    flushOutput: (): void => outputCoalescer.flush(),
  });
  const { outputCoalescer, unsubscribeMessage } = forwardTerminalOutput(session, controller.send);

  const decoder = new FrameDecoder();
  const received: TerminalWorkerToParentMessage[] = [];
  let acknowledgeReplay: (() => void) | undefined;
  const socket = Object.assign(new EventEmitter(), {
    writable: true,
    writableLength: 0,
    destroyed: false,
    write(frame: Buffer, acknowledge: () => void): boolean {
      const messages = decoder.push(frame) as TerminalWorkerToParentMessage[];
      received.push(...messages);
      if (
        messages.some(
          (message) => message.type === "terminalReplay" && message.event.type === "begin",
        )
      ) {
        acknowledgeReplay = acknowledge;
      } else {
        acknowledge();
      }
      return true;
    },
    destroy: vi.fn(),
  }) as unknown as Socket;
  controller.setConnection(attachFramedSocket(socket, () => {}));
  const replay = controller.replay({
    type: "replayTerminal",
    terminalId: session.id,
    requestId: "in-flight-replay",
  });
  const liveOutput = () => received.filter((message) => message.type === "terminalMessage");
  const outputMessage = (data: string, revision: number) => ({
    type: "terminalMessage",
    terminalId: session.id,
    message: { type: "output", data, revision },
    replayPreamble: "",
  });
  const echo = outputMessage("echo", 1);
  try {
    // Hold the replay's first write acknowledgement while forwarding the entire live burst.
    expect(received.map((message) => message.type)).toEqual(["terminalReplay"]);
    expect(acknowledgeReplay).toBeTypeOf("function");

    emit({ type: "output", data: "echo", revision: 1 });
    expect(liveOutput()).toEqual([echo]);
    emit({ type: "output", data: "key-1 ", revision: 2 });
    await vi.advanceTimersByTimeAsync(4);
    emit({ type: "output", data: "key-2 ", revision: 3 });
    emit({ type: "output", data: "drained", revision: 4 });
    expect(liveOutput()).toEqual([echo]);
    await vi.advanceTimersByTimeAsync(1);
    expect(liveOutput()).toEqual([echo, outputMessage("key-1 key-2 drained", 4)]);
    expect(received.map((message) => message.type)).toEqual([
      "terminalReplay",
      "terminalMessage",
      "terminalMessage",
    ]);
  } finally {
    acknowledgeReplay?.();
    await replay;
    controller.setConnection(null);
    unsubscribeMessage();
    outputCoalescer.dispose();
  }
});
