import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createCliClock } from "../helpers/cli-clock.ts";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRelayWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import { generateLocalPairingOffer } from "@getpaseo/server/pairing";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { WebSocket } from "ws";
import { getAvailablePort } from "../helpers/network.ts";
import { createE2ETestContext, terminateProcessTree } from "../helpers/test-daemon.ts";

const nodeMajor = Number((process.versions.node ?? "0").split(".")[0] ?? "0");
const shouldRunRelayE2e = process.env.FORCE_RELAY_E2E === "1" || nodeMajor < 25;
const wranglerCliPath = createRequire(import.meta.url).resolve("wrangler");
const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const relayDir = path.resolve(__dirname, "../../../relay");
const STARTUP_HOOK_TIMEOUT_MS = 120_000;
const SHUTDOWN_TIMEOUT_MS = 15_000;

function emitRelayLines(chunk: Buffer, prefix: "stdout" | "stderr"): void {
  const lines = chunk.toString().split("\n");
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    // eslint-disable-next-line no-console
    if (prefix === "stderr") console.error(`[relay] ${line}`);
    // eslint-disable-next-line no-console
    else console.log(`[relay] ${line}`);
  }
}

function forwardRelayStdout(data: Buffer): void {
  emitRelayLines(data, "stdout");
}

function forwardRelayStderr(data: Buffer): void {
  emitRelayLines(data, "stderr");
}

function spawnRelayDevServer(port: number): ChildProcess {
  return spawn(
    process.execPath,
    [
      wranglerCliPath,
      "dev",
      "--local",
      "--var",
      "PASEO_RELAY_UPSTREAM:",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--live-reload=false",
      "--show-interactive-dev-session=false",
      "--var",
      "PASEO_RELAY_UPSTREAM:",
    ],
    {
      cwd: relayDir,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
}

function assertRelayStillRunning(relayProcess: ChildProcess): void {
  if (relayProcess.exitCode !== null) {
    throw new Error(
      `relay process exited before startup completed (code: ${relayProcess.exitCode})`,
    );
  }
}

function tryConnect(port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.end();
      resolve();
    });
    socket.on("error", reject);
  });
}

async function waitForServer(
  port: number,
  relayProcess: ChildProcess,
  timeout = 30000,
): Promise<void> {
  await vi.waitFor(
    async () => {
      assertRelayStillRunning(relayProcess);
      await tryConnect(port);
    },
    { timeout, interval: 150 },
  );
}

async function withSlowRelay<T>(
  relayPort: number,
  run: (endpoint: string, countPendingConnections: () => number, release: () => void) => Promise<T>,
): Promise<T> {
  const clients = new Set<net.Socket>();
  let released = false;
  function forward(client: net.Socket) {
    if (client.destroyed) return;
    const relay = net.connect(relayPort, "127.0.0.1");
    relay.on("error", () => client.destroy());
    relay.on("close", () => client.destroy());
    client.on("close", () => relay.destroy());
    client.pipe(relay).pipe(client);
  }
  const proxy = net.createServer((client) => {
    clients.add(client);
    client.on("error", () => client.destroy());
    client.on("close", () => clients.delete(client));
    if (released) forward(client);
  });
  try {
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Relay proxy did not bind TCP");
    return await run(
      "127.0.0.1:" + address.port,
      () => clients.size,
      () => {
        if (released) return;
        released = true;
        for (const client of clients) forward(client);
      },
    );
  } finally {
    for (const client of clients) client.destroy();
    if (proxy.listening) {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }
}

async function probeRelayConnection(offerUrl: string): Promise<boolean> {
  const offer = parseConnectionOfferFromUrl(offerUrl);
  if (!offer) return false;
  const url = buildRelayWebSocketUrl({
    endpoint: offer.relay.endpoint,
    serverId: offer.serverId,
    role: "client",
  });
  const client = new DaemonClient({
    url,
    clientId: `relay-probe-${Date.now()}`,
    clientType: "cli",
    connectTimeoutMs: 4000,
    e2ee: { enabled: true, daemonPublicKeyB64: offer.daemonPublicKeyB64 },
    reconnect: { enabled: false },
    webSocketFactory: (target: string, opts?: { headers?: Record<string, string> }) =>
      new WebSocket(target, { headers: opts?.headers }) as unknown as ReturnType<
        NonNullable<ConstructorParameters<typeof DaemonClient>[0]["webSocketFactory"]>
      >,
  });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.close().catch(() => {});
  }
}

async function waitForDaemonRelayRegistered(offerUrl: string, timeoutMs = 30_000): Promise<void> {
  await vi.waitFor(
    async () => {
      if (!(await probeRelayConnection(offerUrl))) {
        throw new Error("Daemon has not registered with the relay");
      }
    },
    { timeout: timeoutMs, interval: 500 },
  );
}

(shouldRunRelayE2e ? describe : describe.skip)("CLI --host offer URL via relay", () => {
  let relayPort: number;
  let relayProcess: ChildProcess | null = null;
  let ctx: Awaited<ReturnType<typeof createE2ETestContext>> | null = null;
  let offerUrl: string;

  beforeAll(async () => {
    await execFileAsync(process.execPath, [wranglerCliPath, "--version"], {
      cwd: relayDir,
      timeout: 30_000,
    });
    relayPort = await getAvailablePort();
    relayProcess = spawnRelayDevServer(relayPort);
    relayProcess.stdout?.on("data", forwardRelayStdout);
    relayProcess.stderr?.on("data", forwardRelayStderr);

    try {
      await waitForServer(relayPort, relayProcess, 60_000);
    } catch (error) {
      await terminateProcessTree(relayProcess, 5_000);
      relayProcess = null;
      throw error;
    }

    const relayEndpoint = `127.0.0.1:${relayPort}`;
    ctx = await createE2ETestContext({
      timeout: 60_000,
      env: {
        PASEO_RELAY_ENABLED: "true",
        PASEO_RELAY_ENDPOINT: relayEndpoint,
        PASEO_RELAY_PUBLIC_ENDPOINT: relayEndpoint,
      },
    });

    const offer = await generateLocalPairingOffer({
      paseoHome: ctx.paseoHome,
      relayEnabled: true,
      relayEndpoint,
      relayPublicEndpoint: relayEndpoint,
      includeQr: false,
    });
    if (!offer.url) throw new Error("generateLocalPairingOffer returned no URL");
    offerUrl = offer.url;

    await waitForDaemonRelayRegistered(offerUrl, 30_000);
  }, STARTUP_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await ctx?.stop();
    } finally {
      ctx = null;
      if (relayProcess) {
        await terminateProcessTree(relayProcess, 5_000);
        relayProcess = null;
      }
    }
  }, SHUTDOWN_TIMEOUT_MS);

  it("runs `paseo --host <offer-url> ls` over the relay and matches direct ls output", async () => {
    if (!ctx) throw new Error("test context not initialized");

    const direct = await ctx.paseo(["ls", "--json"]);
    expect(direct.exitCode, `direct ls failed: ${direct.stderr}`).toBe(0);
    const directAgents = JSON.parse(direct.stdout.trim() || "[]");
    expect(Array.isArray(directAgents)).toBe(true);

    const relay = await ctx.paseo(["ls", "--json", "--host", offerUrl], {
      timeout: 30_000,
      env: { PASEO_HOST: offerUrl },
    });
    expect(relay.exitCode, `relay ls failed: ${relay.stderr}\nstdout: ${relay.stdout}`).toBe(0);
    const relayAgents = JSON.parse(relay.stdout.trim() || "[]");
    expect(Array.isArray(relayAgents)).toBe(true);
    expect(relayAgents.length).toBe(directAgents.length);
  }, 60_000);

  it("runs status and ls when the relay handshake takes longer than 15 seconds", async () => {
    const context = ctx;
    if (!context) throw new Error("test context not initialized");

    const direct = await context.paseo(["ls", "--json"]);
    expect(direct.exitCode, direct.stderr).toBe(0);
    await withSlowRelay(relayPort, async (endpoint, countPendingConnections, release) => {
      const offer = await generateLocalPairingOffer({
        paseoHome: context.paseoHome,
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relayPort}`,
        relayPublicEndpoint: endpoint,
        includeQr: false,
      });
      if (!offer.url) throw new Error("generateLocalPairingOffer returned no URL");
      const statusClock = await createCliClock(context.workDir);
      let agentsClock: Awaited<ReturnType<typeof createCliClock>> | undefined;
      try {
        agentsClock = await createCliClock(context.workDir);
        const commands = [
          context.paseo(["--host", offer.url, "daemon", "status", "--json"], {
            timeout: 35_000,
            env: statusClock.env,
          }),
          context.paseo(["--host", offer.url, "ls", "--json"], {
            timeout: 35_000,
            env: agentsClock.env,
          }),
        ] as const;
        const settledCommands = Promise.allSettled(commands);
        try {
          await expect.poll(countPendingConnections, { timeout: 10_000 }).toBe(2);
          // Both clients are trying to connect. Cross the former deadline before forwarding either handshake.
          const advances = await Promise.allSettled([
            statusClock.advance(17_000),
            agentsClock.advance(17_000),
          ]);
          for (const outcome of advances) {
            if (outcome.status === "rejected") throw outcome.reason;
          }
          release();
          const [status, agents] = await Promise.all(commands);
          expect(status.exitCode, status.stdout || status.stderr).toBe(0);
          expect(JSON.parse(status.stdout).connectedDaemon).toBe("reachable");
          expect(agents.exitCode, agents.stdout || agents.stderr).toBe(0);
          expect(JSON.parse(agents.stdout)).toEqual(JSON.parse(direct.stdout));
        } finally {
          // Late connections must also be forwarded if setup failed before both arrived.
          release();
          await settledCommands;
        }
      } finally {
        await Promise.all([statusClock.close(), agentsClock?.close()]);
      }
    });
  }, 45_000);
});
