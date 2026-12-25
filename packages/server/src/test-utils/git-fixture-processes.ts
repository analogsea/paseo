import { expect, onTestFinished, vi } from "vitest";
import * as spawn from "../utils/spawn.js";

// Use only for fixtures that start Git in a detached POSIX group. Track the actual group
// from spawn, including failures before the fixture publishes its readiness file.
export function trackFixtureGit(argument: string) {
  const running = new Set<number>();
  const groups = new Set<number>();
  const spawnProcess = spawn.spawnProcess;
  const observer = vi.spyOn(spawn, "spawnProcess").mockImplementation((command, args, options) => {
    const child = spawnProcess(command, args, options);
    const pid = child.pid;
    if (command === "git" && options?.detached && pid && args.includes(argument)) {
      groups.add(pid);
      running.add(pid);
      child.once("close", () => {
        running.delete(pid);
        try {
          // A helper can outlive the Git leader after closing its inherited stdio.
          process.kill(-pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") groups.delete(pid);
        }
      });
    }
    return child;
  });
  let cleanup: Promise<void> | undefined;
  const reap = () =>
    (cleanup ??= (async () => {
      observer.mockRestore();
      for (const pid of groups) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      await expect.poll(() => running.size, { interval: 0, timeout: 5_000 }).toBe(0);
    })());
  onTestFinished(reap);
  return reap;
}

// The event is real I/O. Poll with zero virtual time so readiness cannot fire product deadlines.
export async function waitForGitFixtureSignal(signal: Promise<unknown>, description: string) {
  let ready = false;
  void signal.then(() => (ready = true));
  await expect.poll(() => ready, { interval: 0, timeout: 5_000, message: description }).toBe(true);
}
