import { afterEach, expect, test, vi } from "vitest";
import type { LocalTerminalSession, ServerMessage } from "./terminal.js";
import { forwardTerminalOutput } from "./terminal-worker-output.js";

afterEach(() => vi.useRealTimers());

test("ordinary PTY output does not extract full terminal state in the worker", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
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
