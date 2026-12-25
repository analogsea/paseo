import { vi } from "vitest";
import type { createTerminal } from "../terminal.js";

export async function createTerminalOnStartupClock(
  create: typeof createTerminal,
  ...options: Parameters<typeof createTerminal>
): ReturnType<typeof createTerminal> {
  if (vi.isFakeTimers()) return create(...options);

  const realTimeout = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let markStartup!: () => void;
  const startup = new Promise<void>((resolve) => {
    markStartup = resolve;
  });
  const startupTimers = new Set<ReturnType<typeof setTimeout>>();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const fakeTimeout = globalThis.setTimeout;
  const fakeClear = globalThis.clearTimeout;
  const schedule = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((callback, delay, ...args) => {
      // Keep xterm parsing and PTY readiness callbacks on their native event sources.
      if (delay !== 50) return realTimeout(callback, delay, ...args);
      const timer = fakeTimeout(callback, delay, ...args);
      startupTimers.add(timer);
      markStartup();
      return timer;
    });
  const cancel = vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
    if (typeof timer === "object" && startupTimers.delete(timer)) fakeClear(timer);
    else realClear(timer);
  });
  try {
    const created = create(...options);
    await Promise.race([startup, created]);
    await vi.advanceTimersByTimeAsync(50);
    return await created;
  } finally {
    schedule.mockRestore();
    cancel.mockRestore();
    vi.useRealTimers();
  }
}
