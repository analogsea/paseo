import type { Page } from "@playwright/test";

/** Lets browser rendering catch up even when Playwright has replaced requestAnimationFrame. */
export async function waitForBrowserPaint(page: Page): Promise<void> {
  await page.evaluate(async () => {
    for (let frame = 0; frame < 2; frame += 1) {
      // Web Animations uses the browser's document timeline. Empty keyframes
      // leave the page unchanged while the pending animation reaches a frame.
      const animation = document.documentElement.animate([], { duration: 0 });
      try {
        await animation.ready;
      } finally {
        animation.cancel();
      }
    }
  });
}
