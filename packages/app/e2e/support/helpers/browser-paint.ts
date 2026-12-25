import type { Page } from "@playwright/test";

/** Resolves after the browser has had a paint opportunity following the last action. */
export async function waitForBrowserPaint(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await new Promise<number>((resolve) => requestAnimationFrame(resolve));
    await new Promise<number>((resolve) => requestAnimationFrame(resolve));
  });
}
