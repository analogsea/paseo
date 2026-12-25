import { waitForBrowserPaint } from "./browser-paint";
import { expect, type Locator } from "@playwright/test";

interface SettledOptions {
  timeout?: number;
  durationMs?: number;
  intervalMs?: number;
  heightTolerance?: number;
}

interface Sample {
  text: string;
  height: number;
}

const DEFAULT_DURATION_MS = 1_500;
const DEFAULT_INTERVAL_MS = 100;
const DEFAULT_HEIGHT_TOLERANCE = 1;

async function sample(locator: Locator): Promise<Sample> {
  const [text, box] = await Promise.all([locator.textContent(), locator.boundingBox()]);
  if (!box) {
    throw new Error("Expected locator to keep a bounding box while sampling settledness.");
  }
  return { text: text ?? "", height: box.height };
}

async function collectSamples(locator: Locator, options?: SettledOptions): Promise<Sample[]> {
  await expect(locator).toBeVisible({ timeout: options?.timeout ?? 30_000 });

  const durationMs = options?.durationMs ?? DEFAULT_DURATION_MS;
  const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS;
  const samples: Sample[] = [];
  const intervalCount = Math.max(1, Math.ceil(durationMs / intervalMs));
  for (let index = 0; index <= intervalCount; index += 1) {
    if (index > 0) {
      await locator.page().clock.runFor(intervalMs);
      await waitForBrowserPaint(locator.page());
    }
    samples.push(await sample(locator));
  }

  return samples;
}

function assertStableHeight(heights: number[], tolerance: number): void {
  const minHeight = Math.min(...heights);
  const maxHeight = Math.max(...heights);
  expect(maxHeight - minHeight, `height changed by more than ${tolerance}px`).toBeLessThanOrEqual(
    tolerance,
  );
}

function assertSettledText(samples: Sample[]): void {
  let stableText: string | null = null;
  let previousText: string | null = null;

  for (const entry of samples) {
    if (stableText !== null && entry.text !== stableText) {
      throw new Error(
        `Text changed after settling. Expected ${JSON.stringify(stableText)}, received ${JSON.stringify(entry.text)}.`,
      );
    }

    if (previousText === entry.text) {
      stableText = entry.text;
    }
    previousText = entry.text;
  }

  if (stableText === null) {
    throw new Error("Text did not reach a stable value during the settledness window.");
  }
}

export async function expectSettled(locator: Locator, options?: SettledOptions): Promise<void> {
  const samples = await collectSamples(locator, options);
  assertSettledText(samples);
  assertStableHeight(
    samples.map((entry) => entry.height),
    options?.heightTolerance ?? DEFAULT_HEIGHT_TOLERANCE,
  );
}

export async function expectStableHeight(
  locator: Locator,
  options?: SettledOptions,
): Promise<void> {
  const samples = await collectSamples(locator, options);
  assertStableHeight(
    samples.map((entry) => entry.height),
    options?.heightTolerance ?? DEFAULT_HEIGHT_TOLERANCE,
  );
}

/** Starts before the sheet mounts and measures its current node through hydration and paint. */
export async function expectSheetHeightStableThrough(
  sheet: Locator,
  hydrate: () => Promise<void>,
): Promise<void> {
  const page = sheet.page();
  const recorder = await page.evaluateHandle(() => {
    const heights = new Set<number>();
    let observed: HTMLElement | null = null;
    const resize = new ResizeObserver((entries) => {
      for (const { target } of entries) {
        const height = (target as HTMLElement).offsetHeight;
        if (height > 0) heights.add(height);
      }
    });
    const trackForm = () => {
      const form = document.querySelector<HTMLElement>('[data-testid="schedule-form-sheet"]');
      if (form === observed) return;
      if (observed) resize.unobserve(observed);
      observed = form;
      if (form) resize.observe(form);
    };
    const mount = new MutationObserver(trackForm);
    mount.observe(document, { childList: true, subtree: true });
    trackForm();
    return {
      heights: () => Array.from(heights),
      stop() {
        mount.disconnect();
        resize.disconnect();
      },
    };
  });
  try {
    await hydrate();
    await expectStableHeight(sheet);
    const heights = await recorder.evaluate((state) => state.heights());
    expect(heights.length, "Should observe the schedule sheet on a native frame").toBeGreaterThan(
      0,
    );
    assertStableHeight(heights, DEFAULT_HEIGHT_TOLERANCE);
  } finally {
    try {
      await recorder.evaluate((state) => state.stop());
    } finally {
      await recorder.dispose();
    }
  }
}
