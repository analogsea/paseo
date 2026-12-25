import { waitForBrowserPaint } from "./browser-paint";
import { expect, type Locator, type Page } from "@playwright/test";

const NEAR_BOTTOM_THRESHOLD_PX = 72;
const DEFAULT_SCROLL_TOLERANCE_PX = 24;

export interface ScrollMetrics {
  offsetY: number;
  contentHeight: number;
  viewportHeight: number;
  distanceFromBottom: number;
}

const CHAT_SCROLL_SELECTOR = '[data-testid="agent-chat-scroll"]';

function getVisibleChatScroll(page: Page) {
  return page.locator(CHAT_SCROLL_SELECTOR).filter({ visible: true }).first();
}

interface PositionedToolCall {
  locator: Locator;
  bounds: { x: number; y: number; width: number; height: number };
}

async function readRenderedToolCalls(toolCalls: Locator): Promise<PositionedToolCall[]> {
  const entries = await Promise.all(
    Array.from({ length: await toolCalls.count() }, async (_, index) => ({
      locator: toolCalls.nth(index),
      bounds: await toolCalls.nth(index).boundingBox(),
    })),
  );
  return entries.filter(
    (entry): entry is PositionedToolCall => entry.bounds !== null && entry.bounds.width > 0,
  );
}

function closestToolCallToY(toolCalls: PositionedToolCall[], targetY: number) {
  return toolCalls.toSorted(
    (left, right) =>
      Math.abs(left.bounds.y + left.bounds.height / 2 - targetY) -
      Math.abs(right.bounds.y + right.bounds.height / 2 - targetY),
  )[0];
}

export async function readScrollMetrics(page: Page): Promise<ScrollMetrics> {
  return getVisibleChatScroll(page).evaluate((root: Element) => {
    const scrollElement = root as HTMLElement;
    const offsetY = Math.max(0, scrollElement.scrollTop);
    const contentHeight = Math.max(0, scrollElement.scrollHeight);
    const viewportHeight = Math.max(0, scrollElement.clientHeight);
    const distanceFromBottom = Math.max(0, contentHeight - (offsetY + viewportHeight));

    return {
      offsetY,
      contentHeight,
      viewportHeight,
      distanceFromBottom,
    };
  });
}

export async function expectNearBottom(page: Page): Promise<void> {
  await expect
    .poll(async () => {
      const metrics = await readScrollMetrics(page);
      return metrics.distanceFromBottom;
    })
    .toBeLessThanOrEqual(NEAR_BOTTOM_THRESHOLD_PX);
}

export async function scrollAgentChatToBottom(page: Page): Promise<void> {
  const chatScroll = getVisibleChatScroll(page);
  await chatScroll.evaluate((root: Element) => {
    const scrollElement = root as HTMLElement;
    scrollElement.scrollTop = scrollElement.scrollHeight;
  });
  await expect
    .poll(async () =>
      chatScroll.evaluate((root: Element) => {
        const scrollElement = root as HTMLElement;
        return Math.max(
          0,
          scrollElement.scrollHeight - (scrollElement.scrollTop + scrollElement.clientHeight),
        );
      }),
    )
    .toBeLessThanOrEqual(NEAR_BOTTOM_THRESHOLD_PX);
}

export async function waitForContentGrowth(
  page: Page,
  previousContentHeight: number,
): Promise<ScrollMetrics> {
  await expect
    .poll(async () => {
      const metrics = await readScrollMetrics(page);
      return metrics.contentHeight;
    })
    .toBeGreaterThan(previousContentHeight);
  return readScrollMetrics(page);
}

export async function waitForScrollableChat(
  page: Page,
  input: { minScrollableDistance: number; timeout?: number },
): Promise<void> {
  await expect
    .poll(
      async () => {
        const metrics = await readScrollMetrics(page);
        return metrics.contentHeight - metrics.viewportHeight;
      },
      { timeout: input.timeout },
    )
    .toBeGreaterThan(input.minScrollableDistance);
}

const WHEEL_SETTLE_TIMEOUT_MS = 5_000;

export async function scrollChatAwayFromBottom(
  page: Page,
  input: { deltaY: number; minDistanceFromBottom: number },
): Promise<ScrollMetrics> {
  const scroll = getVisibleChatScroll(page);
  const box = await scroll.boundingBox();
  if (!box) {
    throw new Error("Agent chat scroll container is not visible");
  }
  await scroll.evaluate((root: Element) => {
    root.removeAttribute("data-e2e-scroll-ended");
    root.addEventListener("scrollend", () => root.setAttribute("data-e2e-scroll-ended", "true"), {
      once: true,
    });
  });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, input.deltaY);
  await expect(scroll).toHaveAttribute("data-e2e-scroll-ended", "true", {
    timeout: WHEEL_SETTLE_TIMEOUT_MS,
  });

  await expect
    .poll(async () => {
      const metrics = await readScrollMetrics(page);
      return metrics.distanceFromBottom;
    })
    .toBeGreaterThan(input.minDistanceFromBottom);

  return readScrollMetrics(page);
}

export async function clickToolCallBesideScrollToBottomButton(page: Page): Promise<{
  outsideButton: boolean;
  toolCallReceivesPointer: boolean;
  withinButtonBand: boolean;
}> {
  await scrollChatAwayFromBottom(page, {
    deltaY: -900,
    minDistanceFromBottom: 300,
  });

  const scrollToBottomButton = page.getByRole("button", { name: "Scroll to bottom" });
  await expect(scrollToBottomButton).toBeVisible();

  const buttonBounds = await scrollToBottomButton.boundingBox();
  expect(buttonBounds, "Expected visible scroll-to-bottom button bounds").not.toBeNull();
  const visibleButtonBounds = buttonBounds!;

  const toolCalls = page.locator('[data-testid="tool-call-badge"] [role="button"]');
  const buttonCenterY = visibleButtonBounds.y + visibleButtonBounds.height / 2;
  const initialToolCalls = await readRenderedToolCalls(toolCalls);
  const initialCandidate = closestToolCallToY(initialToolCalls, buttonCenterY);
  expect(
    initialCandidate,
    `Expected at least one rendered tool-call badge: ${JSON.stringify({
      buttonBounds,
      scrollMetrics: await readScrollMetrics(page),
      toolCallBounds: initialToolCalls.map(({ bounds }) => bounds),
    })}`,
  ).toBeDefined();
  await expect
    .poll(async () => {
      const currentButtonBounds = await scrollToBottomButton.boundingBox();
      if (!currentButtonBounds) return false;
      const currentButtonCenterY = currentButtonBounds.y + currentButtonBounds.height / 2;
      const closest = closestToolCallToY(
        await readRenderedToolCalls(toolCalls),
        currentButtonCenterY,
      );
      if (!closest) return false;
      const toolCallCenterY = closest.bounds.y + closest.bounds.height / 2;
      if (
        toolCallCenterY >= currentButtonBounds.y &&
        toolCallCenterY <= currentButtonBounds.y + currentButtonBounds.height
      ) {
        return true;
      }
      const deltaY = Math.max(-200, Math.min(200, toolCallCenterY - currentButtonCenterY));
      await getVisibleChatScroll(page).evaluate((scroll, delta) => {
        (scroll as HTMLElement).scrollTop += delta;
      }, deltaY);
      return false;
    })
    .toBe(true);

  const currentButtonBounds = await scrollToBottomButton.boundingBox();
  expect(currentButtonBounds, "Expected scroll-to-bottom button to remain visible").not.toBeNull();
  const currentButtonCenterY = currentButtonBounds!.y + currentButtonBounds!.height / 2;
  const alignedToolCall = closestToolCallToY(
    await readRenderedToolCalls(toolCalls),
    currentButtonCenterY,
  )?.locator;
  expect(alignedToolCall, "Expected an aligned tool-call badge").toBeDefined();
  const [alignedButtonBounds, visibleToolCallBounds] = await Promise.all([
    scrollToBottomButton.boundingBox(),
    alignedToolCall!.boundingBox(),
  ]);
  expect(alignedButtonBounds, "Expected scroll-to-bottom button to remain visible").not.toBeNull();
  expect(
    visibleToolCallBounds,
    "Expected aligned tool-call badge to remain visible",
  ).not.toBeNull();
  const finalButtonBounds = alignedButtonBounds!;
  const finalToolCallBounds = visibleToolCallBounds!;

  const clickPoint = {
    x: finalToolCallBounds.x + 24,
    y: finalToolCallBounds.y + finalToolCallBounds.height / 2,
  };
  const toolCallReceivesPointer = await alignedToolCall!.evaluate((toolCall, point) => {
    const hit = document.elementFromPoint(point.x, point.y);
    return hit !== null && toolCall.contains(hit);
  }, clickPoint);
  const hitArea = {
    clickPoint,
    outsideButton:
      clickPoint.x < finalButtonBounds.x ||
      clickPoint.x > finalButtonBounds.x + finalButtonBounds.width,
    toolCallReceivesPointer,
    withinButtonBand:
      clickPoint.y >= finalButtonBounds.y &&
      clickPoint.y <= finalButtonBounds.y + finalButtonBounds.height,
  };
  await page.mouse.click(hitArea.clickPoint.x, hitArea.clickPoint.y);
  return {
    outsideButton: hitArea.outsideButton,
    toolCallReceivesPointer: hitArea.toolCallReceivesPointer,
    withinButtonBand: hitArea.withinButtonBand,
  };
}

/** Watches the visible scroll surface, including any replacement, through native paints. */
export async function watchScrollAnchor(page: Page, baseline: ScrollMetrics) {
  const recorder = await page.evaluateHandle(
    ({ selector, offset }) => {
      let greatestDrift = 0;
      const sample = () => {
        const scroll = Array.from(document.querySelectorAll<HTMLElement>(selector)).find((node) => {
          const box = node.getBoundingClientRect();
          return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility === "visible";
        });
        if (scroll) greatestDrift = Math.max(greatestDrift, Math.abs(scroll.scrollTop - offset));
      };
      const observer = new MutationObserver(sample);
      observer.observe(document, { childList: true, subtree: true, attributes: true });
      document.addEventListener("scroll", sample, true);
      sample();
      return {
        drift: () => greatestDrift,
        stop() {
          observer.disconnect();
          document.removeEventListener("scroll", sample, true);
        },
      };
    },
    { selector: CHAT_SCROLL_SELECTOR, offset: baseline.offsetY },
  );
  return {
    async expectFixed(): Promise<void> {
      await waitForBrowserPaint(page);
      const final = await readScrollMetrics(page);
      const greatestDrift = await recorder.evaluate((state) => state.drift());
      expect(greatestDrift, JSON.stringify({ baseline, final })).toBeLessThanOrEqual(
        DEFAULT_SCROLL_TOLERANCE_PX,
      );
      expect(
        Math.abs(final.offsetY - baseline.offsetY),
        JSON.stringify({ baseline, final }),
      ).toBeLessThanOrEqual(DEFAULT_SCROLL_TOLERANCE_PX);
    },
    async dispose(): Promise<void> {
      try {
        await recorder.evaluate((state) => state.stop());
      } finally {
        await recorder.dispose();
      }
    },
  };
}
