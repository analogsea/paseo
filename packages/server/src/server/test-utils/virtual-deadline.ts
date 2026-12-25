import { expect, vi } from "vitest";

/** Check responsiveness on a virtual clock while allowing real IPC and filesystem callbacks. */
export async function withinVirtualDeadline<T>(budgetMs: number, operation: () => Promise<T>) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const complete = { value: false };
    const deadline = new Promise<never>((_, reject) => {
      setTimeout(
        () => reject(new Error(`Operation exceeded its ${budgetMs} ms virtual deadline`)),
        budgetMs,
      );
    });
    const result = Promise.race([operation(), deadline]).finally(() => {
      complete.value = true;
    });
    void result.catch(() => {});
    // Give IPC and I/O a turn between advances. Only this check moves the clock.
    await expect
      .poll(
        () => {
          if (!complete.value) vi.advanceTimersByTime(Math.ceil(budgetMs / 300));
          return complete.value;
        },
        { interval: 0, timeout: 20_000 },
      )
      .toBe(true);
    return await result;
  } finally {
    vi.useRealTimers();
  }
}
