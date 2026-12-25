import type { ChildProcess } from "node:child_process";
import diagnosticsChannel from "node:diagnostics_channel";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createHostTransportFactory } from "./transport.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

/**
 * Stand-in for `ssh -W 127.0.0.1:<port> <host>`: relays stdio to the daemon port in a separate process.
 */
async function fakeSshEnv(): Promise<{
  env: NodeJS.ProcessEnv;
  holdFile: string;
  bufferedFile: string;
  releaseFile: string;
  muteFile: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-fake-ssh-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "ssh");
  const holdFile = join(dir, "hold");
  const bufferedFile = join(dir, "buffered");
  const releaseFile = join(dir, "release");
  const muteFile = join(dir, "mute");
  await writeFile(
    script,
    `#!/usr/bin/env node
const net = require("net");
const fs = require("fs");
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("-W") + 1].split(":")[1]);
const socket = net.connect(port, "127.0.0.1");
const hold = ${JSON.stringify(holdFile)};
const release = ${JSON.stringify(releaseFile)};
const queued = [];
let ended = false;
let watching = false;
const flush = () => {
  if (fs.existsSync(hold) && !fs.existsSync(release)) return;
  for (const chunk of queued.splice(0)) socket.write(chunk);
  if (ended && !muted()) socket.end();
};
process.stdin.on("data", (chunk) => {
  queued.push(chunk);
  if (fs.existsSync(hold) && !fs.existsSync(release)) {
    if (!watching) {
      watching = true;
      let fired = false;
      const check = () => {
        if (fired || !fs.existsSync(release)) return;
        fired = true;
        watcher.close();
        flush();
      };
      const watcher = fs.watch(${JSON.stringify(dir)}, check);
      check();
    }
    fs.writeFileSync(${JSON.stringify(bufferedFile)}, "buffered");
  }
  flush();
});
const muted = () => fs.existsSync(${JSON.stringify(muteFile)});
process.stdin.on("end", () => { ended = true; flush(); });
socket.on("data", (chunk) => { if (!muted()) process.stdout.write(chunk); });
socket.on("close", () => { if (!muted()) process.exit(0); });
socket.on("error", () => process.exit(1));
`,
  );
  await chmod(script, 0o755);
  return {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
    holdFile,
    bufferedFile,
    releaseFile,
    muteFile,
  };
}

async function openSshTransport() {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  const received: string[] = [];
  wss.on("connection", (socket) => {
    socket.on("message", (data) => received.push(data.toString()));
  });

  const ssh = await fakeSshEnv();
  const spawned = Promise.withResolvers<ChildProcess>();
  const capture = (message: unknown) => {
    const child = (message as { process: ChildProcess }).process;
    child.once("spawn", () => {
      if (child.spawnfile !== "ssh") return;
      cleanup.push(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
        child.kill("SIGKILL");
        await exited;
      });
      spawned.resolve(child);
    });
  };
  diagnosticsChannel.subscribe("child_process", capture);
  cleanup.push(async () => diagnosticsChannel.unsubscribe("child_process", capture));
  const transport = createHostTransportFactory(
    `ssh://fake-host?daemonPort=${address.port}`,
    undefined,
    { sshEnv: ssh.env },
  )({ url: "ws://host-connector/ws" });
  transport.onError(() => undefined);
  await new Promise<void>((resolve) => transport.onOpen(resolve));
  const child = await spawned.promise;
  diagnosticsChannel.unsubscribe("child_process", capture);
  const sshPid = child.pid!;
  const sshIsRunning = () => {
    try {
      process.kill(sshPid, 0);
      return true;
    } catch {
      return false;
    }
  };
  return { transport, received, sshIsRunning, child, ...ssh };
}

describe.skipIf(process.platform === "win32")("closing an ssh:// host", () => {
  test("a message sent just before close reaches the daemon", async () => {
    const { transport, received, holdFile, bufferedFile, releaseFile } = await openSshTransport();
    await writeFile(holdFile, "");
    transport.send("terminal input");
    try {
      await expect.poll(() => existsSync(bufferedFile)).toBe(true);
      expect(received).toEqual([]);
      transport.close(1000, "Client closed");
    } finally {
      await writeFile(releaseFile, "");
    }
    await expect.poll(() => received).toEqual(["terminal input"]);
  });

  test("releases the tunnel once the daemon answers the close", async () => {
    const { transport, sshIsRunning } = await openSshTransport();

    transport.close(1000, "Client closed");

    await expect.poll(sshIsRunning, { timeout: 1500 }).toBe(false);
  });

  test("releases the tunnel after the grace period when the daemon never answers", async () => {
    const { transport, sshIsRunning, muteFile, child } = await openSshTransport();
    await writeFile(muteFile, "");
    const kill = vi.spyOn(child, "kill");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      transport.close(1000, "Client closed");
      await vi.advanceTimersByTimeAsync(1_999);
      expect(kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(kill).toHaveBeenCalledOnce();
      // The kill request precedes OS reaping.
      vi.useRealTimers();
      await expect.poll(sshIsRunning, { timeout: 4000 }).toBe(false);
    } finally {
      kill.mockRestore();
      vi.useRealTimers();
    }
  });
});
