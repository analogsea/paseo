import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

// Expires deadlines in processes the test starts, through a local socket named after each pid.
export interface ProcessClock {
  /** Add to the environment of the process the test spawns; the ones it starts inherit it. */
  nodeOptions: string;
  /**
   * Wait until the source file `setBy` sets a timer of `ms`, then move the process's Date.now
   * forward by `ms` and fire that timer alone.
   */
  expireTimer(pid: number, setBy: string, ms: number, signal?: AbortSignal): Promise<void>;
  /** Wait until the source reaches a deadline reserved by this clock. */
  waitForHeldTimer(pid: number, setBy: string, signal?: AbortSignal): Promise<void>;
  /** Move the process's Date.now forward, for a deadline it polls. No timer fires early. */
  advanceDate(pid: number, ms: number): Promise<void>;
  dispose(): void;
}

const HANG_GUARD_MS = 30_000;

export function createProcessClock(options?: {
  holdSetBy: string;
  releaseOnMessage: string;
}): ProcessClock {
  // Not os.tmpdir(): a long TMPDIR exceeds the length limit of a Unix socket path.
  const windows = process.platform === "win32";
  const directory = mkdtempSync(windows ? path.join(tmpdir(), "paseo-clock-") : "/tmp/clock-");
  const preload = new URL("./process-clock-preload.mjs", import.meta.url);
  preload.searchParams.set("sockets", pathToFileURL(directory).href);
  if (options) {
    preload.searchParams.set("holdSetBy", options.holdSetBy);
    preload.searchParams.set("releaseOnMessage", options.releaseOnMessage);
  }
  const send = (
    pid: number,
    request: { ms?: number; setBy?: string; observe?: boolean },
    signal?: AbortSignal,
  ) =>
    new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted();
      const what = request.observe
        ? `timer from ${request.setBy}`
        : `${request.ms} ms${request.setBy ? ` timer from ${request.setBy}` : ""}`;
      const address = windows
        ? String.raw`\\.\pipe\paseo-${path.basename(directory)}-${pid}`
        : path.join(directory, `${pid}.sock`);
      const socket = createConnection(address);
      const abort = () => socket.destroy(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      let reply = "";
      socket.on("connect", () => socket.write(JSON.stringify(request)));
      socket.on("data", (data) => (reply += String(data)));
      socket.on("error", reject);
      socket.setTimeout(HANG_GUARD_MS, () => {
        socket.destroy(new Error(`process ${pid} did not answer for ${what}`));
      });
      socket.on("close", () => {
        signal?.removeEventListener("abort", abort);
        if (reply === "done") resolve();
        else reject(new Error(`process ${pid} exited before ${what}`));
      });
    });
  return {
    nodeOptions: `--import=${preload.href}`,
    expireTimer: (pid, setBy, ms, signal) => send(pid, { ms, setBy }, signal),
    waitForHeldTimer: (pid, setBy, signal) => send(pid, { setBy, observe: true }, signal),
    advanceDate: (pid, ms) => send(pid, { ms }),
    dispose: () => rmSync(directory, { recursive: true, force: true }),
  };
}
