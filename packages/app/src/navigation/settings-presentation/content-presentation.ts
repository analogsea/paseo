export interface SettingsTransitionEvent {
  data: { closing: boolean };
}

export interface SettingsTransitionNavigation {
  addListener: (
    event: "transitionStart" | "transitionEnd",
    listener: (event: SettingsTransitionEvent) => void,
  ) => () => void;
}

export function attachSettingsNativeTransitions(input: {
  isWebPlatform: boolean;
  navigation: SettingsTransitionNavigation;
  onPresent: () => void;
}): () => void {
  if (input.isWebPlatform) return () => {};
  const handleTransition = ({ data }: SettingsTransitionEvent) => {
    if (!data.closing) input.onPresent();
  };
  const unsubscribeStart = input.navigation.addListener("transitionStart", handleTransition);
  const unsubscribeEnd = input.navigation.addListener("transitionEnd", handleTransition);
  return () => {
    unsubscribeStart();
    unsubscribeEnd();
  };
}

export function shouldGuardSettingsRoot(input: {
  isWebPlatform: boolean;
  isRoot: boolean;
  isCompact: boolean;
  canOpenSidebar: boolean;
}): boolean {
  return !input.isWebPlatform && input.isRoot && input.isCompact && input.canOpenSidebar;
}

export function handleSettingsRootRemoval(
  action: string,
  sidebarOpen: boolean,
  openSidebar: () => void,
  repeat: () => void,
): void {
  if (!sidebarOpen && (action === "GO_BACK" || action === "POP")) openSidebar();
  else repeat();
}

export function presentSettingsWebContent(input: {
  isWebPlatform: boolean;
  focused: boolean;
  onPresent: () => void;
}): void {
  if (input.isWebPlatform && input.focused) input.onPresent();
}
