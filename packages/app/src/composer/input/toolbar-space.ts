import { createContext, useCallback, useContext, useState } from "react";
import type { LayoutChangeEvent } from "react-native";
import type { ControlSizing } from "@/components/ui/control-geometry";
import { composerToolbarGeometry } from "@/composer/agent-controls/layout";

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
 * choice moving the answer. Null until measured, and outside a composer toolbar.
 */
const ToolbarControlsWidthContext = createContext<number | null>(null);

export const ToolbarControlsWidthProvider = ToolbarControlsWidthContext.Provider;

export function useToolbarControlsWidth(): number | null {
  return useContext(ToolbarControlsWidthContext);
}

/**
 * Measures the left group against its contents. The group grows to fill the row, while the
 * contents keep their natural width until there is no room left, so the difference is the slack.
 * The attach button leads the group at a fixed size; the controls may take the rest.
 */
export function useToolbarMeasure(input: { showsAttach: boolean; sizing: ControlSizing }) {
  const { controlSize, controlGap } = composerToolbarGeometry(input.sizing);
  const attachWidth = input.showsAttach ? controlSize + controlGap : 0;
  const [groupWidth, setGroupWidth] = useState<number | null>(null);
  const [contentWidth, setContentWidth] = useState<number | null>(null);
  const onGroupLayout = useCallback((event: LayoutChangeEvent) => {
    setGroupWidth(event.nativeEvent.layout.width);
  }, []);
  const onContentLayout = useCallback((event: LayoutChangeEvent) => {
    setContentWidth(event.nativeEvent.layout.width);
  }, []);
  const spareWidth =
    groupWidth !== null && contentWidth !== null ? Math.max(0, groupWidth - contentWidth) : null;
  const controlsWidth = groupWidth !== null ? Math.max(0, groupWidth - attachWidth) : null;
  return { spareWidth, controlsWidth, onGroupLayout, onContentLayout };
}
