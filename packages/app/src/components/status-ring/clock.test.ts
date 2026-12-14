/**
 * @vitest-environment jsdom
 */
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const motion = vi.hoisted(() => ({ reduced: false }));

import { useIndicatorMotion } from "@/components/indicator-motion";
vi.mock("react-native", () => ({ AccessibilityInfo: { addEventListener: vi.fn() } }));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => motion.reduced }));
vi.mock("@/components/retained-panel", () => ({ useRetainedPanelActive: () => true }));
vi.mock("@/hooks/use-app-visible", () => ({ useAppVisible: () => true }));
it("keeps a ring still under reduced motion", () => {
  const ring = renderHook(() => useIndicatorMotion());
  expect(ring.result.current).toBe("moving");
  motion.reduced = true;
  ring.rerender();
  expect(ring.result.current).toBe("resting");
  ring.unmount();
});
