import { expect } from "@playwright/test";

// The standalone CLI scripts run through tsx, outside the Vitest runner.
export async function waitForState<T>(
  read: () => T | undefined | Promise<T | undefined>,
  timeout: number,
  message: string | (() => string | Promise<string>),
  interval = 100,
): Promise<T> {
  let value: T | undefined;
  try {
    await expect
      .poll(
        async () => {
          value = await read();
          return value !== undefined;
        },
        { timeout, intervals: [interval] },
      )
      .toBe(true);
  } catch (error) {
    if (!(error instanceof Error) || !("matcherResult" in error)) throw error;
    throw new Error(typeof message === "string" ? message : await message(), { cause: error });
  }
  return value!;
}
