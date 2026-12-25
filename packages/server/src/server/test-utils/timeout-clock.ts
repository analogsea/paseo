import { expect, vi } from "vitest";

/** Keep I/O and its timers live while controlling the named product deadlines. */
export function installTimeoutClock(delays: ReadonlyArray<number>, options?: { date?: boolean }) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  vi.useFakeTimers({
    toFake: options?.date ? ["Date", "setTimeout", "clearTimeout"] : ["setTimeout", "clearTimeout"],
  });
  const fakeSetTimeout = globalThis.setTimeout;
  const fakeClearTimeout = globalThis.clearTimeout;
  const pending = new Map<ReturnType<typeof setTimeout>, number>();
  const scheduled = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((callback, ms, ...args) => {
      if (ms === undefined || !delays.includes(ms)) return realSetTimeout(callback, ms, ...args);
      const timer = fakeSetTimeout(() => {
        pending.delete(timer);
        callback(...args);
      }, ms);
      pending.set(timer, ms);
      return timer;
    });
  const canceled = vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
    if (timer !== undefined && typeof timer === "object" && pending.delete(timer)) {
      fakeClearTimeout(timer);
    } else {
      realClearTimeout(timer);
    }
  });
  const pendingCount = (delay: number) =>
    [...pending.values()].filter((value) => value === delay).length;
  return {
    pendingCount,
    async advance(delay: number) {
      // Do not let Vitest's polling interval advance the clock before a timer has been armed.
      await expect.poll(() => pendingCount(delay), { interval: 0 }).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(delay);
    },
    restore() {
      canceled.mockRestore();
      scheduled.mockRestore();
      vi.useRealTimers();
    },
  };
}
