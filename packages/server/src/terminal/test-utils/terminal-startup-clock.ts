import type { createTerminal } from "../terminal.js";

export async function createTerminalOnStartupClock(
  create: typeof createTerminal,
  options: Parameters<typeof createTerminal>[0],
  waitForShellInitialization: NonNullable<Parameters<typeof createTerminal>[1]> = () =>
    Promise.resolve(),
): ReturnType<typeof createTerminal> {
  return create(options, waitForShellInitialization);
}
