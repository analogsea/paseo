import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebSocketTransportFactory } from "@getpaseo/client/internal/daemon-client-websocket-transport";
import { AndroidVisibleRecoverySocketSlot } from "./android-visible-recovery-socket";

const url = "ws://127.0.0.1:16767/ws";

function fakeSocket() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const socket = {
    readyState: 0,
    send: vi.fn(),
    close: vi.fn(() => {
      socket.readyState = 2;
    }),
    addEventListener(event: string, handler: (event: unknown) => void) {
      const handlers = listeners.get(event) ?? new Set();
      handlers.add(handler);
      listeners.set(event, handlers);
    },
    removeEventListener(event: string, handler: (event: unknown) => void) {
      listeners.get(event)?.delete(handler);
    },
    emit(event: string) {
      if (event === "open") socket.readyState = 1;
      if (event === "close") socket.readyState = 3;
      for (const handler of listeners.get(event) ?? []) handler({ type: event });
    },
  };
  return { socket, nativeClose: socket.close };
}

afterEach(() => vi.restoreAllMocks());

describe("Android visible recovery socket", () => {
  it("holds the slot through SDK close and errors until that socket's terminal event", () => {
    const slot = new AndroidVisibleRecoverySocketSlot();
    const old = fakeSocket();
    const next = fakeSocket();
    const open = slot.wrap(
      vi.fn(() => old.socket),
      Infinity,
    );
    const openNext = slot.wrap(
      vi.fn(() => next.socket),
      Infinity,
    );
    open(url);
    old.socket.emit("open");
    old.socket.close();
    old.socket.emit("error");
    expect(slot.occupied).toBe(true);
    expect(() => openNext(url)).toThrow();
    old.socket.emit("close");
    expect(openNext(url)).toBe(next.socket);
    old.socket.emit("close");
    expect(slot.occupied).toBe(true);
    next.socket.emit("close");
    expect(slot.occupied).toBe(false);
  });

  it.each(["retired", "expired"] as const)(
    "closes a late Android upgrade when %s before the transport can send its hello",
    (caseName) => {
      const now = vi.spyOn(performance, "now").mockReturnValue(100);
      const slot = new AndroidVisibleRecoverySocketSlot();
      const { socket, nativeClose } = fakeSocket();
      const factory = Object.assign(
        vi.fn(() => socket),
        { supportsDrain: false },
      );
      const transport = createWebSocketTransportFactory(slot.wrap(factory, 150))({ url });
      expect(transport.supportsDrain).toBe(false);
      if (caseName === "retired") transport.close();
      else now.mockReturnValue(150);
      const hello = vi.fn(() => transport.send("hello"));
      transport.onOpen(hello);
      expect(() => socket.emit("open")).toThrow("not open");
      expect(hello).toHaveBeenCalledOnce();
      expect(nativeClose).toHaveBeenCalledTimes(caseName === "retired" ? 2 : 1);
      expect(socket.send).not.toHaveBeenCalled();
      expect(slot.occupied).toBe(true);
      socket.emit("close");
      expect(slot.occupied).toBe(false);
    },
  );

  it("does not start a physical dial at or beyond the absolute deadline", () => {
    vi.spyOn(performance, "now").mockReturnValue(100);
    const factory = vi.fn(() => fakeSocket().socket);
    const slot = new AndroidVisibleRecoverySocketSlot();
    expect(() => slot.wrap(factory, 100)(url)).toThrow();
    expect(factory).not.toHaveBeenCalled();
    expect(slot.occupied).toBe(false);
  });
});
