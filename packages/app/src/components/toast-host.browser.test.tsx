import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TOAST_FADE_MS,
  ToastViewport,
  useRegisterAppShellToastChrome,
  useToastHost,
  type ToastApi,
  type ToastState,
} from "@/components/toast-host";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
});

function mountToastHost(): {
  api: ToastApi;
  setPersistentToast: (toast: ToastState | null) => void;
} {
  let api: ToastApi | null = null;
  let setPersistentToast: ((toast: ToastState | null) => void) | null = null;
  function Host() {
    const host = useToastHost();
    const [persistentToast, setPersistent] = useState<ToastState | null>(null);
    api = host.api;
    setPersistentToast = setPersistent;
    return (
      <ToastViewport
        toast={host.toast}
        persistentToast={persistentToast}
        onDismiss={host.dismiss}
        placement="sidebar"
      />
    );
  }
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root?.render(
      <SafeAreaProvider>
        <Host />
      </SafeAreaProvider>,
    ),
  );
  if (!api || !setPersistentToast) throw new Error("The toast host did not render");
  return { api, setPersistentToast };
}

function shownMessage(): string | null {
  return document.querySelector('[data-testid="app-toast-message"]')?.textContent ?? null;
}

function makePersistentToast(content: string): ToastState {
  return {
    id: -1,
    content,
    nativeMessage: content,
    variant: "default",
    layout: "action",
    durationMs: null,
    testID: "workspace-selection-toast",
  };
}

describe("ToastViewport", () => {
  it("keeps a new toast when the toast it replaced times out before the next render", () => {
    vi.useFakeTimers();
    const { api: toast } = mountToastHost();
    act(() => {
      toast.show("Installed review");
    });
    act(() => {
      vi.advanceTimersByTime(2199);
    });

    // The new toast is in state, but React has not rendered it, so the old toast's timer is
    // still scheduled when it expires.
    act(() => {
      toast.show("Reloaded review");
      vi.advanceTimersByTime(1);
    });

    expect(shownMessage()).toBe("Reloaded review");
    act(() => {
      vi.advanceTimersByTime(2199);
    });
    expect(shownMessage()).toBe("Reloaded review");
  });

  it("fades the sidebar toast from its current anchor after the sidebar shrinks", () => {
    const { api: toast } = mountToastHost();
    const sidebar = container!;
    sidebar.style.position = "relative";
    sidebar.style.height = "160px";

    let dismiss = () => {};
    act(() => {
      dismiss = toast.show("Workspace archived", { durationMs: null });
    });
    const initialGap = gapAboveSidebarEdge(sidebar);

    // Parent layout can move the toast without a React update to the toast itself.
    sidebar.style.height = "120px";
    expect(gapAboveSidebarEdge(sidebar)).toBeCloseTo(initialGap, 0);

    act(() => dismiss());
    expect(gapAboveSidebarEdge(sidebar)).toBeCloseTo(initialGap, 0);
  });

  it("keeps the sidebar container height and toast position intact across every fade frame, blocks pointer events immediately, and unmounts after the fade", async () => {
    controlToastAnimation();
    const { api: toast } = mountToastHost();
    const sidebar = container!;
    sidebar.style.position = "relative";
    sidebar.style.width = "320px";
    sidebar.style.height = "240px";

    let dismiss = () => {};
    act(() => {
      dismiss = toast.show("Workspace archived", {
        durationMs: null,
        testID: "workspace-archived-toast",
      });
    });

    const alertBefore = sidebar.querySelector<HTMLElement>(
      '[data-testid="workspace-archived-toast"]',
    );
    const slotBefore = alertBefore?.parentElement;
    const stackBefore = slotBefore?.parentElement;
    if (!alertBefore || !slotBefore || !stackBefore) throw new Error("Toast tree is not mounted");

    await finishToastEntrance(slotBefore);

    const beforeAlertRect = alertBefore.getBoundingClientRect();
    const beforeStackHeight = stackBefore.getBoundingClientRect().height;
    expect(beforeStackHeight).toBeGreaterThan(0);

    act(() => dismiss());

    // A fading toast stops taking input and leaves the accessibility tree immediately.
    expect(getComputedStyle(slotBefore).pointerEvents).toBe("none");
    expect(slotBefore.getAttribute("aria-hidden")).toBe("true");

    const frames = await sampleWhileMounted(
      () => sidebar.querySelector<HTMLElement>('[data-testid="workspace-archived-toast"]'),
      (alert) => ({
        top: alert.getBoundingClientRect().top,
        bottom: alert.getBoundingClientRect().bottom,
        stackHeight: stackBefore.getBoundingClientRect().height,
        opacity: readOpacity(alert.parentElement!),
      }),
    );

    expect(frames.length).toBeGreaterThan(0);
    // At least one frame shows an intermediate fade state (not an instant unmount or jump).
    expect(frames.some((frame) => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
    for (const frame of frames) {
      expect(frame.top).toBeCloseTo(beforeAlertRect.top, 0);
      expect(frame.bottom).toBeCloseTo(beforeAlertRect.bottom, 0);
      expect(frame.stackHeight).toBeCloseTo(beforeStackHeight, 0);
    }
    expect(sidebar.querySelector('[data-testid="workspace-archived-toast"]')).toBeNull();
  });

  it("keeps a fading transient toast strictly above a persistent toast across every fade frame without collapsing the stack", async () => {
    controlToastAnimation();
    const { api: toast, setPersistentToast } = mountToastHost();
    const sidebar = container!;
    sidebar.style.position = "relative";
    sidebar.style.width = "320px";
    sidebar.style.height = "320px";

    let dismiss = () => {};
    act(() => {
      setPersistentToast(makePersistentToast("1 selected"));
      dismiss = toast.show("Workspace archived", {
        durationMs: null,
        testID: "workspace-archived-toast",
      });
    });

    const transientBefore = sidebar.querySelector<HTMLElement>(
      '[data-testid="workspace-archived-toast"]',
    );
    const persistentBefore = sidebar.querySelector<HTMLElement>(
      '[data-testid="workspace-selection-toast"]',
    );
    const transientSlot = transientBefore?.parentElement;
    const stack = transientSlot?.parentElement;
    if (!transientBefore || !persistentBefore || !transientSlot || !stack) {
      throw new Error("Stacked toast tree is not mounted");
    }

    await finishToastEntrance(transientSlot);

    const transientRectBefore = transientBefore.getBoundingClientRect();
    const persistentRectBefore = persistentBefore.getBoundingClientRect();
    const stackHeightBefore = stack.getBoundingClientRect().height;
    expect(transientRectBefore.bottom).toBeLessThan(persistentRectBefore.top);

    act(() => dismiss());

    const frames = await sampleWhileMounted(
      () => sidebar.querySelector<HTMLElement>('[data-testid="workspace-archived-toast"]'),
      (transient) => {
        const transientRect = transient.getBoundingClientRect();
        const persistentRect = persistentBefore.getBoundingClientRect();
        return {
          transientTop: transientRect.top,
          transientBottom: transientRect.bottom,
          persistentTop: persistentRect.top,
          stackHeight: stack.getBoundingClientRect().height,
          opacity: readOpacity(transient.parentElement!),
        };
      },
    );

    expect(frames.length).toBeGreaterThan(0);
    expect(frames.some((frame) => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
    for (const frame of frames) {
      expect(frame.transientTop).toBeCloseTo(transientRectBefore.top, 0);
      expect(frame.transientBottom).toBeLessThan(frame.persistentTop);
      expect(frame.persistentTop).toBeCloseTo(persistentRectBefore.top, 0);
      expect(frame.stackHeight).toBeCloseTo(stackHeightBefore, 0);
    }
    expect(sidebar.querySelector('[data-testid="workspace-archived-toast"]')).toBeNull();
    // Persistent bar stays anchored at the exact same position after the transient toast clears.
    expect(persistentBefore.getBoundingClientRect().top).toBeCloseTo(persistentRectBefore.top, 0);
  });

  it("replaces a mid-fade toast in place without duplicating alerts or letting the cancelled fade clear it", async () => {
    controlToastAnimation();
    const { api: toast } = mountToastHost();
    const sidebar = container!;
    sidebar.style.position = "relative";
    sidebar.style.width = "320px";
    sidebar.style.height = "240px";

    let dismissFirst = () => {};
    act(() => {
      dismissFirst = toast.show("First archive", { durationMs: null });
    });

    const firstSlot = sidebar.querySelector<HTMLElement>('[role="alert"]')?.parentElement;
    if (!firstSlot) throw new Error("First toast slot is not mounted");
    await finishToastEntrance(firstSlot);

    act(() => dismissFirst());
    await act(() => vi.advanceTimersByTimeAsync(TOAST_FADE_MS / 2));
    expect(readOpacity(firstSlot)).toBeGreaterThan(0);
    expect(readOpacity(firstSlot)).toBeLessThan(0.95);
    expect(sidebar.querySelectorAll('[role="alert"]')).toHaveLength(1);

    act(() => {
      toast.show("Second archive", { durationMs: null });
    });

    expect(sidebar.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(shownMessage()).toBe("Second archive");
    expect(firstSlot.getAttribute("aria-hidden")).not.toBe("true");

    // Complete every frame through both the old exit deadline and the new entrance deadline.
    await act(() => vi.advanceTimersByTimeAsync(TOAST_FADE_MS + FRAME_MS));
    expect(sidebar.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(shownMessage()).toBe("Second archive");
    expect(sidebar.querySelector('[role="alert"]')?.parentElement).toBe(firstSlot);
    expect(readOpacity(firstSlot)).toBe(1);
  });

  it("blocks pointer events while fading and unmounts after the fade in app-shell placement", async () => {
    controlToastAnimation();
    let api: ToastApi | null = null;
    function AppShellHost() {
      const host = useToastHost();
      api = host.api;
      return <ToastViewport toast={host.toast} onDismiss={host.dismiss} placement="app-shell" />;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <SafeAreaProvider>
          <AppShellHost />
        </SafeAreaProvider>,
      ),
    );
    if (!api) throw new Error("The app-shell toast host did not render");

    let dismiss = () => {};
    act(() => {
      dismiss = api!.show("Copied", { durationMs: null, testID: "app-shell-toast" });
    });

    const alertBefore = document.querySelector<HTMLElement>('[data-testid="app-shell-toast"]');
    // Walk up to the fading Animated.View slot wrapping the widthBoundary.
    const fadingSlot = alertBefore?.parentElement?.parentElement;
    if (!alertBefore || !fadingSlot) throw new Error("App-shell toast is not mounted");
    await finishToastEntrance(fadingSlot);
    const rectBefore = alertBefore.getBoundingClientRect();

    act(() => dismiss());

    expect(getComputedStyle(fadingSlot).pointerEvents).toBe("none");
    expect(fadingSlot.getAttribute("aria-hidden")).toBe("true");

    const frames = await sampleWhileMounted(
      () => document.querySelector<HTMLElement>('[data-testid="app-shell-toast"]'),
      (alert) => ({
        top: alert.getBoundingClientRect().top,
        opacity: readOpacity(alert.parentElement!.parentElement!),
      }),
    );

    expect(frames.length).toBeGreaterThan(0);
    expect(frames.some((frame) => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
    for (const frame of frames) {
      expect(frame.top).toBeCloseTo(rectBefore.top, 0);
    }
    expect(document.querySelector('[data-testid="app-shell-toast"]')).toBeNull();
  });

  it("clears desktop workspace chrome top/left/right insets when registered and resets on unmount", async () => {
    let api: ToastApi | null = null;
    let setChromeActive: ((active: boolean) => void) | null = null;
    function ChromeHost() {
      const host = useToastHost();
      const [active, setActive] = useState(false);
      api = host.api;
      setChromeActive = setActive;
      useRegisterAppShellToastChrome(active, { topExtra: 38, left: 260, right: 0 });
      return <ToastViewport toast={host.toast} onDismiss={host.dismiss} placement="app-shell" />;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <SafeAreaProvider>
          <ChromeHost />
        </SafeAreaProvider>,
      ),
    );
    if (!api || !setChromeActive) throw new Error("Chrome host did not render");

    act(() => {
      api!.show("Agent archived", { durationMs: null, testID: "chrome-toast" });
    });
    const alert = document.querySelector<HTMLElement>('[data-testid="chrome-toast"]');
    const slot = alert?.parentElement?.parentElement as HTMLElement | null;
    if (!alert || !slot) throw new Error("Chrome toast is not mounted");
    const defaultTop = alert.getBoundingClientRect().top;
    const defaultLeft = Number.parseFloat(getComputedStyle(slot).left);

    act(() => {
      setChromeActive!(true);
    });
    const clearedRect = alert.getBoundingClientRect();
    expect(clearedRect.top - defaultTop).toBe(42);
    expect(Number.parseFloat(getComputedStyle(slot).left) - defaultLeft).toBe(260);

    act(() => {
      setChromeActive!(false);
    });
    expect(alert.getBoundingClientRect().top).toBe(defaultTop);
    expect(Number.parseFloat(getComputedStyle(slot).left)).toBe(defaultLeft);
  });
});

function readOpacity(element: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(element).opacity);
}

const FRAME_MS = 16;

function controlToastAnimation(): void {
  vi.useFakeTimers({
    toFake: [
      "performance",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "setTimeout",
      "clearTimeout",
    ],
  });
}

async function finishToastEntrance(element: HTMLElement): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(TOAST_FADE_MS + FRAME_MS));
  expect(readOpacity(element)).toBe(1);
}

async function sampleWhileMounted<T>(
  query: () => HTMLElement | null,
  read: (element: HTMLElement) => T,
): Promise<T[]> {
  const samples: T[] = [];
  // Allow a frame for the animation to start and one for its final update to reach the DOM.
  const frames = Math.ceil(TOAST_FADE_MS / FRAME_MS) + 2;
  for (let frame = 0; frame < frames; frame += 1) {
    const element = query();
    if (!element) break;
    samples.push(read(element));
    await act(() => vi.advanceTimersByTimeAsync(FRAME_MS));
  }
  expect(query()).toBeNull();
  return samples;
}

function gapAboveSidebarEdge(sidebar: HTMLElement): number {
  const toast = sidebar.querySelector('[role="alert"]');
  if (!toast) throw new Error("The toast is missing");
  return sidebar.getBoundingClientRect().bottom - toast.getBoundingClientRect().bottom;
}
