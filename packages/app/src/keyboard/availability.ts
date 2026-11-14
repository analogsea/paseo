import { createContext, useContext, useSyncExternalStore } from "react";
import { hardwareKeyboardPresence } from "./internal/presence";

export type HardwareKeyboardPresenceSource = Pick<
  typeof hardwareKeyboardPresence,
  "getSnapshot" | "subscribe"
>;

const HardwareKeyboardPresenceContext =
  createContext<HardwareKeyboardPresenceSource>(hardwareKeyboardPresence);

/** Overrides hardware keyboard presence for subtrees under test. */
export const HardwareKeyboardPresenceProvider = HardwareKeyboardPresenceContext.Provider;

export function useHardwareKeyboardPresent(): boolean {
  const source = useContext(HardwareKeyboardPresenceContext);
  return useSyncExternalStore(source.subscribe, source.getSnapshot, () => false);
}

interface KeyboardShortcutEnvironment {
  isNative: boolean;
  isCompact: boolean;
  hasHardwareKeyboard: boolean;
}

/** Wide layouts get shortcuts; native ones only while a hardware keyboard is attached. */
export function keyboardShortcutsAvailable({
  isNative: native,
  isCompact,
  hasHardwareKeyboard,
}: KeyboardShortcutEnvironment): boolean {
  return !isCompact && (!native || hasHardwareKeyboard);
}

export const useKeyboardShortcutsAvailable = useHardwareKeyboardPresent;
