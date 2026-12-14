import { describe, expect, it } from "vitest";
import {
  attachSettingsNativeTransitions,
  shouldGuardSettingsRoot,
  handleSettingsRootRemoval,
  presentSettingsWebContent,
  type SettingsTransitionEvent,
} from "./content-presentation";

function createTestNavigationAdapter() {
  const transitionListeners = {
    transitionStart: new Set<(event: SettingsTransitionEvent) => void>(),
    transitionEnd: new Set<(event: SettingsTransitionEvent) => void>(),
  };
  function addListener(
    event: "transitionStart" | "transitionEnd",
    listener: (event: SettingsTransitionEvent) => void,
  ) {
    transitionListeners[event].add(listener);
    return () => {
      transitionListeners[event].delete(listener);
    };
  }

  return {
    transitionListenerCount: (event: "transitionStart" | "transitionEnd") =>
      transitionListeners[event].size,
    navigation: {
      addListener,
    },
    emitTransition(event: "transitionStart" | "transitionEnd", closing: boolean) {
      for (const listener of transitionListeners[event]) {
        listener({ data: { closing } });
      }
    },
  };
}

describe("settings content presentation", () => {
  it("presents web Settings content only when focused", () => {
    let presentCalls = 0;
    presentSettingsWebContent({
      isWebPlatform: true,
      focused: false,
      onPresent: () => {
        presentCalls += 1;
      },
    });
    expect(presentCalls).toBe(0);

    presentSettingsWebContent({
      isWebPlatform: true,
      focused: true,
      onPresent: () => {
        presentCalls += 1;
      },
    });
    expect(presentCalls).toBe(1);

    presentSettingsWebContent({
      isWebPlatform: false,
      focused: true,
      onPresent: () => {
        presentCalls += 1;
      },
    });
    expect(presentCalls).toBe(1);
  });

  it("presents native Settings on non-closing transitions and attaches listeners only on native", () => {
    const adapter = createTestNavigationAdapter();
    let presentCalls = 0;
    const onPresent = () => {
      presentCalls += 1;
    };

    const detachWeb = attachSettingsNativeTransitions({
      isWebPlatform: true,
      navigation: adapter.navigation,
      onPresent,
    });
    expect(adapter.transitionListenerCount("transitionStart")).toBe(0);
    expect(adapter.transitionListenerCount("transitionEnd")).toBe(0);
    detachWeb();

    const detachNative = attachSettingsNativeTransitions({
      isWebPlatform: false,
      navigation: adapter.navigation,
      onPresent,
    });
    expect(adapter.transitionListenerCount("transitionStart")).toBe(1);
    expect(adapter.transitionListenerCount("transitionEnd")).toBe(1);

    adapter.emitTransition("transitionStart", true);
    adapter.emitTransition("transitionEnd", true);
    expect(presentCalls).toBe(0);

    adapter.emitTransition("transitionStart", false);
    adapter.emitTransition("transitionEnd", false);
    expect(presentCalls).toBe(2);

    detachNative();
    expect(adapter.transitionListenerCount("transitionStart")).toBe(0);
    expect(adapter.transitionListenerCount("transitionEnd")).toBe(0);
  });

  it("opens the sidebar over compact native Settings root on Back when closed", () => {
    expect(
      shouldGuardSettingsRoot({
        isWebPlatform: false,
        isRoot: true,
        isCompact: true,
        canOpenSidebar: true,
      }),
    ).toBe(true);
    const actions: string[] = [];
    let open = false;
    const remove = (action: string) =>
      handleSettingsRootRemoval(
        action,
        open,
        () => {
          open = true;
          actions.push("sidebar");
        },
        () => actions.push("repeat"),
      );
    remove("NAVIGATE");
    remove("POP_TO");
    remove("GO_BACK");
    expect(open).toBe(true);
    remove("POP");
    open = false;
    remove("POP");
    expect(actions).toEqual(["repeat", "repeat", "sidebar", "repeat", "sidebar"]);
  });

  it("does not guard detail screens, wide layouts, hostless state, or web", () => {
    for (const input of [
      { isWebPlatform: true, isRoot: true, isCompact: true, canOpenSidebar: true },
      { isWebPlatform: false, isRoot: false, isCompact: true, canOpenSidebar: true },
      { isWebPlatform: false, isRoot: true, isCompact: false, canOpenSidebar: true },
      { isWebPlatform: false, isRoot: true, isCompact: true, canOpenSidebar: false },
    ]) {
      expect(shouldGuardSettingsRoot(input)).toBe(false);
    }
  });
});
