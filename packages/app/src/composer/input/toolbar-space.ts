import { createContext, useCallback, useContext, useState } from "react";
import type { LayoutChangeEvent } from "react-native";
import type { ControlSizing } from "@/components/ui/control-geometry";
import { composerToolbarGeometry } from "@/composer/agent-controls/layout";
import { readMeasuredWidth } from "@/hooks/use-container-width";

/**
 * Touch-sized the plus is all thin arms, so beside the picker's glyph the same gap reads wider.
 * Its highlight can overlap the picker's: only one control is ever pressed.
 */
export const ATTACH_BUTTON_MARGIN_RIGHT = { touch: -2, pointer: 0 } as const;

/**
 * Width the composer toolbar's left controls have to spare. It reaches 0 once the right side
 * crowds them and they shrink to fit. Null until measured, and outside a composer toolbar.
 */
const ToolbarSpareWidthContext = createContext<number | null>(null);

export const ToolbarSpareWidthProvider = ToolbarSpareWidthContext.Provider;

export function useToolbarSpareWidth(): number | null {
  return useContext(ToolbarSpareWidthContext);
}

/**
 * Width the agent controls may take in the composer toolbar. It depends only on the row, never on
 * what the controls currently show, so a control can choose its labels by it without its own
 * choice moving the answer. Null until measured, and undefined outside a composer toolbar.
 */
const ToolbarControlsWidthContext = createContext<number | null | undefined>(undefined);

export const ToolbarControlsWidthProvider = ToolbarControlsWidthContext.Provider;

export function useToolbarControlsWidth(): number | null | undefined {
  return useContext(ToolbarControlsWidthContext);
}

/**
 * Measures the left group against its contents. The group grows to fill the row, while the
 * contents keep their natural width until there is no room left, so the difference is the slack.
 * The attach button leads the group at a fixed size; the controls may take the rest.
 */
export function useToolbarMeasure(input: { showsAttach: boolean; sizing: ControlSizing }) {
  const { controlSize, controlGap } = composerToolbarGeometry(input.sizing);
  const attachWidth = input.showsAttach
    ? controlSize + ATTACH_BUTTON_MARGIN_RIGHT[input.sizing] + controlGap
    : 0;
  const [groupWidth, setGroupWidth] = useState<number | null>(null);
  const [contentWidth, setContentWidth] = useState<number | null>(null);
  const onGroupLayout = useCallback((event: LayoutChangeEvent) => {
    const width = readMeasuredWidth(event);
    if (width !== null) setGroupWidth(width);
  }, []);
  const onContentLayout = useCallback((event: LayoutChangeEvent) => {
    const width = readMeasuredWidth(event);
    if (width !== null) setContentWidth(width);
  }, []);
  const spareWidth =
    groupWidth !== null && contentWidth !== null ? Math.max(0, groupWidth - contentWidth) : null;
  const controlsWidth = groupWidth !== null ? Math.max(0, groupWidth - attachWidth) : null;
  return { spareWidth, controlsWidth, onGroupLayout, onContentLayout };
}
