import { expect, vi } from "vitest";

/**
 * Run an operation that must not wait on any timer. The clock never moves, so a wait on a product
 * timer fails here, while real IPC and filesystem work can take as long as the machine needs.
 */
export async function withFrozenTime<T>(operation: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let settled = false;
    const result = operation().finally(() => {
      settled = true;
    });
    void result.catch(() => {});
    // Vitest advances a fake clock by the poll interval, so only 0 keeps it still.
    await expect
      .poll(() => settled, {
        interval: 0,
        timeout: 20_000,
        message: "operation is waiting on a timer",
      })
      .toBe(true);
    return await result;
  } finally {
    vi.useRealTimers();
  }
}
