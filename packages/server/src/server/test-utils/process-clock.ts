import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Expires deadlines of a supervisor, daemon or terminal worker the test started. POSIX only: it
// talks to each process over a Unix socket named after its pid.
export interface ProcessClock {
  /** Add to the environment of the process the test spawns; the ones it starts inherit it. */
  nodeOptions: string;
  /**
   * Wait until the source file `setBy` sets a timer of `ms`, then move the process's Date.now
   * forward by `ms` and fire that timer alone.
   */
  expireTimer(pid: number, setBy: string, ms: number): Promise<void>;
  /** Move the process's Date.now forward, for a deadline it polls. No timer fires early. */
  advanceDate(pid: number, ms: number): Promise<void>;
  dispose(): void;
}

const HANG_GUARD_MS = 30_000;

export function createProcessClock(): ProcessClock {
  // Not os.tmpdir(): a long TMPDIR exceeds the length limit of a Unix socket path.
  const directory = mkdtempSync("/tmp/clock-");
  const preload = new URL("./process-clock-preload.mjs", import.meta.url);
  preload.searchParams.set("sockets", pathToFileURL(directory).href);
  const send = (pid: number, request: { ms: number; setBy?: string }) =>
    new Promise<void>((resolve, reject) => {
      const what = `${request.ms} ms${request.setBy ? ` timer from ${request.setBy}` : ""}`;
      const socket = createConnection(path.join(directory, `${pid}.sock`));
      let reply = "";
      socket.on("connect", () => socket.write(JSON.stringify(request)));
      socket.on("data", (data) => (reply += String(data)));
      socket.on("error", reject);
      socket.setTimeout(HANG_GUARD_MS, () => {
        socket.destroy(new Error(`process ${pid} did not answer for ${what}`));
      });
      socket.on("close", () => {
        if (reply === "done") resolve();
        else reject(new Error(`process ${pid} exited before ${what}`));
      });
    });
  return {
    nodeOptions: `--import=${preload.href}`,
    expireTimer: (pid, setBy, ms) => send(pid, { ms, setBy }),
    advanceDate: (pid, ms) => send(pid, { ms }),
    dispose: () => rmSync(directory, { recursive: true, force: true }),
  };
}
