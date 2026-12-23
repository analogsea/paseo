/**
 * @vitest-environment jsdom
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StreamViewportHandle } from "./strategy";
import { createNativeStreamStrategy } from "./strategy-native";

vi.mock("@/keyboard/flick-dismiss", () => ({
  useFlickKeyboardDismiss: () => ({ onScroll: vi.fn(), onScrollBeginDrag: vi.fn() }),
}));

const scrollToEnd = vi.fn();
interface ListEvents {
  onContentSizeChange(width: number, height: number): void;
  onScroll(event: ReturnType<typeof scrollEvent>): void;
  onScrollBeginDrag(event: ReturnType<typeof scrollEvent>): void;
  onReady(): void;
}
let list: ListEvents;

// Drive native event ordering without relying on a browser's layout and scroll delivery.
vi.mock("@legendapp/list/react-native", () => ({
  LegendList(props: ListEvents & { ref: React.Ref<unknown> }) {
    list = props;
    React.useImperativeHandle(props.ref, () => ({
      cancelScroll: vi.fn(),
      anchorVisibleContent: () => null,
      getNativeScrollRef: () => ({ scrollToEnd }),
    }));
    return null;
  },
}));

function scrollEvent(height: number) {
  return {
    nativeEvent: {
      contentOffset: { y: height - 708 },
      contentSize: { height },
      layoutMeasurement: { height: 708, width: 400 },
    },
  };
}

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  scrollToEnd.mockClear();
  root = createRoot(document.createElement("div"));
  const strategy = createNativeStreamStrategy();
  act(() =>
    root.render(
      strategy.render({
        agentId: "chat",
        segments: {
          historyVirtualized: [],
          historyMounted: [
            {
              kind: "assistant_message",
              id: "reply",
              text: "Latest reply",
              timestamp: new Date(0),
            },
          ],
          liveHead: [],
        },
        boundary: { hasVirtualizedHistory: false, hasMountedHistory: true, hasLiveHead: false },
        renderers: {
          renderHistoryMountedRow: () => null,
          renderHistoryVirtualizedRow: () => null,
          renderLiveHeadRow: () => null,
          renderLiveAuxiliary: () => null,
        },
        listEmptyComponent: null,
        viewportRef: React.createRef<StreamViewportHandle>(),
        routeBottomAnchorRequest: { reason: "resume", agentId: "chat", requestKey: "chat:resume" },
        isAuthoritativeHistoryReady: true,
        onNearBottomChange: vi.fn(),
        onNearHistoryStart: async () => false,
        isLoadingOlderHistory: false,
        hasOlderHistory: false,
        olderHistoryProgressKey: null,
        scrollEnabled: true,
        listStyle: null,
        baseListContentContainerStyle: null,
        forwardListContentContainerStyle: null,
        contentMaxWidth: undefined,
      }),
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("waits for placement before scrolling a reopened chat to its native end", () => {
  act(() => {
    // The first scroll still describes an older layout while the list places new messages.
    list.onContentSizeChange(400, 13931);
    list.onScroll(scrollEvent(10399));
    vi.advanceTimersToNextFrame();
  });
  expect(scrollToEnd).not.toHaveBeenCalled();

  act(() => {
    list.onReady();
    // A size report can arrive before React commits the end pin.
    list.onContentSizeChange(400, 15287);
    vi.advanceTimersToNextFrame();
  });
  expect(scrollToEnd).not.toHaveBeenCalled();
  act(() => {
    vi.advanceTimersToNextFrame();
  });
  expect(scrollToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
});

it("lets a drag take over before placement finishes", () => {
  act(() => {
    list.onScroll(scrollEvent(10399));
    list.onScrollBeginDrag(scrollEvent(10399));
    list.onReady();
  });
  act(() => {
    vi.advanceTimersToNextFrame();
  });
  expect(scrollToEnd).not.toHaveBeenCalled();
});
