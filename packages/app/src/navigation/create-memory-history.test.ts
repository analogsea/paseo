import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createBrowserHistoryAdapter } = createRequire(import.meta.url)(
  "expo-router/build/global-state/browserHistoryAdapter",
) as {
  createBrowserHistoryAdapter(): {
    apply(
      event: { type: "browser-history"; entryId: string } & (
        | { op: "push" | "replace"; path: string }
        | { op: "go"; delta: number }
      ),
    ): void;
    listen(cb: (change: { id: string | null; path: string }) => void): () => void;
  };
};

interface BrowserEntry {
  state: unknown;
  path: string;
}

function installFakeHistoryWindow(options?: { goDelayMs?: number; skipGoPopState?: boolean }) {
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalLocationDescriptor = Object.getOwnPropertyDescriptor(globalThis, "location");

  let entries: BrowserEntry[] = [{ state: null, path: "/" }];
  let cursor = 0;
  let goDelayMs = options?.goDelayMs ?? 0;
  let skipGoPopState = options?.skipGoPopState ?? false;
  const listeners: Array<(event: PopStateEvent) => void> = [];

  const current = () => entries[cursor] ?? { state: null, path: "/" };

  const dispatchPopState = (state: unknown) => {
    const event = { type: "popstate", state } as unknown as PopStateEvent;
    for (const listener of listeners.slice()) {
      listener(event);
    }
  };

  const moveBy = (delta: number) => {
    const next = cursor + delta;
    if (next < 0 || next >= entries.length || next === cursor) {
      return;
    }
    cursor = next;
    dispatchPopState(current().state);
  };

  const locationObj = {
    get pathname() {
      return current().path.split("?")[0]?.split("#")[0] ?? "/";
    },
    get search() {
      const q = current().path.indexOf("?");
      if (q < 0) return "";
      const h = current().path.indexOf("#", q);
      return h >= 0 ? current().path.slice(q, h) : current().path.slice(q);
    },
    get hash() {
      const h = current().path.indexOf("#");
      return h >= 0 ? current().path.slice(h) : "";
    },
  };

  const fakeWindow = {
    location: locationObj,
    document: { title: "Paseo" },
    history: {
      get state() {
        return current().state;
      },
      pushState(state: unknown, _title: string, url?: string | URL | null) {
        const path = typeof url === "string" ? url : String(url ?? "/");
        entries = entries.slice(0, cursor + 1);
        entries.push({ state, path });
        cursor = entries.length - 1;
      },
      replaceState(state: unknown, _title: string, url?: string | URL | null) {
        const path = typeof url === "string" ? url : String(url ?? current().path);
        entries[cursor] = { state, path };
      },
      go(delta = 0) {
        if (skipGoPopState || delta === 0) {
          return;
        }
        if (goDelayMs > 0) {
          const delay = goDelayMs;
          setTimeout(() => moveBy(delta), delay);
        } else {
          queueMicrotask(() => moveBy(delta));
        }
      },
    },
    addEventListener(type: string, listener: (event: PopStateEvent) => void) {
      if (type === "popstate") {
        listeners.push(listener);
      }
    },
    removeEventListener(type: string, listener: (event: PopStateEvent) => void) {
      if (type !== "popstate") return;
      const idx = listeners.indexOf(listener);
      if (idx >= 0) {
        listeners.splice(idx, 1);
      }
    },
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: fakeWindow,
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    writable: true,
    value: locationObj,
  });

  return {
    setGoDelayMs(ms: number) {
      goDelayMs = ms;
    },
    setSkipGoPopState(skip: boolean) {
      skipGoPopState = skip;
    },
    userNavigate(delta: number) {
      moveBy(delta);
    },
    dispatchPopStateAt(index: number) {
      cursor = index;
      dispatchPopState(current().state);
    },
    getEntries: () => entries.slice(),
    getCursor: () => cursor,
    getPath: () => current().path,
    getState: () => current().state as { id?: string } | null,
    getListenerCount: () => listeners.length,
    restore() {
      if (originalWindowDescriptor) {
        Object.defineProperty(globalThis, "window", originalWindowDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
      if (originalLocationDescriptor) {
        Object.defineProperty(globalThis, "location", originalLocationDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "location");
      }
    },
  };
}

describe("Expo browser history adapter", () => {
  let env: ReturnType<typeof installFakeHistoryWindow>;

  beforeEach(() => {
    vi.useFakeTimers();
    env = installFakeHistoryWindow();
  });

  afterEach(() => {
    env.restore();
    vi.useRealTimers();
  });

  async function setup() {
    const adapter = createBrowserHistoryAdapter();
    const listener = vi.fn();
    const stop = adapter.listen(listener);
    const write = (op: "push" | "replace", entryId: string, path: string) =>
      adapter.apply({ type: "browser-history", op, entryId, path });
    const back = (entryId: string) =>
      adapter.apply({ type: "browser-history", op: "go", delta: -1, entryId });
    write("replace", "a", "/a");
    write("push", "b", "/b");
    write("push", "c", "/c");
    await vi.advanceTimersByTimeAsync(0);
    return { write, back, listener, stop };
  }

  it.each([250, 1500])(
    "replaces the destination after %i ms without notifying the router",
    async (delay) => {
      env.setGoDelayMs(delay);
      const { write, back, listener, stop } = await setup();
      back("b");
      write("replace", "b", "/updated");
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(env.getPath()).toBe("/c");
      await vi.advanceTimersByTimeAsync(1);
      expect(env.getCursor()).toBe(1);
      expect(env.getPath()).toBe("/updated");
      expect(listener).not.toHaveBeenCalled();
      env.userNavigate(1);
      env.userNavigate(-1);
      expect(listener.mock.calls.map(([e]) => e.path)).toEqual(["/c", "/updated"]);
      stop();
      expect(env.getListenerCount()).toBe(0);
    },
  );

  it("delivers rapid user Back and Forward", async () => {
    const { listener, stop } = await setup();
    for (const delta of [-1, -1, 1, 1]) env.userNavigate(delta);
    expect(listener.mock.calls.map(([e]) => e.id)).toEqual(["b", "a", "b", "c"]);
    stop();
  });

  it("keeps a user jump past the pending destination", async () => {
    env.setGoDelayMs(250);
    const { back, write, listener, stop } = await setup();
    back("b");
    write("replace", "b", "/stale");
    await vi.advanceTimersByTimeAsync(0);
    env.dispatchPopStateAt(0);
    await vi.advanceTimersByTimeAsync(250);
    expect(listener.mock.calls).toEqual([[{ id: "a", path: "/a" }]]);
    expect(env.getPath()).toBe("/a");
    stop();
  });

  it("serializes repeated traversals and a push without retaining targets", async () => {
    env.setGoDelayMs(250);
    const { back, write, listener, stop } = await setup();
    back("b");
    back("a");
    await vi.advanceTimersByTimeAsync(500);
    expect(env.getCursor()).toBe(0);
    write("push", "d", "/d");
    back("a");
    write("push", "e", "/e");
    await vi.advanceTimersByTimeAsync(250);
    expect(listener).not.toHaveBeenCalled();
    expect(env.getPath()).toBe("/e");
    env.userNavigate(-1);
    expect(listener).toHaveBeenCalledExactlyOnceWith({ id: "a", path: "/a" });
    stop();
    expect(env.getListenerCount()).toBe(0);
  });

  it("unblocks the queue when a traversal never arrives", async () => {
    const { back, write, listener, stop } = await setup();
    env.setSkipGoPopState(true);
    back("b");
    write("replace", "b", "/updated");
    write("push", "d", "/d");
    await vi.advanceTimersByTimeAsync(1100);
    env.setSkipGoPopState(false);
    back("b");
    await vi.advanceTimersByTimeAsync(0);
    expect(env.getPath()).toBe("/updated");
    expect(listener).not.toHaveBeenCalled();
    stop();
  });
});
