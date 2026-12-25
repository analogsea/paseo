import { spawn, type ChildProcess } from "node:child_process";
import { on } from "node:events";
import type { Readable } from "node:stream";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
  stat,
  appendFile,
  rename,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hashDaemonPassword } from "@getpaseo/server/auth";
import { savePersistedConfig } from "@getpaseo/server/configuration";
import { startDaemonInstance, readDaemonInstance } from "@getpaseo/server/daemon-control";
import { afterAll, describe, expect, test, vi } from "vitest";
import { connectToDaemon } from "../../utils/client.js";

const repo = fileURLToPath(new URL("../../../../..", import.meta.url));
const cli = path.join(repo, "packages/cli/dist/index.js");

// Reserved ports come from below every OS's ephemeral range (Linux starts at
// 32768, macOS and Windows at 49152). A port from port 0 is ephemeral, and the
// OS may give it to another process between the reservation and the daemon's
// listen. A port from this range is never handed out that way.
const reservedPorts = { first: 20_000, count: 12_000 };
const claimedPorts = new Set<number>();

// Use stdout delivery as the acknowledgement for each file mutation.
async function waitForOutput(
  stream: Readable,
  readOutput: () => string,
  matches: (output: string) => boolean,
) {
  const chunks = on(stream, "data", {
    close: ["end", "close"],
    signal: AbortSignal.timeout(25_000),
  });
  try {
    if (matches(readOutput())) return;
    for await (const _ of chunks) {
      if (matches(readOutput())) return;
    }
    throw new Error(`CLI stdout closed before the expected output: ${readOutput()}`);
  } finally {
    await chunks.return?.();
  }
}

async function stopLogFollower(
  child: ChildProcess,
  closed: Promise<unknown>,
  signal: NodeJS.Signals,
) {
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 10_000);
  try {
    child.kill(signal);
    await closed;
    if (timedOut) throw new Error(`Log follower did not stop after ${signal}`);
  } finally {
    clearTimeout(timeout);
  }
}

async function holdWorkerUntilReleased(root: string, timeoutMs?: number) {
  const preload = path.join(root, "held-worker.mjs");
  const release = path.join(root, "worker-release");
  const advance = path.join(root, "advance-deadline");
  await writeFile(
    preload,
    `
      import { existsSync, watch } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import timers from "node:timers/promises";
      import path from "node:path";
      const waitForFile = (file, signal) => new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const done = () => {
          watcher.close();
          signal?.removeEventListener("abort", abort);
        };
        const abort = () => {
          done();
          reject(signal.reason);
        };
        const check = () => {
          if (existsSync(file)) {
            done();
            resolve();
          }
        };
        const watcher = watch(path.dirname(file), check);
        signal?.addEventListener("abort", abort, { once: true });
        check();
      });
      if (process.argv[1]?.endsWith("daemon-worker.js")) {
        await waitForFile(${JSON.stringify(release)}, AbortSignal.timeout(90_000));
      } else if (process.argv[1] === ${JSON.stringify(cli)} && ${timeoutMs ?? 0} > 0) {
        let offset = 0;
        const now = Date.now();
        Date.now = () => now + offset;
        const delay = timers.setTimeout;
        timers.setTimeout = async (ms, value, options) => {
          if (ms !== 100 || !options?.signal) return delay(ms, value, options);
          await waitForFile(${JSON.stringify(advance)}, options.signal);
          offset = ${timeoutMs ?? 0};
          return value;
        };
        syncBuiltinESMExports();
      }
    `,
  );
  return {
    env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    release,
    advance: () => writeFile(advance, ""),
  };
}

async function port() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = reservedPorts.first + Math.floor(Math.random() * reservedPorts.count);
    if (claimedPorts.has(value)) continue;
    claimedPorts.add(value);
    if (await isFree(value)) return value;
  }
  throw new Error("No free test port");
}

function isFree(value: number) {
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(value, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function pollUntil<T>(
  read: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeout: number,
  description: string,
): Promise<T> {
  return await vi.waitFor(
    async () => {
      const value = await read();
      if (!predicate(value))
        throw new Error(`Waiting for ${description}: ${JSON.stringify(value)}`);
      return value;
    },
    { timeout },
  );
}

// Port zero lets the daemon bind its own port, with no gap for another
// process to take a reserved one. Use it when the test needs no fixed port.
const ownPort = "127.0.0.1:0";

const compileCacheDir = await mkdtemp(path.join(tmpdir(), "paseo-lifecycle-compile-cache-"));
afterAll(async () => {
  await rm(compileCacheDir, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "paseo lifecycle "));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_"))),
    HOME: root,
    USERPROFILE: root,
    NODE_COMPILE_CACHE: compileCacheDir,
  };
  const homes = [path.join(root, "a"), path.join(root, "b")];
  const owned = new Map<string, { pid: number; startedAt: string }>();
  async function run(args: string[], overrides: NodeJS.ProcessEnv = {}, signal?: AbortSignal) {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      signal,
      env: { ...env, ...overrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error(`CLI timed out: ${args.join(" ")}\n${stderr}`));
      }, 45_000);
      child.once("error", reject);
      child.once("close", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    for (const home of homes) {
      try {
        const lock = JSON.parse(await readFile(path.join(home, "paseo.pid"), "utf8"));
        owned.set(home, lock);
      } catch {
        /* No acquired launch. */
      }
    }
    return { code, stdout, stderr, json: () => JSON.parse(stdout) };
  }
  async function ok(args: string[], overrides?: NodeJS.ProcessEnv, signal?: AbortSignal) {
    const result = await run(["--json", ...args], overrides, signal);
    expect(result.code, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(0);
    return result.json();
  }
  async function liveStatus(home: string, overrides?: NodeJS.ProcessEnv) {
    // A connected socket can outlive a status RPC timeout without reporting the worker.
    return pollUntil(
      () => ok(["status", "--home", home], overrides),
      (status) => status?.connectedDaemon === "reachable" && typeof status?.workerPid === "number",
      30_000,
      "reachable daemon worker status",
    );
  }
  async function configure(
    home: string,
    listen: string,
    agents?: Parameters<typeof savePersistedConfig>[1]["agents"],
  ) {
    savePersistedConfig(home, {
      daemon: { listen, relay: { enabled: false } },
      agents,
      features: {
        webUi: { enabled: false },
        dictation: { enabled: false },
        voiceMode: { enabled: false },
      },
    });
  }
  async function close() {
    for (const [home, captured] of owned) {
      try {
        const lock = JSON.parse(await readFile(path.join(home, "paseo.pid"), "utf8"));
        if (lock.pid === captured.pid && lock.startedAt === captured.startedAt) {
          await run(["daemon", "stop", "--home", home, "--force", "--timeout", "2"]);
        }
      } catch {
        /* Already exited. */
      }
    }
    await rm(root, { recursive: true, force: true });
  }
  return { root, homes, env, run, ok, liveStatus, configure, close };
}

test("--replace-supervisor uses the installed runner and persisted config, retaining ownership and a live terminal", async () => {
  const f = await fixture();
  const home = f.homes[0]!;
  const savedPort = await port(),
    legacyPort = await port();
  let client: Awaited<ReturnType<typeof connectToDaemon>> | undefined;
  try {
    await f.configure(home, `127.0.0.1:${savedPort}`);
    const oldRunner = path.join(f.root, "legacy-supervisor.mjs");
    const launches = path.join(f.root, "legacy-launches.txt");
    await writeFile(
      oldRunner,
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(launches)}, 'old-launch\\n');\nawait import(${JSON.stringify(pathToFileURL(path.join(repo, "packages/server/dist/scripts/supervisor-entrypoint.js")).href)});\n`,
    );
    const launch = await startDaemonInstance({
      home,
      command: process.execPath,
      args: [oldRunner],
      env: { ...f.env, PASEO_LISTEN: `127.0.0.1:${legacyPort}` },
      mode: "deployment",
      desktopManaged: true,
      timeoutMs: 30_000,
    });
    const before = await f.liveStatus(home);
    expect(before.listen).toBe(`127.0.0.1:${legacyPort}`);
    client = await connectToDaemon({ target: { kind: "instance", home }, timeout: 10_000 });
    const workspace = await client.createWorkspace({ source: { kind: "directory", path: f.root } });
    expect(workspace.workspace?.id).toBeTruthy();
    const terminal = await client.createTerminal(f.root, "survive replacement", undefined, {
      workspaceId: workspace.workspace!.id,
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
    });
    expect(terminal.error).toBeNull();
    expect(terminal.terminal?.id).toBeTruthy();
    const terminalId = terminal.terminal!.id;
    await client.close();
    const replaced = await f.ok(
      ["daemon", "restart", "--home", home, "--replace-supervisor", "--timeout", "30"],
      { PASEO_SERVER_ID: "unrelated-invoking-environment" },
    );
    expect(replaced.previousSupervisorPid).toBe(launch.instance.pid);
    expect(replaced.supervisorPid).not.toBe(launch.instance.pid);
    const after = await f.liveStatus(home);
    expect(after.listen).toBe(`127.0.0.1:${savedPort}`);
    expect(after.serverId).toBe(before.serverId);
    expect(after.desktopManaged).toBe(true);
    expect(after.daemonVersion).toBe(
      JSON.parse(await readFile(path.join(repo, "packages/server/package.json"), "utf8")).version,
    );
    expect(await readFile(launches, "utf8")).toBe("old-launch\n");
    client = await connectToDaemon({ target: { kind: "instance", home }, timeout: 10_000 });
    expect((await client.listTerminals(f.root)).terminals.some((t) => t.id === terminalId)).toBe(
      true,
    );
  } finally {
    await client?.close();
    await f.close();
  }
}, 90_000);

describe.concurrent("daemon lifecycle", () => {
  test("managed two-home restart retains its supervisor and never routes ordinary commands or stop to the other home", async () => {
    const f = await fixture();
    const [a, b] = f.homes as [string, string];
    const portA = await port(),
      portB = await port(),
      movedPort = await port();
    try {
      await f.configure(a, `127.0.0.1:${portA}`);
      await f.configure(b, `127.0.0.1:${portB}`);
      const launchA = await f.ok(["start", "--home", a, "--timeout", "30"]);
      const poisoned = {
        PASEO_HOME: a,
        PASEO_HOST: `127.0.0.1:${portA}`,
        PASEO_LISTEN: `127.0.0.1:${portA}`,
        PORT: String(portA),
        PASEO_WEB_UI_ENABLED: "true",
        PASEO_RELAY_ENABLED: "true",
      };
      const launchB = await f.ok(["daemon", "start", "--home", b, "--timeout", "30"], poisoned);
      expect(launchA.listen).toBe(`127.0.0.1:${portA}`);
      expect(launchB.listen).toBe(`127.0.0.1:${portB}`);
      const beforeA = await f.liveStatus(a);
      const beforeB = await f.liveStatus(b, poisoned);
      if (process.platform !== "win32") {
        for (const home of [a, b]) expect((await stat(home)).mode & 0o777).toBe(0o700);
        expect(existsSync(path.join(f.root, ".paseo"))).toBe(false);
      }

      const repoB = path.join(f.root, "project-b");
      await mkdir(repoB);
      await f.ok(["project", "create", repoB, "--home", b], poisoned);
      expect(await f.ok(["project", "ls", "--home", a])).toEqual([]);
      expect((await f.ok(["project", "ls", "--home", b], poisoned)).length).toBe(1);
      const stream = await f.run(["logs", "missing-agent", "--follow", "--home", b], poisoned);
      expect(stream.stderr).toContain("No agent found matching: missing-agent");
      const restart = await f.ok(["restart", "--home", b, "--timeout", "30"], poisoned);
      expect(restart.supervisorPid).toBe(launchB.pid);
      expect(restart.workerPid).not.toBe(beforeB.workerPid);
      const saved = await f.ok(
        ["daemon", "config", "set", "daemon.listen", `127.0.0.1:${movedPort}`, "--home", b],
        poisoned,
      );
      expect(saved.restartRequiredPaths).toContain("daemon.listen");
      await f.ok(["daemon", "restart", "--home", b, "--timeout", "30"], poisoned);
      const moved = await f.liveStatus(b);
      expect(moved.listen).toBe(`127.0.0.1:${movedPort}`);
      expect(moved.pid).toBe(launchB.pid);
      await f.ok(["daemon", "stop", "--home", b], poisoned);
      const stoppedQuery = await f.run(["--json", "project", "ls", "--home", b], poisoned);
      expect(stoppedQuery.code).toBe(1);
      expect(stoppedQuery.stderr).toContain("DAEMON_NOT_RUNNING");
      const afterA = await f.liveStatus(a);
      expect(afterA.workerPid).toBe(beforeA.workerPid);
      expect(afterA.pid).toBe(beforeA.pid);
      expect(await f.ok(["project", "ls", "--home", a])).toEqual([]);
    } finally {
      await f.close();
    }
  }, 120_000);

  test("removed flags and ambiguous targets fail before side effects; observation does not create a home", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.ok(["status", "--home", home]);
      await f.ok(["daemon", "config", "get", "--home", home]);
      expect(existsSync(home)).toBe(false);
      for (const args of [
        ["start", "--port", "12345"],
        ["start", "--foreground"],
        ["daemon", "restart", "--no-relay"],
      ]) {
        const result = await f.run(["--json", ...args, "--home", home]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("REMOVED_LAUNCH_OPTION");
        expect(existsSync(home)).toBe(false);
      }
      const ambiguous = await f.run(["--home", home, "project", "ls", "--host", "unused:12345"]);
      expect(ambiguous.stderr).toContain("Choose either --home or --host");
      expect(existsSync(home)).toBe(false);
    } finally {
      await f.close();
    }
  }, 30_000);

  test("local status uses the credential and reports the server id of a password-protected daemon", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.configure(home, ownPort);
      const configPath = path.join(home, "config.json");
      const config = JSON.parse(await readFile(configPath, "utf8"));
      config.daemon.auth = { password: await hashDaemonPassword("secret") };
      await writeFile(configPath, JSON.stringify(config));
      await f.ok(["start", "--home", home, "--timeout", "30"]);
      const authenticated = await f.liveStatus(home, { PASEO_PASSWORD: "secret" });
      expect(await f.ok(["daemon", "status", "--home", home])).toMatchObject({
        connectedDaemon: "reachable",
        serverId: authenticated.serverId,
      });
    } finally {
      await f.close();
    }
  }, 60_000);

  test("an occupied initial or replacement address fails without false readiness or killing its owner", async () => {
    const f = await fixture();
    const [a, b] = f.homes as [string, string];
    const portA = await port(),
      portB = await port();
    try {
      await f.configure(a, `127.0.0.1:${portA}`);
      await f.configure(b, `127.0.0.1:${portA}`);
      await f.ok(["start", "--home", a, "--timeout", "30"]);
      const before = await f.liveStatus(a);
      const failed = await f.run(["--json", "start", "--home", b, "--timeout", "30"]);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("DAEMON_START_FAILED");
      await f.ok(["daemon", "config", "set", "daemon.listen", `127.0.0.1:${portB}`, "--home", b]);
      await f.ok(["start", "--home", b, "--timeout", "30"]);
      await f.ok(["daemon", "config", "set", "daemon.listen", `127.0.0.1:${portA}`, "--home", b]);
      const restart = await f.run(["--json", "restart", "--home", b, "--timeout", "30"]);
      expect(restart.code).toBe(1);
      expect(restart.stderr).toContain("RESTART_NOT_CONFIRMED");
      await f.ok(["daemon", "stop", "--home", b]);
      expect((await f.liveStatus(a)).workerPid).toBe(before.workerPid);
    } finally {
      await f.close();
    }
  }, 120_000);

  test("a slow worker outlives the caller's readiness deadline and remains stoppable", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.configure(home, `127.0.0.1:${await port()}`);
      const heldWorker = await holdWorkerUntilReleased(f.root, 1_000);
      const start = f.run(["--json", "start", "--home", home, "--timeout", "1"], {
        ...heldWorker.env,
      });
      await pollUntil(() => readDaemonInstance(home), Boolean, 10_000, "supervisor lock");
      await heldWorker.advance();
      const launch = await start;
      expect(launch.code).toBe(1);
      expect(launch.stderr).toContain("DAEMON_NOT_READY");
      expect(launch.stderr).toContain("remains running");
      expect(launch.stderr).toContain("Logs:");
      expect(launch.stderr).toContain("Status:");
      expect(launch.stderr).toContain("Stop:");
      const pending = await f.ok(["status", "--home", home]);
      expect(pending.localDaemon).toBe("not_ready");
      expect(pending.listen).toBeNull();
      process.kill(pending.pid, 0);
      const already = await f.ok(["start", "--home", home]);
      expect(already.action).toBe("already_running");
      expect(already.pid).toBe(pending.pid);
      await writeFile(heldWorker.release, "ready");
      await f.liveStatus(home);
      await f.ok(["project", "ls", "--home", home]);
      expect((await f.ok(["status", "--home", home])).pid).toBe(pending.pid);
      await f.ok(["daemon", "stop", "--home", home]);
    } finally {
      await f.close();
    }
  }, 60_000);

  test("worker restart preserves an already-running legacy supervisor's launch flags", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    const filePort = await port(),
      launchPort = await port();
    try {
      await f.configure(home, `127.0.0.1:${filePort}`);
      const launch = await startDaemonInstance({
        home,
        command: process.execPath,
        args: [
          path.join(repo, "packages/server/dist/scripts/supervisor-entrypoint.js"),
          "--no-relay",
          "--no-web-ui",
        ],
        // The legacy CLI translated --port into PASEO_LISTEN before spawning.
        env: { ...f.env, PASEO_LISTEN: `127.0.0.1:${launchPort}` },
        mode: "deployment",
        timeoutMs: 30_000,
      });
      const before = await f.liveStatus(home);
      expect(before.listen).toBe(`127.0.0.1:${launchPort}`);
      const restarted = await f.ok(["restart", "--home", home, "--timeout", "30"], {
        PASEO_LISTEN: `127.0.0.1:${filePort}`,
      });
      expect(restarted.supervisorPid).toBe(launch.instance.pid);
      expect(restarted.workerPid).not.toBe(before.workerPid);
      expect((await f.ok(["status", "--home", home])).listen).toBe(before.listen);
    } finally {
      await f.close();
    }
  }, 60_000);

  test.skipIf(process.platform === "win32")(
    "POSIX stop ignores a wrong endpoint even with copied identities; supported live identity overrides still restart",
    async () => {
      const f = await fixture();
      const [a, b] = f.homes as [string, string];
      try {
        await f.configure(a, `127.0.0.1:${await port()}`);
        await f.configure(b, `127.0.0.1:${await port()}`);
        await writeFile(path.join(b, "server-id"), "saved-b");
        await f.ok(["start", "--home", a, "--timeout", "30"]);
        await f.ok(["start", "--home", b, "--timeout", "30"], { PASEO_SERVER_ID: "live-b" });
        const beforeA = await f.liveStatus(a);
        expect((await f.liveStatus(b)).serverId).toBe("live-b");
        await f.ok(["restart", "--home", b, "--timeout", "30"]);
        const bLock = JSON.parse(await readFile(path.join(b, "paseo.pid"), "utf8"));
        await writeFile(
          path.join(b, "paseo.pid"),
          JSON.stringify({ ...bLock, listen: beforeA.listen }),
        );
        await writeFile(path.join(b, "server-id"), beforeA.serverId);
        await f.ok(["daemon", "stop", "--home", b]);
        expect((await f.liveStatus(a)).workerPid).toBe(beforeA.workerPid);
      } finally {
        await f.close();
      }
    },
    60_000,
  );

  test.skipIf(process.platform === "win32").each([["start"], ["daemon", "run"]])(
    "explicit cancellation before readiness cleans up only this launch: %j",
    async (...launchArgs) => {
      const f = await fixture();
      const home = f.homes[0]!;
      let child: ReturnType<typeof spawn> | undefined;
      try {
        await f.configure(home, `127.0.0.1:${await port()}`);
        const heldWorker = await holdWorkerUntilReleased(f.root);
        child = spawn(process.execPath, [cli, ...launchArgs, "--home", home], {
          cwd: repo,
          env: { ...f.env, ...heldWorker.env },
          stdio: "ignore",
        });
        const exited = new Promise((resolve) => child!.once("exit", resolve));
        // The lock file exists before its contents identify the supervisor.
        const supervisorPid = await pollUntil(
          async () => (await readDaemonInstance(home))?.pid,
          (pid): pid is number => typeof pid === "number",
          10_000,
          "supervisor pid",
        );
        await f.ok(["status", "--home", home]);
        child.kill("SIGINT");
        await exited;
        expect(() => process.kill(supervisorPid!, 0)).toThrow();
        expect((await f.ok(["status", "--home", home])).localDaemon).toBe("stopped");
      } finally {
        child?.kill("SIGTERM");
        await f.close();
      }
    },
    60_000,
  );

  test.runIf(process.platform === "win32")(
    "Windows unbound stop requires explicit force",
    async () => {
      const f = await fixture();
      const home = f.homes[0]!;
      try {
        await f.configure(home, `127.0.0.1:${await port()}`);
        const heldWorker = await holdWorkerUntilReleased(f.root, 1_000);
        const start = f.run(["--json", "start", "--home", home, "--timeout", "1"], {
          ...heldWorker.env,
        });
        await pollUntil(() => readDaemonInstance(home), Boolean, 10_000, "supervisor lock");
        await heldWorker.advance();
        const pending = await start;
        expect(pending.stderr).toContain("DAEMON_NOT_READY");
        const refused = await f.run(["--json", "daemon", "stop", "--home", home]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("STOP_NO_GRACEFUL_CHANNEL");
        const stopped = await f.ok(["daemon", "stop", "--home", home, "--force"]);
        expect(stopped.forced).toBe(true);
        expect(stopped.usedLifecycleRpc).toBe(false);
      } finally {
        await f.close();
      }
    },
    60_000,
  );

  test("empty explicit selectors never select the ambient daemon or create local state", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.configure(home, ownPort);
      await f.ok(["start", "--home", home]);
      const before = await f.liveStatus(home);
      for (const args of [
        ["daemon", "stop", "--home", ""],
        ["daemon", "stop", "--host", ""],
        ["start", "--home", ""],
        ["daemon", "config", "set", "daemon.relay.enabled", "true", "--home", ""],
      ]) {
        const refused = await f.run(["--json", ...args], { PASEO_HOME: home });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("TARGET_INVALID");
        expect((await f.liveStatus(home)).workerPid).toBe(before.workerPid);
        expect(existsSync(path.join(f.root, "paseo.pid"))).toBe(false);
        expect(existsSync(path.join(f.root, "config.json"))).toBe(false);
      }
    } finally {
      await f.close();
    }
  }, 60_000);

  test.skipIf(process.platform === "win32")(
    "restart confirms the replacement worker when a provider probe is slow",
    async () => {
      const f = await fixture();
      const home = f.homes[0]!;
      const release = path.join(f.root, "probe-release");
      const tick = path.join(f.root, "advance-status-clock");
      let restarting: Promise<unknown> | undefined;
      const restartControl = new AbortController();
      try {
        await f.configure(home, `127.0.0.1:${await port()}`);
        const provider = path.join(f.root, "slow-provider");
        const marker = path.join(f.root, "probe-started");
        const original = path.join(f.root, "original-worker");
        const checkpoint = path.join(f.root, "status-checkpoint");
        const preload = path.join(f.root, "restart-status-clock.mjs");
        await writeFile(
          provider,
          `#!${process.execPath}
const { existsSync, readFileSync, watch, writeFileSync } = require("node:fs");
const original = ${JSON.stringify(original)};
const release = ${JSON.stringify(release)};
if (!existsSync(original) || String(process.ppid) === readFileSync(original, "utf8")) {
  console.log("provider 1.0.0");
} else {
  let fired = false;
  const reply = () => {
    if (fired || !existsSync(release)) return;
    fired = true;
    watcher.close();
    console.log("provider 1.0.0");
  };
  const watcher = watch(${JSON.stringify(f.root)}, reply);
  writeFileSync(${JSON.stringify(marker)}, String(process.ppid));
  reply();
}
`,
          { mode: 0o700 },
        );
        const configPath = path.join(home, "config.json");
        const config = JSON.parse(await readFile(configPath, "utf8"));
        config.agents = {
          ...config.agents,
          providers: { claude: { command: { mode: "replace", argv: [provider] } } },
        };
        await writeFile(configPath, JSON.stringify(config));
        const launch = await f.ok(["start", "--home", home, "--timeout", "30"]);
        const before = await f.liveStatus(home);
        await writeFile(original, String(before.workerPid));
        await writeFile(
          preload,
          `
import { existsSync, watch, writeFileSync } from "node:fs";
// Only the restart's post-request status deadlines use this manual clock.
const nativeSet = globalThis.setTimeout;
const nativeClear = globalThis.clearTimeout;
const clocks = new Map();
let statusCalls = 0;
globalThis.setTimeout = (callback, timeout, ...args) => {
  if (!new Error().stack?.includes(".getDaemonStatus") || ++statusCalls === 1) {
    return nativeSet(callback, timeout, ...args);
  }
  const checkpoint = ${JSON.stringify(checkpoint)};
  if (existsSync(checkpoint)) return nativeSet(callback, timeout, ...args);
  const handle = {};
  let advanced = false;
  const advance = () => {
    if (advanced || !existsSync(${JSON.stringify(tick)})) return;
    advanced = true;
    const expired = timeout <= 1_500;
    writeFileSync(checkpoint, expired ? "settled" : "pending");
    if (expired) queueMicrotask(() => callback(...args));
  };
  const watcher = watch(${JSON.stringify(f.root)}, advance);
  clocks.set(handle, watcher);
  advance();
  return handle;
};
globalThis.clearTimeout = (handle) => {
  const watcher = clocks.get(handle);
  if (!watcher) return nativeClear(handle);
  clocks.delete(handle);
  watcher.close();
};
`,
        );
        const restart = f.ok(
          ["restart", "--home", home, "--timeout", "30"],
          {
            NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
          },
          restartControl.signal,
        );
        restarting = restart;
        void restart.catch(() => undefined);
        const probe = await pollUntil(
          () => readFile(marker, "utf8").then(Number),
          (pid) => pid > 0 && pid !== before.workerPid,
          10_000,
          "replacement provider probe",
        );
        await writeFile(tick, "");
        const outcome = await pollUntil(
          () => readFile(checkpoint, "utf8"),
          Boolean,
          5_000,
          "virtual replacement status deadline check",
        );
        expect(outcome).toBe("pending");
        await writeFile(release, "");
        const restarted = await restart;
        expect(restarted.workerPid).toBe(probe);
        expect(restarted.supervisorPid).toBe(launch.pid);
        expect(restarted.workerPid).not.toBe(restarted.previousWorkerPid);
      } finally {
        restartControl.abort();
        await writeFile(tick, "");
        await writeFile(release, "");
        await restarting?.catch(() => undefined);
        await f.close();
      }
    },
    60_000,
  );

  test("IPv6 publication supports home-selected query and worker restart", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    const endpoint = `[::1]:${await port()}`;
    try {
      await f.configure(home, endpoint);
      const launch = await f.ok(["start", "--home", home, "--timeout", "30"]);
      expect(launch.listen).toBe(endpoint);
      expect(await f.ok(["project", "ls", "--home", home])).toEqual([]);
      const restarted = await f.ok(["restart", "--home", home, "--timeout", "30"]);
      expect(restarted.supervisorPid).toBe(launch.pid);
      expect(restarted.workerPid).not.toBe(restarted.previousWorkerPid);
    } finally {
      await f.close();
    }
  }, 60_000);

  test("raw log following subscribes to a stored agent that exists only in B", async () => {
    const f = await fixture();
    const [a, b] = f.homes as [string, string];
    let follower: ReturnType<typeof spawn> | undefined;
    let followerClosed: Promise<unknown> | undefined;
    try {
      await f.configure(a, ownPort);
      // Reading a stored, handle-less chat must work with its provider unavailable.
      await f.configure(b, ownPort, { providers: { codex: { enabled: false } } });
      const agentId = "4de8b157-7614-4c38-b189-e50e57fb9498";
      const now = new Date().toISOString();
      await mkdir(path.join(b, "agents"));
      await writeFile(
        path.join(b, "agents", `${agentId}.json`),
        JSON.stringify({
          id: agentId,
          provider: "codex",
          cwd: f.root,
          title: "B-only stored agent",
          createdAt: now,
          updatedAt: now,
          lastStatus: "closed",
          persistence: null,
        }),
      );
      const launchA = await f.ok(["start", "--home", a]);
      await f.ok(["start", "--home", b]);
      const absent = await f.run(["logs", agentId, "--home", a]);
      expect(absent.stderr).toContain(`No agent found matching: ${agentId}`);
      follower = spawn(
        process.execPath,
        [cli, "logs", agentId, "--follow", "--tail", "0", "--home", b],
        {
          cwd: f.root,
          env: { ...f.env, PASEO_HOME: a, PASEO_HOST: launchA.listen },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const child = follower;
      followerClosed = new Promise((resolve) => child.once("close", resolve));
      let output = "",
        errors = "";
      follower.stdout!.on("data", (data) => {
        output += data;
      });
      follower.stderr!.on("data", (data) => {
        errors += data;
      });
      await waitForOutput(
        follower.stdout!,
        () => output,
        (text) => text.includes("Following logs (no history;"),
      );
      expect(errors).not.toContain("No agent found matching");
    } finally {
      try {
        if (follower && followerClosed) {
          await stopLogFollower(follower, followerClosed, "SIGINT");
        }
      } finally {
        await f.close();
      }
    }
  }, 60_000);

  test("a connection pinned to an earlier supervisor refuses its replacement", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.configure(home, `127.0.0.1:${await port()}`);
      await f.ok(["start", "--home", home]);
      const captured = (await readDaemonInstance(home))!;
      await f.ok(["daemon", "stop", "--home", home]);
      await f.ok(["start", "--home", home]);
      const before = await f.liveStatus(home);
      await expect(
        connectToDaemon({ target: { kind: "instance", home }, instance: captured, timeout: 1000 }),
      ).rejects.toMatchObject({ code: "DAEMON_REPLACED" });
      expect((await f.liveStatus(home)).workerPid).toBe(before.workerPid);
    } finally {
      await f.close();
    }
  }, 60_000);

  test("foreground deployment retains environment until its owner ends the launch; endpoint stop reports acknowledgment", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    const fileEndpoint = `127.0.0.1:${await port()}`,
      deploymentEndpoint = `127.0.0.1:${await port()}`,
      changedEndpoint = `127.0.0.1:${await port()}`;
    let deployment: ReturnType<typeof spawn> | undefined;
    try {
      await f.configure(home, fileEndpoint);
      deployment = spawn(process.execPath, [cli, "daemon", "run", "--home", home], {
        cwd: f.root,
        env: { ...f.env, PASEO_LISTEN: deploymentEndpoint, PASEO_RELAY_ENABLED: "false" },
        stdio: "ignore",
      });
      await pollUntil(
        async () => (await readDaemonInstance(home))?.listen,
        (listen) => listen === deploymentEndpoint,
        30_000,
        `deployment listener ${deploymentEndpoint}`,
      );
      const before = await f.liveStatus(home);
      expect(before.configuredListen).toBe(fileEndpoint);
      const alreadyRunning = await f.run(["daemon", "run", "--home", home]);
      expect(alreadyRunning.code, alreadyRunning.stderr).toBe(0);
      expect((await f.liveStatus(home)).pid).toBe(before.pid);
      expect((await f.liveStatus(home)).workerPid).toBe(before.workerPid);
      const changed = await f.ok([
        "daemon",
        "config",
        "set",
        "daemon.listen",
        changedEndpoint,
        "--home",
        home,
      ]);
      expect(changed.overrideControlledPaths).toContain("daemon.listen");
      const restarted = await f.ok(["restart", "--home", home], { PASEO_LISTEN: fileEndpoint });
      expect(restarted.supervisorPid).toBe(before.pid);
      expect((await f.ok(["status", "--home", home])).listen).toBe(deploymentEndpoint);
      const exited = new Promise((resolve) => deployment!.once("exit", resolve));
      const remote = await f.ok(["daemon", "stop", "--host", deploymentEndpoint]);
      expect(remote.action).toBe("shutdown_requested");
      await exited;
      const managed = await f.ok(["start", "--home", home]);
      expect(managed.listen).toBe(changedEndpoint);
      expect(managed.pid).not.toBe(before.pid);
    } finally {
      if (deployment?.exitCode === null) deployment.kill("SIGTERM");
      await f.close();
    }
  }, 90_000);

  test("malformed configuration cannot turn a readiness timeout into launch cancellation", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    let starter: ReturnType<typeof spawn> | undefined;
    try {
      await f.configure(home, `127.0.0.1:${await port()}`);
      const configPath = path.join(home, "config.json");
      const saved = await readFile(configPath, "utf8");
      const heldWorker = await holdWorkerUntilReleased(f.root, 2_000);
      starter = spawn(
        process.execPath,
        [cli, "--json", "start", "--home", home, "--timeout", "2"],
        {
          cwd: f.root,
          env: { ...f.env, ...heldWorker.env },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let errors = "";
      starter.stderr!.on("data", (data) => {
        errors += data;
      });
      const exited = new Promise((resolve) => starter!.once("exit", resolve));
      await pollUntil(
        async () => (await readDaemonInstance(home))?.pid,
        (pid) => Boolean(pid),
        10_000,
        "daemon instance pid",
      );
      const captured = (await readDaemonInstance(home))!;
      await f.ok(["status", "--home", home]);
      await writeFile(configPath, "{");
      await heldWorker.advance();
      await exited;
      expect(errors).toContain("DAEMON_NOT_READY");
      expect(errors).toContain(path.join(home, "daemon.log"));
      process.kill(captured.pid, 0);
      await writeFile(configPath, saved);
      await f.ok(["status", "--home", home]);
    } finally {
      if (starter?.exitCode === null) starter.kill("SIGTERM");
      await f.close();
    }
  }, 60_000);

  test("a background start that fails before the supervisor logs names the cause in a log that exists", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    const configPath = path.join(home, "config.json");
    try {
      await mkdir(home, { recursive: true });
      await writeFile(configPath, '{"version":1,');
      const failed = await f.run(["daemon", "start", "--home", home, "--timeout", "30"]);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain(`Logs: ${path.join(home, "daemon.log")}`);
      expect(failed.stderr).toContain(`Invalid JSON in ${configPath}`);
      expect(await readFile(path.join(home, "daemon.log"), "utf8")).toContain(
        `Invalid JSON in ${configPath}`,
      );
    } finally {
      await f.close();
    }
  }, 60_000);

  test("onboarding preserves an existing MCP choice independently of native tool setup", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.configure(home, `127.0.0.1:${await port()}`);
      await f.ok(["daemon", "config", "set", "daemon.mcp.enabled", "false", "--home", home]);
      for (const flags of [[], ["--no-agent-tools"]]) {
        const onboard = await f.run(["onboard", "--home", home, "--voice", "disable", ...flags]);
        expect(onboard.code, onboard.stderr).toBe(0);
        expect(
          (await f.ok(["daemon", "config", "get", "daemon.mcp.enabled", "--home", home])).value,
        ).toBe(false);
      }
    } finally {
      await f.close();
    }
  }, 60_000);
});
test("onboarding preserves native tool choice unless explicitly disabled", async () => {
  const f = await fixture();
  const home = f.homes[0]!;
  try {
    await f.configure(home, `127.0.0.1:${await port()}`);
    await f.ok(["daemon", "config", "set", "daemon.agentTools.enabled", "true", "--home", home]);
    const preserved = await f.run(["onboard", "--home", home, "--voice", "disable"]);
    expect(preserved.code, preserved.stderr).toBe(0);
    expect(
      (await f.ok(["daemon", "config", "get", "daemon.agentTools.enabled", "--home", home])).value,
    ).toBe(true);

    const disabled = await f.run([
      "onboard",
      "--home",
      home,
      "--voice",
      "disable",
      "--no-agent-tools",
    ]);
    expect(disabled.code, disabled.stderr).toBe(0);
    expect(
      (await f.ok(["daemon", "config", "get", "daemon.agentTools.enabled", "--home", home])).value,
    ).toBe(false);
  } finally {
    await f.close();
  }
}, 60_000);

test("daemon info exposes capabilities, diagnostics and local log tails", async () => {
  const f = await fixture();
  const home = f.homes[0]!;
  try {
    await f.configure(home, `127.0.0.1:${await port()}`);
    await f.ok(["daemon", "start", "--home", home, "--timeout", "30"]);
    const status = await f.ok(["daemon", "status", "--home", home, "--latency"]);
    expect(status).toMatchObject({
      connectedDaemon: "reachable",
      capabilities: expect.any(Object),
      features: { daemonDiagnostics: true },
      latencyMs: expect.any(Number),
    });
    const diagnostic = await f.ok(["daemon", "diagnostics", "--home", home]);
    expect(diagnostic.diagnostic).toEqual(expect.any(String));
    expect(diagnostic.diagnostic.length).toBeGreaterThan(0);
    const logs = await f.ok(["daemon", "logs", "--home", home, "--tail", "2"]);
    expect(logs.file).toBe(path.join(home, "daemon.log"));
    expect(logs.text.split("\n").length).toBeLessThanOrEqual(2);
    expect(await f.ok(["daemon", "logs", "--home", home, "--tail", "0"])).toMatchObject({
      text: "",
    });
    const rejected = await f.run(["daemon", "logs", "--host", "127.0.0.1:1"]);
    expect(rejected.code).not.toBe(0);
  } finally {
    await f.close();
  }
}, 60_000);

test("daemon logs follow preserves unfinished lines and follows truncation and replacement", async () => {
  const f = await fixture();
  const home = f.homes[0]!;
  await mkdir(home, { recursive: true });
  const file = path.join(home, "daemon.log");
  await writeFile(file, "abc");
  const child = spawn(process.execPath, [cli, "daemon", "logs", "--home", home, "--follow"], {
    env: f.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (data) => {
    output += data;
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const expectOutput = async (expected: string) => {
    await waitForOutput(
      child.stdout,
      () => output,
      (text) => text.length >= expected.length,
    );
    expect(output).toBe(expected);
  };
  try {
    await expectOutput("abc");
    await appendFile(file, "def\n");
    await expectOutput("abcdef\n");
    await writeFile(file, "x\n");
    await expectOutput("abcdef\nx\n");
    await writeFile(file + ".next", "replacement\n");
    await rename(file + ".next", file);
    await expectOutput("abcdef\nx\nreplacement\n");
  } finally {
    try {
      await stopLogFollower(child, closed, "SIGTERM");
    } finally {
      await f.close();
    }
  }
  expect(output).toBe("abcdef\nx\nreplacement\n");
}, 15_000);

test("daemon log follow rejects normalized structured formats before reading", async () => {
  const f = await fixture();
  try {
    for (const format of ["JSON", " YaMl "]) {
      const result = await f.run([
        "--format",
        format,
        "daemon",
        "logs",
        "--home",
        f.homes[0]!,
        "-f",
      ]);
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("INVALID_FORMAT");
    }
  } finally {
    await f.close();
  }
});

test("host discovery command entrypoints return canonical records from an isolated daemon", async () => {
  const f = await fixture();
  const home = f.homes[0]!;
  try {
    await f.configure(home, `127.0.0.1:${await port()}`);
    await f.ok(["daemon", "start", "--home", home, "--timeout", "30"]);
    const skills = await f.ok(["skills", "status", "--home", home]);
    expect(skills.available).toEqual(expect.any(Array));
    const models = await f.ok(["speech", "models", "ls", "--home", home]);
    expect(models.models).toEqual(expect.any(Array));
    const catalog = await f.ok(["plugin", "catalog", "--home", home]);
    expect(catalog.plugins).toEqual(expect.any(Array));
    const recent = await f.ok([
      "agent",
      "import",
      "--list",
      "--provider",
      "codex",
      "--cwd",
      f.root,
      "--home",
      home,
    ]);
    expect(recent.entries).toEqual(expect.any(Array));
  } finally {
    await f.close();
  }
}, 60_000);
