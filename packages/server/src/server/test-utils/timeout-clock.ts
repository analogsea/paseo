import { expect, vi } from "vitest";
import { promisify } from "node:util";

/** Keep I/O and its timers live while controlling the named product deadlines. */
export function installTimeoutClock(
  delays: ReadonlyArray<number>,
  options?: { date?: boolean; includeTimeoutsFrom?: string },
) {
  if (delays.some((delay) => delay <= 0)) {
    throw new Error("Use a positive product timeout to install a timeout clock");
  }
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
      const owner = options?.includeTimeoutsFrom;
      if (
        ms === undefined ||
        ms <= 0 ||
        (!delays.includes(ms) && !(owner && new Error().stack?.includes(owner)))
      ) {
        return realSetTimeout(callback, ms, ...args);
      }
      const timer = fakeSetTimeout(() => {
        pending.delete(timer);
        callback(...args);
      }, ms);
      pending.set(timer, ms);
      return timer;
    });
  const customPromisify = Object.getOwnPropertyDescriptor(realSetTimeout, promisify.custom);
  if (customPromisify) Object.defineProperty(scheduled, promisify.custom, customPromisify);
  const canceled = vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
    const tracked =
      typeof timer === "object"
        ? timer
        : [...pending.keys()].find((handle) => Number(handle) === Number(timer));
    if (tracked && pending.delete(tracked)) {
      fakeClearTimeout(tracked);
    } else {
      realClearTimeout(timer);
    }
  });
  const pendingCount = (delay?: number) =>
    delay === undefined
      ? pending.size
      : [...pending.values()].filter((value) => value === delay).length;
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
