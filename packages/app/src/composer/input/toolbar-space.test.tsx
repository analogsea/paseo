/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import type { LayoutChangeEvent } from "react-native";
import { describe, expect, it } from "vitest";
import { useToolbarMeasure } from "./toolbar-space";

function layout(width: number): LayoutChangeEvent {
  return { nativeEvent: { layout: { x: 0, y: 0, width, height: 36 } } } as LayoutChangeEvent;
}

describe("useToolbarMeasure", () => {
  it("gives the controls what the attach button leaves, by its laid-out width", () => {
    const { result, rerender } = renderHook(useToolbarMeasure, {
      initialProps: { showsAttach: true, sizing: "touch" as const },
    });
    expect(result.current.controlsWidth).toBeNull();

    act(() => result.current.onGroupLayout(layout(216)));
    // 36 points less the 2 that the picker overlaps.
    expect(result.current.controlsWidth).toBe(182);

    rerender({ showsAttach: false, sizing: "touch" });
    expect(result.current.controlsWidth).toBe(216);
  });

  it("keeps its widths while a retained tab is hidden and reports zero", () => {
    const { result } = renderHook(() => useToolbarMeasure({ showsAttach: true, sizing: "touch" }));
    act(() => {
      result.current.onGroupLayout(layout(250));
      result.current.onContentLayout(layout(200));
    });
    act(() => {
      result.current.onGroupLayout(layout(0));
      result.current.onContentLayout(layout(0));
    });
    expect(result.current).toMatchObject({ controlsWidth: 216, spareWidth: 50 });
  });
});
