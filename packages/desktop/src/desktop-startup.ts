export interface DesktopStartupDependencies {
  hasPendingGuiLaunchRequest: boolean;
  runCliPassthroughIfRequested: () => Promise<boolean>;
  inheritLoginShellEnv: () => void;
  bootstrapGui: () => Promise<void>;
}

export function usesBundledDesktopRenderer(input: {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  appPath: string;
  nixAppRoot: string | undefined;
}): boolean {
  // The Linux Nix wrapper launches an app directory with Electron's default executable.
  return input.isPackaged || (input.platform === "linux" && input.nixAppRoot === input.appPath);
}

export async function runDesktopStartup(deps: DesktopStartupDependencies): Promise<void> {
  if (!deps.hasPendingGuiLaunchRequest && (await deps.runCliPassthroughIfRequested())) {
    return;
  }

  deps.inheritLoginShellEnv();
  await deps.bootstrapGui();
}
