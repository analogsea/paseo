import { EXPLORER_WORKSPACE_MIN_WIDTH } from "@/components/explorer-sidebar-layout";
import { MIN_DESKTOP_CENTER_WIDTH } from "@/shell-layout/viewport-model";
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "@/stores/panel-store";

export { MIN_DESKTOP_CENTER_WIDTH };

/**
 * The overlay sidebar starts at the window's left edge, over the workspace's safe-area padding, so
 * its content takes the left inset itself. The dock sits inside app chrome, which already pads it.
 */
export function resolveDesktopSidebarInsetLeft(input: {
  overlay: boolean;
  safeAreaLeft: number;
}): number {
  return input.overlay ? input.safeAreaLeft : 0;
}

/**
 * The overlay sidebar also starts at the window's top edge, over the layout surface's top padding,
 * so it takes the window's top inset. The dock reads the inset the surface leaves its content.
 */
export function resolveDesktopSidebarInsetTop(input: {
  overlay: boolean;
  safeAreaTop: number;
  windowSafeAreaTop: number;
}): number {
  return input.overlay ? input.windowSafeAreaTop : input.safeAreaTop;
}

function resolveDesktopPanelWidth(input: {
  requestedWidth: number;
  viewportWidth: number;
  minimumWidth: number;
  maximumWidth: number;
}): number {
  "worklet";
  const maximumVisibleWidth = Math.max(
    input.minimumWidth,
    Math.min(input.maximumWidth, input.viewportWidth - MIN_DESKTOP_CENTER_WIDTH),
  );
  return Math.max(input.minimumWidth, Math.min(maximumVisibleWidth, input.requestedWidth));
}

export function resolveDesktopSidebarWidth(input: {
  requestedWidth: number;
  viewportWidth: number;
}): number {
  "worklet";
  return resolveDesktopPanelWidth({
    ...input,
    minimumWidth: MIN_SIDEBAR_WIDTH,
    maximumWidth: MAX_SIDEBAR_WIDTH,
  });
}

export function resolveSidebarActivity(
  visible: boolean,
  compact: boolean,
  mobileActive: boolean,
): boolean {
  return visible && (!compact || mobileActive);
}

export type MenuPressOutcome = "toggle-sidebar" | "show-sidebar-over-explorer";

/**
 * The last press wins. When the menu would open the sidebar but an open
 * Explorer leaves the sidebar no room to share the width, the sidebar takes
 * over and Explorer closes. A sidebar that is flagged open yet hidden by
 * Explorer counts as closed, since the user cannot see it, so the press
 * ignores that flag.
 */
export function resolveMenuPressOutcome(input: {
  isCompactLayout: boolean;
  explorerOpen: boolean;
  requestedSidebarWidth: number;
  viewportWidth: number;
}): MenuPressOutcome {
  if (input.isCompactLayout || !input.explorerOpen) return "toggle-sidebar";
  const sidebarFits =
    input.viewportWidth -
      resolveDesktopSidebarWidth({
        requestedWidth: input.requestedSidebarWidth,
        viewportWidth: input.viewportWidth,
      }) >=
    EXPLORER_WORKSPACE_MIN_WIDTH;
  if (sidebarFits) return "toggle-sidebar";
  return "show-sidebar-over-explorer";
}
