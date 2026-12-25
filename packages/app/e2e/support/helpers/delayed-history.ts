import { expect, type Page } from "@playwright/test";
import { waitForBrowserPaint } from "./browser-paint";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";

declare global {
  interface Window {
    __e2eHistoryGoDelayMs?: number;
    __e2eDelayedHistory?: { started: number; delivered: number };
  }
}

const ROOT_LAYOUT_SELECTOR = '[data-testid="wide-shell"]';
const ROOT_LAYOUT_MARKER_ATTR = "data-e2e-root-marker";
const ROOT_LAYOUT_MARKER_VALUE = "alive";

/**
 * Delays `window.history.go` calls in the browser so `popstate` arrives
 * after Expo Router's wait window (or exercises late-arrival recovery when > 1000 ms).
 */
export async function delayBrowserHistoryGo(page: Page, delayMs: number): Promise<void> {
  await page.clock.install();
  await page.addInitScript((initialDelayMs) => {
    const win = window;
    win.__e2eHistoryGoDelayMs = initialDelayMs;
    const navigation = { started: 0, delivered: 0 };
    win.__e2eDelayedHistory = navigation;
    const pending: number[] = [];
    win.addEventListener("popstate", () => {
      const request = pending.shift();
      if (request !== undefined) navigation.delivered = request;
    });
    const originalGo = window.history.go.bind(window.history);
    window.history.go = function delayedHistoryGo(delta?: number) {
      const delay = win.__e2eHistoryGoDelayMs ?? 0;
      const request = ++navigation.started;
      window.setTimeout(() => {
        pending.push(request);
        originalGo(delta);
      }, delay);
    };
  }, delayMs);
}

export async function setBrowserHistoryGoDelay(page: Page, delayMs: number): Promise<void> {
  await page.evaluate((ms) => {
    window.__e2eHistoryGoDelayMs = ms;
  }, delayMs);
}

/**
 * Stamps the currently mounted root-layout shell element so a subsequent check
 * can prove the exact same DOM node survived navigation without remounting.
 */
export async function markRootLayoutNode(page: Page): Promise<void> {
  const rootShell = page.locator(ROOT_LAYOUT_SELECTOR).first();
  await expect(rootShell).toBeVisible({ timeout: 30_000 });
  await page.evaluate(
    ({ selector, attr, value }) => {
      const el = document.querySelector(selector);
      if (!el) {
        throw new Error(`Missing root layout node for selector: ${selector}`);
      }
      el.setAttribute(attr, value);
      (window as typeof window & { __e2eRootLayoutNode?: Element }).__e2eRootLayoutNode = el;
    },
    {
      selector: ROOT_LAYOUT_SELECTOR,
      attr: ROOT_LAYOUT_MARKER_ATTR,
      value: ROOT_LAYOUT_MARKER_VALUE,
    },
  );
}

export async function expectRootLayoutUnbroken(page: Page): Promise<void> {
  const intact = await page.evaluate(
    ({ selector, attr, value }) => {
      const win = window as typeof window & { __e2eRootLayoutNode?: Element };
      const current = document.querySelector(selector);
      const saved = win.__e2eRootLayoutNode;
      return (
        Boolean(saved) &&
        Boolean(current) &&
        saved === current &&
        current?.isConnected === true &&
        current?.getAttribute(attr) === value
      );
    },
    {
      selector: ROOT_LAYOUT_SELECTOR,
      attr: ROOT_LAYOUT_MARKER_ATTR,
      value: ROOT_LAYOUT_MARKER_VALUE,
    },
  );
  expect(intact).toBe(true);
}

export async function expectRouteStaysOnWorkspace(
  page: Page,
  input: { serverId: string; workspaceId: string; observeMs?: number },
): Promise<void> {
  const expectedRoute = buildHostWorkspaceRoute(input.serverId, input.workspaceId);
  const observeMs = input.observeMs ?? 1_500;
  for (let elapsed = 0; elapsed <= observeMs; elapsed += 100) {
    if (elapsed > 0) {
      await page.clock.runFor(100);
      await waitForBrowserPaint(page);
    }
    const current = new URL(page.url());
    expect(`${current.pathname}${current.search}`).toBe(expectedRoute);
  }
  // history.go queues native browser navigation. Advancing its delay does not
  // deliver the popstate event or give the router a chance to apply it.
  await expect
    .poll(async () => {
      const navigation = await page.evaluate(() => window.__e2eDelayedHistory);
      return navigation && navigation.started > 0 && navigation.delivered === navigation.started;
    })
    .toBe(true);
  await waitForBrowserPaint(page);
  const current = new URL(page.url());
  expect(`${current.pathname}${current.search}`).toBe(expectedRoute);
}
