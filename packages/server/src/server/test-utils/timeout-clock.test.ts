import { promisify } from "node:util";
import { expect, test, vi } from "vitest";
import { installTimeoutClock } from "./timeout-clock.js";

test("timeout clock rejects zero-delay interception", () => {
  expect(() => installTimeoutClock([0])).toThrow("positive product timeout");
  expect(vi.isFakeTimers()).toBe(false);
});

test("timeout clock honors numeric cancellation and preserves promisified timers", async () => {
  const realPromisified = promisify(setTimeout);
  const clock = installTimeoutClock([500]);
  try {
    expect(promisify(setTimeout)).toBe(realPromisified);
    const fired = vi.fn();
    const pending = setTimeout(fired, 500);
    expect(clock.pendingCount(500)).toBe(1);
    clearTimeout(Number(pending));
    expect(clock.pendingCount(500)).toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(fired).not.toHaveBeenCalled();
  } finally {
    clock.restore();
  }
});
