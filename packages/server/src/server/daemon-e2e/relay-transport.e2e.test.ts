import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { hashSync } from "bcryptjs";
import { once } from "node:events";
import {
  decodeTerminalStreamFrame,
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import {
  getDaemonAuthFailureReason,
  DaemonClient as HostClient,
} from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { describe, expect, test, vi, onTestFinished } from "vitest";
import { withTimeout } from "../../utils/promise-timeout.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { WebSocket } from "ws";
import pino from "pino";
import { Writable } from "node:stream";
import net from "node:net";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";

import { generateLocalPairingOffer } from "../pairing-offer.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import {
  MockLoadTestAgentClient,
  MockLoadTestAgentSession,
} from "../agent/providers/mock-load-test-agent.js";
import { DAEMON_PASSWORD_BCRYPT_COST } from "../auth.js";
import { DaemonPasswordStore } from "../auth/daemon-password-store.js";
import { VoiceAssistantWebSocketServer, type WebSocketLike } from "../websocket-server.js";
import { Session } from "../session.js";
import { ApplicationSocketLease } from "../websocket/physical-socket.js";
import { FILE_EXPLORER_STREAM_CHUNK_BYTES } from "../file-explorer/service.js";
import {
  createClientChannel,
  openClientSecureChannel,
  type SecureChannel,
  type Transport,
} from "@getpaseo/relay/e2ee";
import {
  deriveSharedKey,
  decrypt,
  encrypt,
  exportPublicKey,
  generateKeyPair,
  importPublicKey,
} from "@getpaseo/relay";
import { buildRelayWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";
import { ConnectionOfferSchema } from "@getpaseo/protocol/connection-offer";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import { WSOutboundMessageSchema } from "@getpaseo/protocol/messages";

const nodeMajor = Number((process.versions.node ?? "0").split(".")[0] ?? "0");
const shouldRunRelayE2e = process.env.FORCE_RELAY_E2E === "1" || nodeMajor < 25;

function createCapturingLogger() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString("utf8"));
      cb();
    },
  });
  const logger = pino({ level: "debug" }, stream);
  return { logger, lines };
}

async function getPairingOfferUrl(args: {
  paseoHome: string;
  relayEnabled?: boolean;
  relayEndpoint?: string;
  relayPublicEndpoint?: string;
  relayRequireProtectedSecurity?: boolean;
  appBaseUrl?: string;
}): Promise<string> {
  const pairing = await generateLocalPairingOffer({
    paseoHome: args.paseoHome,
    relayEnabled: args.relayEnabled,
    relayEndpoint: args.relayEndpoint,
    relayPublicEndpoint: args.relayPublicEndpoint,
    relayRequireProtectedSecurity: args.relayRequireProtectedSecurity,
    appBaseUrl: args.appBaseUrl,
    includeQr: false,
  });
  if (!pairing.url) {
    throw new Error("Expected relay pairing URL to be available");
  }
  return pairing.url;
}

function decodeOfferFromFragmentUrl(url: string): {
  serverId: string;
  daemonPublicKeyB64: string;
} {
  const marker = "#offer=";
  const idx = url.indexOf(marker);
  if (idx === -1) {
    throw new Error(`missing ${marker} fragment: ${url}`);
  }
  const encoded = url.slice(idx + marker.length);
  const json = Buffer.from(encoded, "base64url").toString("utf8");
  const offer = ConnectionOfferSchema.parse(JSON.parse(json));
  return { serverId: offer.serverId, daemonPublicKeyB64: offer.daemonPublicKeyB64 };
}

/**
 * An updated relay client: the shared secure channel over a raw relay socket.
 * Resolves once the daemon answers the app hello with server_info.
 */
async function openUpdatedRelayClient(args: {
  relayPort: number;
  serverId: string;
  daemonPublicKeyB64: string;
  clientId: string;
  minimumMode?: "protected";
  password?: string;
  writeAuthority?: "owner" | "candidate";
  sessionPermissions?: DaemonPermission[];
  suppress?: (message: unknown) => boolean;
}): Promise<{
  channel: SecureChannel;
  serverInfo: { features?: Record<string, unknown> };
  messages: unknown[];
  wireOutbound: Array<{ isBinary: boolean; byteLength: number }>;
  wireInbound: Array<{ isBinary: boolean; text: string | null }>;
  retryHello: () => void;
  waitFor: (predicate: (message: unknown) => boolean) => Promise<unknown>;
  close: () => void;
  setBlackholed: (blackholed: boolean) => void;
  timing: { relayMs: number; handshakeMs: number; authenticationMs: number };
}> {
  const started = performance.now();
  const ws = new WebSocket(
    buildRelayWebSocketUrl({
      endpoint: `127.0.0.1:${args.relayPort}`,
      useTls: false,
      serverId: args.serverId,
      role: "client",
    }),
  );
  const wireOutbound: Array<{ isBinary: boolean; byteLength: number }> = [];
  const wireInbound: Array<{ isBinary: boolean; text: string | null }> = [];
  let helloText: string | undefined;
  let blackholed = false;
  const blockedOutbound: Array<string | ArrayBuffer> = [];
  const blockedInbound: Array<{ data: string | ArrayBuffer; isBinary: boolean }> = [];
  const transport: Transport = {
    send: (data) => {
      if (blackholed) {
        blockedOutbound.push(data);
        return;
      }
      if (typeof data === "string") helloText ??= data;
      wireOutbound.push({
        isBinary: typeof data !== "string",
        byteLength: typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength,
      });
      ws.send(data);
    },
    close: (code?: number, reason?: string) => ws.close(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("message", (data, isBinary) => {
    const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
    const text = isBinary ? null : buffer.toString("utf8");
    wireInbound.push({ isBinary, text });
    const frame = {
      data: text ?? buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
      isBinary,
    };
    if (blackholed) blockedInbound.push(frame);
    else transport.onmessage?.(frame);
  });
  ws.on("close", (code, reason) => transport.onclose?.(code, reason.toString()));
  ws.on("error", (error) => transport.onerror?.(error));
  await once(ws, "open");
  const opened = performance.now();

  const messages: unknown[] = [];
  const closed = Promise.withResolvers<number>();
  ws.once("close", (code) => closed.resolve(code));
  const waiters: Array<{
    predicate: (message: unknown) => boolean;
    resolve: (m: unknown) => void;
  }> = [];
  const deliver = (message: unknown) => {
    messages.push(message);
    for (const waiter of waiters.slice()) {
      if (!waiter.predicate(message)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(message);
    }
  };
  const waitFor = (predicate: (message: unknown) => boolean) =>
    withTimeout(
      Promise.race([
        new Promise<unknown>((resolve) => {
          const existing = messages.find(predicate);
          if (existing !== undefined) resolve(existing);
          else waiters.push({ predicate, resolve });
        }),
        closed.promise.then((code) => {
          throw new Error(`Relay client closed with code ${code}`);
        }),
      ]),
      20_000,
      "relay client message",
    );
  const isServerInfo = (message: unknown) => {
    const parsed = WSOutboundMessageSchema.safeParse(message);
    return (
      parsed.success &&
      parsed.data.type === "session" &&
      parsed.data.message.type === "status" &&
      parsed.data.message.payload?.status === "server_info"
    );
  };

  const channel = await openClientSecureChannel(transport, {
    daemonPublicKeyB64: args.daemonPublicKeyB64,
    ...(args.minimumMode ? { minimumMode: args.minimumMode } : {}),
    events: {
      onmessage: (data) => {
        if (typeof data !== "string") return;
        const message = JSON.parse(data);
        if (!args.suppress?.(message)) deliver(message);
      },
    },
  });
  const secured = performance.now();
  await channel.send(
    JSON.stringify({
      type: "hello",
      clientId: args.clientId,
      clientType: "cli",
      protocolVersion: 1,
      ...(args.password ? { auth: { kind: "password", password: args.password } } : {}),
      ...(args.sessionPermissions ? { sessionPermissions: args.sessionPermissions } : {}),
      ...(args.writeAuthority
        ? {
            writeAuthority: args.writeAuthority,
            capabilities: { [CLIENT_CAPS.ownedSubscriptions]: true },
          }
        : {}),
    }),
  );
  const serverInfoMessage = (await waitFor(isServerInfo)) as {
    message: { payload: { features?: Record<string, unknown> } };
  };
  return {
    channel,
    serverInfo: serverInfoMessage.message.payload,
    messages,
    wireOutbound,
    wireInbound,
    retryHello: () => {
      if (helloText === undefined) throw new Error("Missing relay handshake hello");
      transport.send(helloText);
    },
    setBlackholed: (blocked) => {
      blackholed = blocked;
      if (blocked) return;
      for (const frame of blockedOutbound.splice(0)) ws.send(frame);
      for (const frame of blockedInbound.splice(0)) transport.onmessage?.(frame);
    },
    waitFor,
    close: () => ws.close(),
    timing: {
      relayMs: opened - started,
      handshakeMs: secured - opened,
      authenticationMs: performance.now() - secured,
    },
  };
}

function relayRequestId(message: unknown): string | undefined {
  return (message as { message?: { payload?: { requestId?: string } } })?.message?.payload
    ?.requestId;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function encodeCiphertext(ciphertext: ArrayBuffer): string {
  return Buffer.from(new Uint8Array(ciphertext)).toString("base64");
}

function decodeCiphertext(text: string): ArrayBuffer {
  const buffer = Buffer.from(text, "base64");
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

// Fixed transport key for an unsupported peer public key.
const UNSUPPORTED_PEER_TRANSPORT_KEY = Uint8Array.from(
  Buffer.from("351f86faa3b988468a850122b65b0acece9c4826806aeee63de9c0da2bd7f91e", "hex"),
);

function parseEncryptedJson(sharedKey: Uint8Array, text: string): unknown {
  const plaintext = new TextDecoder().decode(decrypt(sharedKey, decodeCiphertext(text)));
  return JSON.parse(plaintext);
}

// Wrangler binds the port itself (`--port 0`) and reports it once it listens.
// Reserving a free port first and passing it in races other test files that
// bind ports between the reservation and wrangler's bind.
async function waitForRelayListening(relay: ChildProcess, timeout = 60000): Promise<number> {
  return await new Promise((resolve, reject) => {
    const output: string[] = [];
    const cleanup = () => {
      clearTimeout(timer);
      relay.stdout?.off("data", onData);
      relay.stderr?.off("data", onData);
      relay.off("exit", onExit);
    };
    const fail = (reason: string) => {
      cleanup();
      reject(new Error(`${reason}. Recent output:\n${output.slice(-20).join("")}`));
    };
    const onData = (data: Buffer) => {
      output.push(data.toString());
      const ready = /Ready on http:\/\/127\.0\.0\.1:(\d+)\r?\n/.exec(output.join(""));
      if (!ready) return;
      cleanup();
      resolve(Number(ready[1]));
    };
    const onExit = (code: number | null) => fail(`Local relay exited with code ${code}`);
    const timer = setTimeout(() => fail(`Local relay did not listen within ${timeout}ms`), timeout);
    relay.stdout?.on("data", onData);
    relay.stderr?.on("data", onData);
    relay.once("exit", onExit);
  });
}

async function waitForRelayWebSocketReady(port: number, timeout = 60000): Promise<void> {
  await vi.waitFor(
    async () => {
      const serverId = `probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      const url = buildRelayWebSocketUrl({
        endpoint: `127.0.0.1:${port}`,
        useTls: false,
        serverId,
        role: "server",
      });
      const opened = await new Promise<boolean>((resolve) => {
        let pendingResolve: ((value: boolean) => void) | null = resolve;
        const settle = (value: boolean) => {
          if (!pendingResolve) return;
          const fn = pendingResolve;
          pendingResolve = null;
          clearTimeout(timer);
          fn(value);
        };
        const ws = new WebSocket(url);
        const timer = setTimeout(() => {
          ws.terminate();
          settle(false);
        }, 5000);
        ws.once("open", () => {
          ws.close(1000, "probe");
          settle(true);
        });
        ws.once("error", () => {
          settle(false);
        });
      });
      if (!opened) throw new Error(`Relay WebSocket endpoint not ready on port ${port}`);
    },
    { timeout, interval: 250 },
  );
}

async function waitForCapturedLog(
  lines: string[],
  predicate: (line: string) => boolean,
  timeout = 1000,
): Promise<void> {
  await vi
    .waitFor(() => expect(lines.some(predicate)).toBe(true), { timeout, interval: 10 })
    .catch(() => {
      throw new Error(
        `Timed out waiting for captured log. Recent logs:\n${lines.slice(-20).join("")}`,
      );
    });
}

(shouldRunRelayE2e ? describe : describe.skip)("Relay transport (E2EE) - daemon E2E", () => {
  let relayPort: number;
  let relayProcess: ChildProcess | null = null;
  let relayStdoutLines: string[] = [];
  // PASEO_RELAY_E2E_PORT points at an already-running relay (for example the
  // Elixir relay) so the same daemon/client exchanges run against both.
  const externalRelayPort = Number(process.env.PASEO_RELAY_E2E_PORT ?? "");
  const usesExternalRelay = Number.isInteger(externalRelayPort) && externalRelayPort > 0;

  const startRelay = async (options: { port?: number } = {}) => {
    relayStdoutLines = [];
    if (usesExternalRelay) {
      relayPort = externalRelayPort;
      await waitForRelayWebSocketReady(relayPort, 60000);
      return;
    }
    const relayDir = path.resolve(process.cwd(), "../relay");
    const relayArgs = [
      "wrangler",
      "dev",
      "--local",
      "--var",
      "PASEO_RELAY_UPSTREAM:",
      "--ip",
      "127.0.0.1",
      "--port",
      String(options.port ?? 0),
      "--live-reload=false",
      "--show-interactive-dev-session=false",
    ];
    relayProcess = spawn(
      process.execPath,
      [
        "--experimental-vm-modules",
        path.resolve(relayDir, "../../node_modules/wrangler/wrangler-dist/cli.js"),
        ...relayArgs.slice(1),
      ],
      {
        cwd: relayDir,
        env: { ...process.env },
        stdio: ["ignore", "pipe", "pipe"],
        detached: false,
      },
    );

    relayProcess.stdout?.on("data", (data: Buffer) => {
      const lines = data
        .toString()
        .split("\n")
        .filter((l) => l.trim());
      for (const line of lines) {
        relayStdoutLines.push(line);
        // eslint-disable-next-line no-console
        console.log(`[relay] ${line}`);
      }
    });
    relayProcess.stderr?.on("data", (data: Buffer) => {
      const lines = data
        .toString()
        .split("\n")
        .filter((l) => l.trim());
      for (const line of lines) {
        // eslint-disable-next-line no-console
        console.error(`[relay] ${line}`);
      }
    });

    relayPort = await waitForRelayListening(relayProcess);
    await waitForRelayWebSocketReady(relayPort, 60000);
  };

  const stopRelay = async () => {
    if (!relayProcess) return;
    const process = relayProcess;
    relayProcess = null;
    if (process.exitCode !== null || process.signalCode !== null) return;
    // "close" follows the last of its output; "exit" can come first.
    const closed = once(process, "close");
    process.kill("SIGTERM");
    await withTimeout(closed, 10000, "Local relay did not stop");
  };

  // Needs to stop and restart the relay, which only the spawned wrangler relay allows.
  test.skipIf(usesExternalRelay)(
    "connected hosts route RPC and binary traffic through local E2EE relay and recover scopes",
    async () => {
      let a: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
      let b: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
      let origin: ReturnType<typeof createHostClient> | undefined;
      let api: PaseoApi | undefined;
      let remote: PaseoApi | undefined;
      let sibling: PaseoApi | undefined;
      let terminalRoute: Awaited<ReturnType<typeof openConnectedHostTerminal>> | undefined;
      let wire: Awaited<ReturnType<typeof relayWire>> | undefined;
      try {
        await startRelay();
        const port = relayPort;
        b = await createTestPaseoDaemon({
          relayEnabled: true,
          relayEndpoint: `127.0.0.1:${port}`,
          relayUseTls: false,
          relayPublicUseTls: false,
          auth: { password: hashSync("relay-password", 4) },
        });
        a = await createTestPaseoDaemon();
        origin = createHostClient(`127.0.0.1:${a.port}`, { clientId: crypto.randomUUID() });
        await origin.connect();
        api = createPaseoApi(origin);
        const offerUrl = await getPairingOfferUrl({
          paseoHome: b.paseoHome,
          relayEnabled: true,
          relayEndpoint: b.config.relayEndpoint,
        });
        const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
        wire = await relayWire(port);
        const connection = new URL(`relay://127.0.0.1:${wire.port}/${serverId}`);
        connection.searchParams.set("key", daemonPublicKeyB64);
        connection.searchParams.set("password", "wrong-password");
        const saved = await api.hosts.add({ connection: connection.toString() });
        await expect
          .poll(async () => (await api!.hosts.list()).hosts[0]?.error?.code, { timeout: 20000 })
          .toBe("authentication_failed");
        expect(JSON.stringify(await api.hosts.list())).not.toMatch(/wrong-password|relay-password/);
        connection.searchParams.set("password", "relay-password");
        await api.hosts.update(saved.registrationId, { connection: connection.toString() });
        await expect
          .poll(async () => (await api!.hosts.list()).hosts[0]?.status, { timeout: 20000 })
          .toBe("online");
        const admittedConnections = wire.connections();
        expect(wire.active()).toBe(1);
        remote = await api.hosts.client(serverId);
        sibling = await api.hosts.client(serverId);
        expect(wire.connections()).toBe(admittedConnections);
        expect(wire.active()).toBe(1);
        expect((await remote.workspaces.list()).entries).toEqual([]);
        const observed = await remote.workspaces.list({ subscribe: {} });
        let snapshots = 0;
        observed.subscription.subscribe({
          snapshot: () => {
            snapshots++;
          },
          update() {},
        });
        const workspace = await remote.workspaces.create({
          source: { kind: "directory", path: b.workDir },
          title: "Relayed workspace",
        });
        const terminal = await workspace.terminals.create({
          command: process.execPath,
          args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
        });
        terminalRoute = await openConnectedHostTerminal(origin, serverId, terminal.id);
        expect(wire.connections()).toBe(admittedConnections);
        terminalRoute.write("ENCRYPTED_BINARY_BEFORE\n");
        await expect.poll(() => terminalRoute!.output()).toContain("ENCRYPTED_BINARY_BEFORE");
        terminalRoute.close();
        terminalRoute = undefined;
        const before = snapshots;
        await stopRelay();
        await expect
          .poll(
            async () => {
              try {
                await remote!.workspaces.list();
                return "online";
              } catch (error) {
                return (error as { code: string }).code;
              }
            },
            { timeout: 15000 },
          )
          .toBe("DAEMON_CONNECTION_LOST");
        await startRelay({ port });
        await expect
          .poll(
            async () => {
              try {
                return (await remote!.workspaces.list()).entries.length;
              } catch {
                return -1;
              }
            },
            { timeout: 30000 },
          )
          .toBe(1);
        await expect.poll(() => snapshots, { timeout: 15000 }).toBeGreaterThan(before);
        expect(wire.active()).toBe(1);
        terminalRoute = await openConnectedHostTerminal(origin, serverId, terminal.id);
        terminalRoute.write("ENCRYPTED_BINARY_AFTER\n");
        await expect.poll(() => terminalRoute!.output()).toContain("ENCRYPTED_BINARY_AFTER");
        terminalRoute.close();
        terminalRoute = undefined;
        await remote.dispose();
        remote = undefined;
        expect((await sibling.workspaces.list()).entries).toHaveLength(1);
        await sibling.terminals.ref(terminal.id).kill();
        await api.dispose();
        await expect(sibling.workspaces.list()).rejects.toThrow();
        const direct = createHostClient(`127.0.0.1:${b.port}`, {
          clientId: crypto.randomUUID(),
          password: "relay-password",
          reconnect: { enabled: false },
        });
        try {
          await direct.connect();
          const directApi = createPaseoApi(direct);
          expect((await directApi.workspaces.list()).entries).toHaveLength(1);
          await directApi.dispose();
        } finally {
          await direct.close();
        }
      } finally {
        terminalRoute?.close();
        await remote?.dispose();
        await sibling?.dispose();
        await api?.dispose();
        await origin?.close();
        await a?.close();
        await b?.close();
        await wire?.close();
        await stopRelay();
      }
    },
    120000,
  );

  test("a staged protected peer takes write authority once and carries a lost Send outcome", async () => {
    await startRelay();
    const root = await mkdtemp(path.join(os.tmpdir(), "write-authority-"));
    const clients: Array<{ close: () => void | Promise<void> }> = [];
    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    try {
      const home = path.join(root, ".paseo");
      await mkdir(home);
      await writeFile(
        path.join(home, "config.json"),
        JSON.stringify({
          version: 1,
          daemon: {
            listen: "127.0.0.1:0",
            relay: {
              enabled: true,
              endpoint: `127.0.0.1:${relayPort}`,
              requireProtectedSecurity: true,
            },
          },
          features: { voiceMode: { enabled: false }, dictation: { enabled: false } },
        }),
      );
      let password = "synthetic-relay-auth";
      const push = vi.fn(async () => {});
      const startAuthorityDaemon = () =>
        createTestPaseoDaemon({
          listen: "127.0.0.1",
          paseoHomeRoot: root,
          workDir: root,
          isDev: true,
          relayEnabled: true,
          relayEndpoint: `127.0.0.1:${relayPort}`,
          relayUseTls: false,
          relayPublicUseTls: false,
          auth: { password: hashSync(password, DAEMON_PASSWORD_BCRYPT_COST) },
          agentClients: { mock: new MockLoadTestAgentClient() },
          pushNotificationSender: { send: push },
          cleanup: false,
        });
      daemon = await startAuthorityDaemon();
      const setup = new HostClient({
        url: `ws://127.0.0.1:${daemon.port}/ws`,
        password,
        clientId: "write-authority-setup",
        webSocketFactory: (url) => new WebSocket(url),
      });
      clients.push(setup);
      await setup.connect();
      const { workspace } = await setup.createWorkspace({
        source: { kind: "directory", path: root },
      });
      if (!workspace) throw new Error("Missing synthetic workspace");
      const agent = await setup.createAgent({
        provider: "mock",
        cwd: root,
        workspaceId: workspace.id,
        title: "Write authority fixture",
        model: "e2e-fast-stream",
      });
      const offer = decodeOfferFromFragmentUrl(
        await getPairingOfferUrl({
          paseoHome: daemon.paseoHome,
          relayEnabled: true,
          relayEndpoint: daemon.config.relayEndpoint,
        }),
      );
      const lostSend = Promise.withResolvers<void>();
      const lostArm = Promise.withResolvers<void>();
      let droppedArm = false;
      const providerTurns = vi.spyOn(MockLoadTestAgentSession.prototype, "startTurn");
      onTestFinished(() => providerTurns.mockRestore());
      const lostCommit = Promise.withResolvers<{
        peer: Awaited<ReturnType<typeof openUpdatedRelayClient>>;
        frame: unknown;
      }>();
      const connect = async (
        writeAuthority?: "owner" | "candidate",
        permissions?: DaemonPermission[],
      ) => {
        let droppedCommit = false;
        const peer = await openUpdatedRelayClient({
          ...offer,
          relayPort,
          password,
          minimumMode: "protected",
          clientId: "same-window-id",
          writeAuthority,
          ...(permissions ? { sessionPermissions: permissions } : {}),
          suppress: (message) => {
            if (writeAuthority === "owner" && relayRequestId(message) === "prior" && !droppedArm) {
              droppedArm = true;
              lostArm.resolve();
              return true;
            }
            if (
              writeAuthority === "candidate" &&
              relayRequestId(message) === "commit" &&
              !droppedCommit
            ) {
              const frame = WSOutboundMessageSchema.parse(message);
              if (
                frame.type === "session" &&
                frame.message.type === "session.write_authority.takeover.response" &&
                frame.message.payload.result.kind === "transferred"
              ) {
                droppedCommit = true;
                lostCommit.resolve({ peer, frame });
                return true;
              }
            }
            if (writeAuthority !== "owner" || relayRequestId(message) !== "old-accepted")
              return false;
            expect(message).toMatchObject({
              message: { type: "send_agent_message_response", payload: { accepted: true } },
            });
            lostSend.resolve();
            return true;
          },
        });
        clients.push(peer);
        expect(peer.channel.securityMode()).toBe("protected");
        return peer;
      };
      const owner = await connect("owner");
      const candidate = await connect("candidate");
      const ordinary = await connect();
      expect(candidate.serverInfo).toHaveProperty("writeAuthority", "candidate");
      expect(ordinary.serverInfo).not.toHaveProperty("writeAuthority");
      await expect(connect("candidate", ["daemon.read", "workspace.read"])).rejects.toThrow(
        "Relay client closed with code 1012",
      );
      const direct = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
      const directClosed = once(direct, "close");
      await once(direct, "open");
      try {
        direct.send(
          JSON.stringify({
            type: "hello",
            clientId: "ineligible-direct",
            clientType: "cli",
            protocolVersion: 1,
            auth: { kind: "password", password },
            capabilities: { [CLIENT_CAPS.ownedSubscriptions]: true },
            writeAuthority: "candidate",
          }),
        );
        expect(
          await withTimeout(directClosed, 5_000, "protected-only takeover hello"),
        ).toMatchObject([1008, Buffer.from("Write takeover is unavailable")]);
      } finally {
        direct.close();
      }
      await owner.channel.send(JSON.stringify({ type: "ping" }));
      await owner.waitFor((message) => (message as { type?: string }).type === "pong");
      const prematureRequestId = "premature-send";
      await candidate.channel.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "send_agent_message_request",
            agentId: agent.id,
            requestId: prematureRequestId,
            messageId: "premature-message",
            text: "Premature synthetic send",
          },
        }),
      );
      const prematureReply = await candidate.waitFor((message) => {
        const wire = message as { message?: { payload?: { requestId?: string } } };
        return wire.message?.payload?.requestId === prematureRequestId;
      });
      expect(prematureReply).toMatchObject({
        message: {
          type: "rpc_error",
          payload: { requestId: prematureRequestId, code: "access_denied" },
        },
      });
      const page = await setup.fetchAgentTimeline(agent.id, { direction: "tail" });
      expect(page.entries).toEqual([]);

      const send = (peer: typeof owner, message: object) =>
        peer.channel.send(JSON.stringify({ type: "session", message }));
      const rpc = async (
        peer: typeof owner,
        message: { requestId: string } & Record<string, unknown>,
      ) => {
        const previous = new Set(peer.messages);
        await send(peer, message);
        return peer.waitFor(
          (value) => !previous.has(value) && relayRequestId(value) === message.requestId,
        );
      };
      const stagedSnapshot = await rpc(candidate, {
        type: "get_providers_snapshot_request",
        requestId: "staged-snapshot",
        cwd: root,
      });
      expect(stagedSnapshot).toMatchObject({
        message: { type: "rpc_error", payload: { code: "access_denied" } },
      });
      const stagedNotifications = await rpc(candidate, {
        type: "session.events.set_subscription.request",
        requestId: "staged-notifications",
        events: ["agent_attention_required"],
        notifications: true,
      });
      expect(stagedNotifications).toMatchObject({
        message: { type: "rpc_error", payload: { code: "access_denied" } },
      });
      const arm = async (requestId: string, previousGrant?: string, peer = owner) => {
        const armReply = await rpc(peer, {
          type: "session.write_authority.arm.request",
          requestId,
          previousGrant,
        });
        const wire = WSOutboundMessageSchema.parse(armReply);
        if (
          wire.type !== "session" ||
          wire.message.type !== "session.write_authority.arm.response" ||
          wire.message.payload.result.kind !== "armed"
        ) {
          throw new Error("Expected a healthy predecessor grant");
        }
        return wire.message.payload.result.grant;
      };
      for (const appVisible of [true, false, true]) {
        await send(owner, {
          type: "client_heartbeat",
          deviceType: "web",
          focusedAgentId: agent.id,
          appVisible,
          lastActivityAt: new Date().toISOString(),
        });
        const normalRequests = [
          { type: "fetch_agents_request", subscribe: {} },
          { type: "fetch_workspaces_request", subscribe: {} },
          { type: "get_daemon_config_request" },
          { type: "hosts.list.request" },
          { type: "usage.list_reports.request", agentId: agent.id },
          { type: "agent.timeline.list_prompts.request", agentId: agent.id },
          { type: "workspace.archive.sync.request", args: {}, subscribe: {} },
          {
            type: "agent.archive.sync.request",
            args: { workspaceId: workspace.id },
            subscribe: {},
          },
          { type: "agent.timeline.set_subscription.request", agentIds: [agent.id] },
          { type: "session.events.set_subscription.request", events: ["status.server_info"] },
        ];
        for (const [index, request] of normalRequests.entries()) {
          const response = await rpc(owner, { ...request, requestId: crypto.randomUUID() });
          const parsed = WSOutboundMessageSchema.parse(response);
          if (parsed.type !== "session" || parsed.message.type === "rpc_error")
            throw new Error(`Normal app request ${index} did not complete`);
        }
      }
      await send(owner, { type: "session.write_authority.arm.request", requestId: "prior" });
      await withTimeout(lostArm.promise, 5_000, "dropped arm reply");
      expect(owner.messages.some((value) => relayRequestId(value) === "prior")).toBe(false);
      const prior = await arm("prior");
      expect((await arm("prior")) === prior).toBe(true);
      expect(
        await rpc(owner, {
          type: "session.write_authority.arm.request",
          requestId: "prior",
          confirmedRequestIds: ["changed-intent"],
        }),
      ).toMatchObject({ message: { payload: { result: { kind: "declined", reason: "stale" } } } });
      const now = performance.now.bind(performance);
      const expiredClock = vi.spyOn(performance, "now").mockImplementation(() => now() + 121_000);
      let rearmed: string;
      try {
        expect(
          await rpc(candidate, {
            type: "session.write_authority.takeover.request",
            requestId: "expired",
            grant: prior,
          }),
        ).toMatchObject({
          message: { payload: { result: { kind: "declined", reason: "stale" } } },
        });
        rearmed = await arm("after-expiry");
      } finally {
        expiredClock.mockRestore();
      }
      const grant = await arm("arm", rearmed);
      const closingCandidate = await connect("candidate");
      const closedBeforeCommit = Promise.withResolvers<SessionOutboundMessage>();
      const authorityServer = VoiceAssistantWebSocketServer.prototype as unknown as {
        writeAuthorityReply: (
          socket: WebSocketLike,
          connection: object,
          request: { requestId: string },
        ) => SessionOutboundMessage;
      };
      const reply = authorityServer.writeAuthorityReply;
      const closeAtCommit = vi
        .spyOn(authorityServer, "writeAuthorityReply")
        .mockImplementation(function (this: typeof authorityServer, socket, connection, request) {
          if (request.requestId !== "closed-before-commit") {
            return reply.call(this, socket, connection, request);
          }
          socket.close(1000, "Synthetic candidate close before commit");
          const result = reply.call(this, socket, connection, request);
          closedBeforeCommit.resolve(result);
          return result;
        });
      try {
        await send(closingCandidate, {
          type: "session.write_authority.takeover.request",
          requestId: "closed-before-commit",
          grant,
        });
        expect(
          await withTimeout(closedBeforeCommit.promise, 5_000, "closed candidate commit"),
        ).toMatchObject({ payload: { result: { kind: "declined", reason: "ineligible" } } });
      } finally {
        closeAtCommit.mockRestore();
      }
      expect(
        await rpc(candidate, {
          type: "session.write_authority.takeover.request",
          requestId: "rotated",
          grant: prior,
        }),
      ).toMatchObject({ message: { payload: { result: { kind: "declined", reason: "stale" } } } });
      const narrowed = await connect("candidate", [
        "daemon.read",
        "workspace.read",
        "workspace.write",
      ]);
      expect(
        await rpc(narrowed, {
          type: "session.write_authority.takeover.request",
          requestId: "narrowed",
          grant,
        }),
      ).toMatchObject({ message: { payload: { result: { kind: "declined", reason: "stale" } } } });
      const oldSend = {
        type: "send_agent_message_request",
        agentId: agent.id,
        expectedWorkspaceId: workspace.id,
        messageId: "old-message",
        requestId: "old-accepted",
        text: "Accepted before takeover",
      };
      // Hold pre-admission work at the scoped workspace lookup, then let it run to
      // an authoritative receipt while the old caller's application receipt is dropped.
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const manager = daemon.daemon.agentManager;
      const original = manager.withMessageWorkspace.bind(manager);
      const hold = vi
        .spyOn(manager, "withMessageWorkspace")
        .mockImplementationOnce(async (...args) => {
          entered.resolve();
          await release.promise;
          return original(...args);
        });
      try {
        await send(owner, oldSend);
        await withTimeout(entered.promise, 5_000, "held Send");
        const blocked = await rpc(candidate, {
          type: "session.write_authority.takeover.request",
          requestId: "busy",
          grant,
        });
        expect(blocked).toMatchObject({
          message: { payload: { result: { kind: "declined", reason: "busy" } } },
        });
      } finally {
        release.resolve();
        hold.mockRestore();
      }
      await withTimeout(lostSend.promise, 10_000, "dropped caller receipt");
      expect(owner.messages.some((value) => relayRequestId(value) === "old-accepted")).toBe(false);
      const competitor = await connect("candidate");
      const [stoppable, approvable] = await Promise.all(
        ["ten-second-stream", "e2e-fast-stream"].map((model) =>
          setup.createAgent({ provider: "mock", cwd: root, workspaceId: workspace.id, model }),
        ),
      );
      await setup.sendAgentMessage(stoppable.id, "Hold the synthetic turn");
      await setup.sendAgentMessage(approvable.id, "Emit synthetic plan approval.");
      const status = async (id: string) =>
        (await setup.fetchAgentTimeline(id, { direction: "tail" })).agent;
      const turnId = (await status(stoppable.id))?.activeTurn?.turnId;
      const permission = (await setup.waitForFinish(approvable.id, 5_000)).final
        ?.pendingPermissions?.[0];
      if (!turnId || !permission) throw new Error("Missing Stop or approval witness");
      const late = {
        ...oldSend,
        requestId: "old-delayed",
        messageId: "old-delayed",
        text: "Delayed stale send",
      };
      const stop = {
        type: "cancel_agent_request",
        requestId: "late-stop",
        agentId: stoppable.id,
        expectedTurnId: turnId,
      };
      const approve = {
        type: "agent.permission.respond.request",
        requestId: "late-approval",
        agentId: approvable.id,
        permissionId: permission.id,
        response: { behavior: "deny" },
      };
      const clear = {
        type: "clear_agent_attention",
        requestId: "late-clear",
        agentId: stoppable.id,
      };
      const oldSocket = Promise.withResolvers<{
        socket: WebSocketLike;
        server: VoiceAssistantWebSocketServer;
      }>();
      const prototype = VoiceAssistantWebSocketServer.prototype as unknown as {
        handleRawMessage: (socket: WebSocketLike, data: string | Buffer) => void;
      };
      const receive = prototype.handleRawMessage;
      const inspect = vi.spyOn(prototype, "handleRawMessage").mockImplementation(function (
        this: typeof prototype,
        socket,
        data,
      ) {
        if (String(data).includes('"requestId":"identify-old-socket"')) {
          oldSocket.resolve({ socket, server: this as unknown as VoiceAssistantWebSocketServer });
        }
        receive.call(this, socket, data);
      });
      let predecessor: Awaited<typeof oldSocket.promise>;
      try {
        await rpc(owner, { type: "ping", requestId: "identify-old-socket" });
        predecessor = await withTimeout(oldSocket.promise, 5_000, "old daemon socket");
      } finally {
        inspect.mockRestore();
      }
      const expectedIngress = new Set([
        late.requestId,
        stop.requestId,
        approve.requestId,
        clear.requestId,
        "binary",
      ]);
      const ingress = Promise.withResolvers<void>();
      predecessor.socket.on("message", (data) => {
        const bytes = Buffer.from(data as Uint8Array);
        const binary = decodeTerminalStreamFrame(bytes);
        const key =
          binary?.opcode === TerminalStreamOpcode.Input
            ? "binary"
            : JSON.parse(String(data))?.message?.requestId;
        if (expectedIngress.delete(key) && expectedIngress.size === 0) ingress.resolve();
      });
      await rpc(owner, {
        type: "session.events.set_subscription.request",
        requestId: "owner-notifications",
        events: ["plugin.notification"],
        notifications: true,
      });
      const pluginNotification = {
        pluginId: "synthetic-local-plugin",
        title: "Fixture",
        body: "Fixture",
        open: { type: "agent" as const, agentId: agent.id },
      };
      expect(
        predecessor.server.sendPluginNotification({
          ...pluginNotification,
          notificationId: "owner-focused",
        }),
      ).toEqual({ status: "suppressed", reason: "focused" });
      expect(push).not.toHaveBeenCalled();
      owner.setBlackholed(true);
      for (const action of [late, stop, approve, clear]) await send(owner, action);
      const terminalInput = encodeTerminalStreamFrame({
        opcode: TerminalStreamOpcode.Input,
        slot: 0,
        payload: "x",
      });
      await owner.channel.send(Uint8Array.from(terminalInput).buffer);
      const commitStart = performance.now();
      const attempt = {
        type: "session.write_authority.takeover.request",
        requestId: "commit",
        grant,
      };
      const lease = vi.spyOn(ApplicationSocketLease.prototype, "claim");
      let winner: Awaited<typeof lostCommit.promise>;
      try {
        await Promise.all([send(candidate, attempt), send(competitor, attempt)]);
        winner = await withTimeout(lostCommit.promise, 10_000, "dropped takeover receipt");
        expect(lease).toHaveBeenCalledWith(predecessor.socket);
      } finally {
        lease.mockRestore();
      }
      const commitMs = performance.now() - commitStart;
      const loser = winner.peer === candidate ? competitor : candidate;
      expect(await loser.waitFor((value) => relayRequestId(value) === "commit")).toMatchObject({
        message: { payload: { result: { kind: "declined", reason: "stale" } } },
      });
      expect(winner.peer.messages.some((value) => relayRequestId(value) === "commit")).toBe(false);
      expect(winner.frame).toMatchObject({
        message: {
          payload: {
            result: {
              kind: "transferred",
              outcomes: [{ requestId: "old-accepted", kind: "send_accepted" }],
            },
          },
        },
      });
      expect(await rpc(winner.peer, attempt)).toEqual(winner.frame);
      expect(
        await rpc(ordinary, { type: "ping", requestId: "ordinary-still-online" }),
      ).toMatchObject({ message: { type: "pong" } });
      expect(expectedIngress.size).toBe(5);
      expect(
        predecessor.server.sendPluginNotification({
          ...pluginNotification,
          notificationId: "retired-focus",
        }),
      ).toEqual({ status: "delivered" });
      expect(push).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ notificationId: "retired-focus" }),
        }),
        undefined,
        expect.anything(),
      );
      const binaryInput = vi.spyOn(Session.prototype, "handleBinaryFrame");
      const clearAttention = vi.spyOn(manager, "clearAgentAttention");
      try {
        owner.setBlackholed(false);
        await withTimeout(ingress.promise, 5_000, "all delayed old frames reached daemon ingress");
        expect(binaryInput).not.toHaveBeenCalled();
        expect(clearAttention).not.toHaveBeenCalled();
      } finally {
        binaryInput.mockRestore();
        clearAttention.mockRestore();
      }
      expect((await status(stoppable.id))?.activeTurn?.turnId).toBe(turnId);
      expect((await status(approvable.id))?.pendingPermissions.map(({ id }) => id)).toContain(
        permission.id,
      );
      owner.close();
      expect(await rpc(winner.peer, { ...stop, requestId: "winner-stop" })).toMatchObject({
        message: { type: "cancel_agent_response", payload: { cancelled: true } },
      });
      expect(await rpc(winner.peer, { ...approve, requestId: "winner-approval" })).toMatchObject({
        message: {
          type: "agent.permission.respond.response",
          payload: { permissionId: permission.id },
        },
      });
      expect(
        (await setup.waitForFinish(agent.id, 5_000, { messageId: oldSend.messageId })).status,
      ).toBe("idle");
      const next = {
        ...oldSend,
        requestId: "winner-send",
        messageId: "winner-message",
        text: "Successor send",
      };
      expect(await rpc(winner.peer, next)).toMatchObject({
        message: { type: "send_agent_message_response", payload: { accepted: true } },
      });
      expect(await rpc(winner.peer, { ...next, requestId: "winner-send-replayed" })).toMatchObject({
        message: {
          type: "send_agent_message_response",
          payload: { accepted: true, replayed: true },
        },
      });
      expect(
        (await setup.waitForFinish(agent.id, 5_000, { messageId: next.messageId })).status,
      ).toBe("idle");
      const history = await setup.fetchAgentTimeline(agent.id, { direction: "tail" });
      expect(
        history.entries.flatMap(({ item }) => (item.type === "user_message" ? [item.text] : [])),
      ).toEqual([oldSend.text, next.text]);
      const prompts = providerTurns.mock.calls.map(([prompt]) => JSON.stringify(prompt));
      expect(prompts.filter((prompt) => prompt.includes(oldSend.text))).toHaveLength(1);
      expect(prompts.filter((prompt) => prompt.includes(next.text))).toHaveLength(1);
      expect(prompts.filter((prompt) => prompt.includes(late.text))).toHaveLength(0);
      const clearOwner = await connect("owner");
      const clearCandidate = await connect("candidate");
      const clearGrant = await arm("before-clear", undefined, clearOwner);
      const clearEntered = Promise.withResolvers<void>();
      const releaseClear = Promise.withResolvers<void>();
      const clearOriginal = manager.clearAgentAttention.bind(manager);
      const holdClear = vi
        .spyOn(manager, "clearAgentAttention")
        .mockImplementationOnce(async (...args) => {
          clearEntered.resolve();
          await releaseClear.promise;
          return clearOriginal(...args);
        });
      const clearReply = rpc(clearOwner, { ...clear, requestId: "admitted-clear" });
      try {
        await withTimeout(clearEntered.promise, 5_000, "pending clear");
        expect(
          await rpc(clearCandidate, { ...attempt, requestId: "pending-clear", grant: clearGrant }),
        ).toMatchObject({ message: { payload: { result: { kind: "declined", reason: "busy" } } } });
      } finally {
        releaseClear.resolve();
        holdClear.mockRestore();
      }
      expect(await clearReply).toMatchObject({
        message: { type: "clear_agent_attention_response" },
      });
      expect(
        await rpc(clearCandidate, { ...attempt, requestId: "finished-clear", grant: clearGrant }),
      ).toMatchObject({
        message: { payload: { result: { kind: "declined", reason: "unresolved" } } },
      });
      const revokedGrant = await arm("before-password-revocation", undefined, winner.peer);
      const nextPassword = "synthetic-rotated-relay-auth";
      expect(
        await setup.setDaemonPassword({ password: nextPassword, currentPassword: password }),
      ).toMatchObject({ passwordConfigured: true });
      password = nextPassword;
      const newCandidate = await connect("candidate");
      expect(
        await rpc(newCandidate, { ...attempt, requestId: "after-revocation", grant: revokedGrant }),
      ).toMatchObject({ message: { payload: { result: { kind: "declined", reason: "stale" } } } });
      const newOwner = await connect("owner");
      const beforeRestart = await arm("before-restart", undefined, newOwner);
      await daemon.close();
      daemon = await startAuthorityDaemon();
      const afterRestart = await connect("candidate");
      expect(
        await rpc(afterRestart, { ...attempt, requestId: "after-restart", grant: beforeRestart }),
      ).toMatchObject({ message: { payload: { result: { kind: "declined", reason: "stale" } } } });
      const passwordAdmin = new HostClient({
        url: `ws://127.0.0.1:${daemon.port}/ws`,
        password,
        clientId: "password-rotation-control",
        webSocketFactory: (url) => new WebSocket(url),
      });
      clients.push(passwordAdmin);
      await passwordAdmin.connect();
      const verified = Promise.withResolvers<void>();
      const releaseAdmission = Promise.withResolvers<void>();
      const verifyPassword = DaemonPasswordStore.prototype.verify;
      let verifications = 0;
      async function holdVerification(this: DaemonPasswordStore, value: string) {
        const result = await verifyPassword.call(this, value);
        if (!result.ok) throw new Error("Synthetic credential did not verify");
        if (++verifications === 2) verified.resolve();
        await releaseAdmission.promise;
        return result;
      }
      const verification = vi
        .spyOn(DaemonPasswordStore.prototype, "verify")
        .mockImplementationOnce(holdVerification)
        .mockImplementationOnce(holdVerification);
      const racedHellos = Promise.allSettled([connect("owner"), connect("candidate")]);
      try {
        await withTimeout(verified.promise, 5_000, "old password verified for both staged hellos");
        expect(
          await passwordAdmin.setDaemonPassword({ password: null, currentPassword: password }),
        ).toMatchObject({ passwordConfigured: false });
      } finally {
        releaseAdmission.resolve();
        verification.mockRestore();
      }
      for (const result of await racedHellos) {
        // The daemon rejects the protected data socket. The relay translates this
        // into a server-disconnected close on the corresponding client socket.
        expect(result).toMatchObject({
          status: "rejected",
          reason: expect.objectContaining({ message: "Relay client closed with code 1012" }),
        });
      }
      const passwordless = await openUpdatedRelayClient({
        ...offer,
        relayPort,
        clientId: "ordinary-after-removal",
        minimumMode: "protected",
      });
      clients.push(passwordless);
      expect(passwordless.serverInfo.features).not.toHaveProperty("writeAuthority");
      if (process.env.PASEO_WRITE_AUTHORITY_TIMING === "1") {
        // Only timings, never auth or grant data.
        console.log(
          JSON.stringify({
            bcryptCost: DAEMON_PASSWORD_BCRYPT_COST,
            owner: owner.timing,
            candidate: candidate.timing,
            competitor: competitor.timing,
            commitMs,
          }),
        );
      }
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()));
      await daemon?.close();
      await stopRelay();
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);

  test("password-protected daemon refuses a relay client without the password", async () => {
    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    const clients: HostClient[] = [];
    try {
      await startRelay();
      daemon = await createTestPaseoDaemon({
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relayPort}`,
        relayUseTls: false,
        relayPublicUseTls: false,
        auth: { password: hashSync("relay-password", 4) },
      });
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: true,
        relayEndpoint: daemon.config.relayEndpoint,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
      const connectOverRelay = (password?: string): Promise<void> => {
        const connection = new URL(`relay://127.0.0.1:${relayPort}/${serverId}`);
        connection.searchParams.set("key", daemonPublicKeyB64);
        if (password) connection.searchParams.set("password", password);
        const client = createHostClient(connection.toString(), {
          clientId: crypto.randomUUID(),
          reconnect: { enabled: false },
        });
        clients.push(client);
        return client.connect();
      };

      // The pairing offer alone must not grant access to a password-protected daemon.
      const rejection = await connectOverRelay().then(
        () => null,
        (error: unknown) => error,
      );
      expect(getDaemonAuthFailureReason(rejection)).toBe("password_required");
      await expect(connectOverRelay("wrong-password")).rejects.toThrow("Incorrect password");

      await connectOverRelay("relay-password");
      expect((await createPaseoApi(clients.at(-1)!).workspaces.list()).entries).toEqual([]);
    } finally {
      try {
        await Promise.all(clients.map((client) => client.close()));
        await daemon?.close();
      } finally {
        await stopRelay();
      }
    }
  }, 90000);

  test.each([true, false])(
    "large messages cross the relay with unpaced upload admission preserved (supportsDrain=%s)",
    async (supportsDrain) => {
      await startRelay();
      const daemon = await createTestPaseoDaemon({
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relayPort}`,
        relayUseTls: false,
        relayPublicUseTls: false,
      });
      let client: HostClient | null = null;
      try {
        const offerUrl = await getPairingOfferUrl({
          paseoHome: daemon.paseoHome,
          relayEnabled: true,
          relayEndpoint: daemon.config.relayEndpoint,
        });
        const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
        client = new HostClient({
          clientId: "paced-relay-regression",
          webSocketFactory: Object.assign((url: string) => new WebSocket(url), { supportsDrain }),
          url: buildRelayWebSocketUrl({
            endpoint: `127.0.0.1:${relayPort}`,
            useTls: false,
            serverId,
            role: "client",
          }),
          e2ee: { enabled: true, daemonPublicKeyB64 },
          reconnect: { baseDelayMs: 100, maxDelayMs: 100 },
        });
        await client.connect();
        const statuses: string[] = [];
        client.subscribeConnectionStatus((state) => statuses.push(state.status));
        for (const imageMiB of [30, 61]) {
          const images = [
            {
              data: "A".repeat(4 * Math.ceil((imageMiB * 1024 * 1024) / 3)),
              mimeType: "image/png",
            },
          ];
          const creation = client.createWorkspace({
            source: { kind: "directory", path: daemon.workDir },
            agent: {
              provider: "claude",
              cwd: daemon.workDir,
              initialPrompt: "Describe these screens.",
              images,
            },
          });
          if (supportsDrain)
            await withTimeout(creation, 30000, "Chunked workspace creation did not settle");
          else await expect(creation).rejects.toThrow(/too large.*32\.0 MiB/);
        }
        expect((await client.fetchAgents()).entries).toHaveLength(supportsDrain ? 2 : 0);
        await expect(
          client.createWorkspace({
            source: { kind: "directory", path: daemon.workDir },
            agent: {
              provider: "claude",
              cwd: daemon.workDir,
              initialPrompt: "Describe these screens.",
              images: [{ data: "A".repeat(101 * 1024 * 1024), mimeType: "image/png" }],
            },
          }),
        ).rejects.toThrow(/too large.*100\.0 MiB/);
        expect((await client.fetchAgents()).entries).toHaveLength(supportsDrain ? 2 : 0);
        const agent = await client.createAgent({ provider: "claude", cwd: daemon.workDir });
        const attachment = client.sendMessage(agent.id, "Describe these screens.", {
          images: [{ data: "A".repeat(40 * 1024 * 1024), mimeType: "image/png" }],
        });
        if (supportsDrain) await attachment;
        else await expect(attachment).rejects.toThrow(/too large.*32\.0 MiB/);
        await expect(
          client.sendMessage(agent.id, "Describe these screens.", {
            images: [{ data: "A".repeat(101 * 1024 * 1024), mimeType: "image/png" }],
          }),
        ).rejects.toThrow(/too large.*100\.0 MiB/);
        await client.sendMessage(agent.id, "A small follow-up still works.");
        expect((await client.fetchAgents()).entries).toHaveLength(supportsDrain ? 3 : 1);
        // Respect the per-item content budget while exceeding the relay frame limit.
        const text = "x".repeat(240 * 1024);
        for (let row = 0; row < 220; row++)
          await daemon.daemon.agentManager.appendTimelineItem(agent.id, {
            type: "user_message",
            text,
          });
        const timeline = await client.fetchAgentTimeline(agent.id, {
          projection: "canonical",
          limit: 0,
          timeout: 30000,
        });
        const delivered = timeline.entries.filter(
          (row) => row.item.type === "user_message" && row.item.text === text,
        );
        expect(delivered).toHaveLength(220);
        expect(delivered.length * Buffer.byteLength(text)).toBeGreaterThan(50 * 1024 * 1024);
        await client.ping();
        expect(statuses).toEqual(["connected"]);
      } finally {
        await client?.close();
        await daemon.close();
        await stopRelay();
      }
    },
    120000,
  );

  test("multi-photo >24 MiB batch crosses encrypted relay via file.upload.request with supportsDrain=false", async () => {
    await startRelay();
    const daemon = await createTestPaseoDaemon({
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
      relayUseTls: false,
      relayPublicUseTls: false,
    });
    let client: HostClient | null = null;
    let maxOutboundFrameBytes = 0;
    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: true,
        relayEndpoint: daemon.config.relayEndpoint,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
      client = new HostClient({
        clientId: "uploaded-images-relay-mobile",
        webSocketFactory: Object.assign(
          (url: string) => {
            const ws = new WebSocket(url);
            const origSend = ws.send.bind(ws);
            ws.send = ((data: Parameters<WebSocket["send"]>[0], ...rest: unknown[]) => {
              let byteLength = 0;
              if (typeof data === "string") {
                byteLength = Buffer.byteLength(data, "utf8");
              } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
                byteLength = data.byteLength;
              }
              if (byteLength > maxOutboundFrameBytes) {
                maxOutboundFrameBytes = byteLength;
              }
              return (origSend as (...args: unknown[]) => unknown)(data, ...rest);
            }) as WebSocket["send"];
            return ws;
          },
          { supportsDrain: false },
        ),
        url: buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
        e2ee: { enabled: true, daemonPublicKeyB64 },
        reconnect: { baseDelayMs: 100, maxDelayMs: 100 },
      });
      await client.connect();
      const statuses: string[] = [];
      client.subscribeConnectionStatus((state) => statuses.push(state.status));

      const agent = await client.createAgent({ provider: "claude", cwd: daemon.workDir });

      // 13 photos × 2 MiB = 26 MiB (> 24 MiB) uploaded sequentially over encrypted relay
      const photoCount = 13;
      const photoSize = 2 * 1024 * 1024;
      const uploadedImageAttachments = [];
      for (let index = 0; index < photoCount; index += 1) {
        const bytes = new Uint8Array(photoSize);
        bytes.fill((index + 17) & 0xff);
        bytes[0] = 0xff;
        bytes[1] = 0xd8;
        bytes[photoSize - 1] = index;

        const upload = await client.uploadFile({
          fileName: `relay-photo-${index + 1}.jpg`,
          mimeType: "image/jpeg",
          bytes,
        });
        expect(upload.error).toBeNull();
        expect(upload.file).not.toBeNull();
        uploadedImageAttachments.push({
          ...upload.file!,
          role: "image" as const,
        });
      }

      await client.sendMessage(agent.id, "Check all 13 relay photos", {
        messageId: "relay-batch-13",
        attachments: uploadedImageAttachments,
      });

      // Every frame stayed tiny (well under 16 MiB OkHttp and 32 MiB relay caps).
      expect(maxOutboundFrameBytes).toBeLessThan(256 * 1024);

      // Connection never dropped or reconnected.
      await client.ping();
      expect(statuses).toEqual(["connected"]);

      const timeline = await client.fetchAgentTimeline(agent.id, { projection: "canonical" });
      const userRow = timeline.entries.find(
        (entry) =>
          entry.item.type === "user_message" && entry.item.clientMessageId === "relay-batch-13",
      );
      expect(userRow?.item.type).toBe("user_message");
      if (userRow?.item.type === "user_message") {
        expect(userRow.item.images).toHaveLength(photoCount);
      }
    } finally {
      await client?.close();
      await daemon.close();
      await stopRelay();
    }
  }, 120000);

  test("daemon connects to relay and client ping/pong works through relay when protected security is opted out", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    await startRelay();

    const daemon = await createTestPaseoDaemon({
      listen: "127.0.0.1",
      logger,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
      relayRequireProtectedSecurity: false,
    });

    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        relayRequireProtectedSecurity: daemon.config.relayRequireProtectedSecurity,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const offer = ConnectionOfferSchema.parse(
        JSON.parse(
          Buffer.from(
            offerUrl.slice(offerUrl.indexOf("#offer=") + "#offer=".length),
            "base64url",
          ).toString("utf8"),
        ),
      );
      expect(offer.minimumSecurityMode).toBeUndefined();
      const { serverId, daemonPublicKeyB64 } = offer;

      const stableClientId = `cid_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
      const ws = new WebSocket(
        buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
      );

      const received = await new Promise<unknown>((resolve, reject) => {
        let pendingResolve: ((value: unknown) => void) | null = resolve;
        let pendingReject: ((reason: unknown) => void) | null = reject;
        const settleResolve = (value: unknown) => {
          if (!pendingResolve) return;
          const fn = pendingResolve;
          pendingResolve = null;
          pendingReject = null;
          clearTimeout(timeout);
          fn(value);
        };
        const settleReject = (reason: unknown) => {
          if (!pendingReject) return;
          const fn = pendingReject;
          pendingResolve = null;
          pendingReject = null;
          clearTimeout(timeout);
          fn(reason);
        };
        const timeout = setTimeout(() => {
          ws.close();
          settleReject(new Error("timed out waiting for pong"));
        }, 20000);

        const transport: Transport = {
          send: (data) => ws.send(data),
          close: (code?: number, reason?: string) => ws.close(code, reason),
          onmessage: null,
          onclose: null,
          onerror: null,
        };

        ws.on("message", (data, isBinary) => {
          transport.onmessage?.({
            data: isBinary
              ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
              : data.toString(),
            isBinary,
          });
        });
        ws.on("close", (code, reason) => {
          transport.onclose?.(code, reason.toString());
        });
        ws.on("error", (err) => {
          transport.onerror?.(err);
        });

        ws.on("open", async () => {
          try {
            let pingSent = false;
            let channelRef: Awaited<ReturnType<typeof createClientChannel>> | null = null;
            const channel = await createClientChannel(transport, daemonPublicKeyB64, {
              onmessage: (data) => {
                try {
                  const payload = typeof data === "string" ? JSON.parse(data) : data;
                  const wsMsg = WSOutboundMessageSchema.safeParse(payload);
                  if (
                    wsMsg.success &&
                    wsMsg.data.type === "session" &&
                    wsMsg.data.message.type === "status" &&
                    wsMsg.data.message.payload?.status === "server_info"
                  ) {
                    if (!pingSent && channelRef) {
                      pingSent = true;
                      void channelRef.send(JSON.stringify({ type: "ping" }));
                    }
                    return;
                  }
                  if (wsMsg.success && wsMsg.data.type === "pong") {
                    settleResolve(wsMsg.data);
                    ws.close();
                  }
                } catch (err) {
                  settleReject(err);
                }
              },
              onerror: (err) => {
                settleReject(err);
              },
            });
            channelRef = channel;
            await channel.send(
              JSON.stringify({
                type: "hello",
                clientId: stableClientId,
                clientType: "cli",
                protocolVersion: 1,
              }),
            );
          } catch (err) {
            settleReject(err);
          }
        });
      });

      expect(received).toEqual({ type: "pong" });
    } catch (err) {
      const tail = lines.slice(-50).join("");
      // Only prints on failure to help diagnose relay handshake issues.
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", tail);
      throw err;
    } finally {
      await daemon.close();
      await stopRelay();
    }
  }, 90000);

  test("updated client negotiates protected endpoint security through the relay", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    await startRelay();

    const daemon = await createTestPaseoDaemon({
      listen: "127.0.0.1",
      logger,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
    });

    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
      const client = await openUpdatedRelayClient({
        relayPort,
        serverId,
        daemonPublicKeyB64,
        clientId: "cid_relay_protected_client",
      });
      try {
        expect(client.channel.securityMode()).toBe("protected");
        expect(client.serverInfo.features?.relayProtectedSecurity).toBe(true);

        const pingPayload = JSON.stringify({ type: "ping" });
        const inboundBeforeRetry = client.wireInbound.length;
        client.retryHello();
        const outboundBeforePing = client.wireOutbound.length;
        await client.channel.send(pingPayload);
        const pong = await client.waitFor(
          (message) => (message as { type?: string }).type === "pong",
        );
        expect(pong).toEqual({ type: "pong" });
        // Handshake frames (e2ee_hello / e2ee_ready) are text; every protected
        // application JSON frame (hello, server_info, ping, pong) crosses as binary.
        expect(client.wireOutbound[0]?.isBinary).toBe(false);
        const readyText = client.wireInbound[0]?.text;
        if (readyText == null) throw new Error("Missing text relay handshake ready");
        expect(JSON.parse(readyText)).toMatchObject({ type: "e2ee_ready" });
        expect(client.wireInbound.slice(inboundBeforeRetry)).toContainEqual({
          isBinary: false,
          text: readyText,
        });
        const pingWire = client.wireOutbound[outboundBeforePing];
        expect(pingWire?.isBinary).toBe(true);
        expect(pingWire?.byteLength).toBe(client.channel.outboundWireByteLength(pingPayload));
        const applicationFrames = client.wireInbound.filter((frame) => frame.text !== readyText);
        expect(applicationFrames.length).toBeGreaterThanOrEqual(2);
        expect(applicationFrames.every((frame) => frame.isBinary)).toBe(true);
        await waitForCapturedLog(
          lines,
          (line) => line.includes('"securityMode":"protected"'),
          5_000,
        );
      } finally {
        client.close();
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", lines.slice(-50).join(""));
      throw err;
    } finally {
      await daemon.close();
      await stopRelay();
    }
  }, 90000);

  test("daemon defaults to requiring protected security: rejects a legacy relay client and admits an updated one", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    await startRelay();

    const daemon = await createTestPaseoDaemon({
      listen: "127.0.0.1",
      logger,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
    });

    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        relayRequireProtectedSecurity: daemon.config.relayRequireProtectedSecurity,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const offer = ConnectionOfferSchema.parse(
        JSON.parse(
          Buffer.from(
            offerUrl.slice(offerUrl.indexOf("#offer=") + "#offer=".length),
            "base64url",
          ).toString("utf8"),
        ),
      );
      expect(offer.minimumSecurityMode).toBe("protected");
      const { serverId, daemonPublicKeyB64 } = offer;

      // A client that only speaks the legacy construction is refused before admission.
      const legacyWs = new WebSocket(
        buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
      );
      const legacyTransport: Transport = {
        send: (data) => legacyWs.send(data),
        close: (code?: number, reason?: string) => legacyWs.close(code, reason),
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      legacyWs.on("message", (data, isBinary) => {
        const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
        legacyTransport.onmessage?.({
          data: isBinary
            ? buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
            : buffer.toString("utf8"),
          isBinary,
        });
      });
      const legacyClosed = new Promise<{ code: number; reason: string }>((resolve) => {
        legacyWs.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
      });
      await once(legacyWs, "open");
      const legacyMessages: unknown[] = [];
      void createClientChannel(legacyTransport, daemonPublicKeyB64, {
        onmessage: (data) => legacyMessages.push(data),
      }).catch(() => undefined);
      const closed = await withTimeout(legacyClosed, 20_000, "legacy client close");
      // The daemon closes its side with 1008; the relay reports its own close code to
      // the client (the wrangler relay sends 1012 "Server disconnected"), so only the
      // daemon log carries the policy reason.
      expect(closed.code).not.toBe(1000);
      expect(legacyMessages).toEqual([]);
      await waitForCapturedLog(
        lines,
        (line) =>
          line.includes("relay_e2ee_handshake_rejected") &&
          line.includes("legacy endpoint security"),
      );

      // An updated client pinned by the offer is admitted in protected mode.
      const client = await openUpdatedRelayClient({
        relayPort,
        serverId,
        daemonPublicKeyB64,
        clientId: "cid_relay_protected_required",
        minimumMode: offer.minimumSecurityMode,
      });
      try {
        expect(client.channel.securityMode()).toBe("protected");
        expect(client.serverInfo.features?.relayProtectedSecurity).toBe(true);
      } finally {
        client.close();
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", lines.slice(-50).join(""));
      throw err;
    } finally {
      await daemon.close();
      await stopRelay();
    }
  }, 90000);

  // The Elixir relay rejects the invalid key itself, so the daemon never sees this hello.
  test.skipIf(usesExternalRelay)(
    "daemon closes a relay client that sends an unsupported handshake key",
    async () => {
      process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

      const { logger, lines } = createCapturingLogger();
      await startRelay();

      const daemon = await createTestPaseoDaemon({
        listen: "127.0.0.1",
        logger,
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relayPort}`,
        relayRequireProtectedSecurity: false,
      });

      try {
        const offerUrl = await getPairingOfferUrl({
          paseoHome: daemon.paseoHome,
          relayEnabled: daemon.config.relayEnabled,
          relayEndpoint: daemon.config.relayEndpoint,
          relayPublicEndpoint: daemon.config.relayPublicEndpoint,
          appBaseUrl: daemon.config.appBaseUrl,
        });
        const { serverId } = decodeOfferFromFragmentUrl(offerUrl);
        const ws = new WebSocket(
          buildRelayWebSocketUrl({
            endpoint: `127.0.0.1:${relayPort}`,
            useTls: false,
            serverId,
            role: "client",
          }),
        );

        let receivedServerInfo = false;
        const isRelayDataConnectedLog = (line: string) => line.includes("relay_data_connected");
        const outcome = await new Promise<
          { type: "closed"; code: number; reason: string } | { type: "errored"; error: Error }
        >((resolve, reject) => {
          const timeout = setTimeout(() => {
            ws.close();
            reject(new Error("timed out waiting for daemon to reject unsupported handshake key"));
          }, 20_000);

          ws.on("open", async () => {
            try {
              await waitForCapturedLog(lines, isRelayDataConnectedLog);
              ws.send(
                JSON.stringify({
                  type: "e2ee_hello",
                  key: exportPublicKey(new Uint8Array(32)),
                }),
              );
              ws.send(
                encodeCiphertext(
                  encrypt(
                    UNSUPPORTED_PEER_TRANSPORT_KEY,
                    JSON.stringify({
                      type: "hello",
                      clientId: "cid_relay_unsupported_key",
                      clientType: "cli",
                      protocolVersion: 1,
                    }),
                  ),
                ),
              );
            } catch (error) {
              clearTimeout(timeout);
              reject(error);
            }
          });

          ws.on("message", (data) => {
            try {
              const parsed = WSOutboundMessageSchema.parse(
                parseEncryptedJson(UNSUPPORTED_PEER_TRANSPORT_KEY, data.toString()),
              );
              if (
                parsed.type === "session" &&
                parsed.message.type === "status" &&
                parsed.message.payload?.status === "server_info"
              ) {
                receivedServerInfo = true;
                clearTimeout(timeout);
                reject(
                  new Error("daemon sent server_info after accepting an unsupported handshake key"),
                );
              }
            } catch {
              // Plaintext e2ee_ready cannot be decrypted and is irrelevant to this assertion.
            }
          });
          ws.on("close", (code, reason) => {
            clearTimeout(timeout);
            resolve({ type: "closed", code, reason: reason.toString() });
          });
          ws.on("error", (error) => {
            clearTimeout(timeout);
            resolve({ type: "errored", error });
          });
        });

        expect(receivedServerInfo).toBe(false);
        if (outcome.type === "closed") {
          expect(outcome.code).toBeGreaterThan(0);
        } else {
          expect(outcome.error).toBeInstanceOf(Error);
        }

        const isRejectedHandshakeLog = (line: string) =>
          line.includes("relay_e2ee_handshake_failed") && line.includes("Invalid peer public key");
        await waitForCapturedLog(lines, isRejectedHandshakeLog);
        expect(lines.some(isRejectedHandshakeLog)).toBe(true);
      } finally {
        await daemon.close();
        await stopRelay();
      }
    },
    90000,
  );

  test("daemon keeps relay socket open while idle (no handshake timeout loop)", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    onTestFinished(async () => {
      vi.useRealTimers();
      await stopRelay();
    });
    await startRelay();

    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const daemon = await createTestPaseoDaemon({
      listen: "127.0.0.1",
      logger,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
      relayRequireProtectedSecurity: false,
    });

    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        relayRequireProtectedSecurity: daemon.config.relayRequireProtectedSecurity,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);

      // Previously, the daemon would time out waiting for `hello` and reconnect every ~10s.
      // Move the daemon's clock past that deadline and its first 10s keepalive.
      const logged = (event: string) => lines.filter((line) => line.includes(event)).length;
      await vi.waitFor(
        () => {
          expect(logged("relay_control_connected")).toBe(1);
          expect(logged("relay_control_pong_received")).toBeGreaterThan(0);
        },
        { timeout: 5_000 },
      );
      const pongsBeforeIdle = logged("relay_control_pong_received");
      await vi.advanceTimersByTimeAsync(12_000);
      await vi.waitFor(
        () => expect(logged("relay_control_pong_received")).toBeGreaterThan(pongsBeforeIdle),
        { timeout: 5_000 },
      );
      // Still the first connection: the keepalive above was answered on it.
      expect(logged("relay_control_connected")).toBe(1);
      expect(logged("relay_control_disconnected")).toBe(0);
      vi.useRealTimers();

      const handshakeFailures = lines.filter((line) =>
        line.includes("relay_e2ee_handshake_failed"),
      );
      expect(handshakeFailures.length).toBe(0);

      // Protocol pings (RFC 6455 control frames) are auto-answered at the Cloudflare edge
      // without waking the hibernated relay Durable Object. After 12s, the keepalive interval
      // (10s) must have fired at least once and received a pong. If this assertion fails, the
      // daemon may have regressed to app-level JSON pings (which wake the DO and cost CPU).
      const pongLines = lines.filter((l) => l.includes("relay_control_pong_received"));
      expect(pongLines.length).toBeGreaterThan(0);
      const staleLines = lines.filter((l) => l.includes("relay_control_stale_terminating"));
      expect(staleLines.length).toBe(0);

      const ws = new WebSocket(
        buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
      );
      const stableClientId = `cid_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;

      const received = await new Promise<unknown>((resolve, reject) => {
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error("timed out waiting for pong"));
        }, 20000);

        const transport: Transport = {
          send: (data) => ws.send(data),
          close: (code?: number, reason?: string) => ws.close(code, reason),
          onmessage: null,
          onclose: null,
          onerror: null,
        };

        ws.on("message", (data, isBinary) => {
          transport.onmessage?.({
            data: isBinary
              ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
              : data.toString(),
            isBinary,
          });
        });
        ws.on("close", (code, reason) => {
          transport.onclose?.(code, reason.toString());
        });
        ws.on("error", (err) => {
          transport.onerror?.(err);
        });

        ws.on("open", async () => {
          try {
            let pingSent = false;
            let channelRef: Awaited<ReturnType<typeof createClientChannel>> | null = null;
            const channel = await createClientChannel(transport, daemonPublicKeyB64, {
              onmessage: (data) => {
                const payload = typeof data === "string" ? JSON.parse(data) : data;
                const wsMsg = WSOutboundMessageSchema.safeParse(payload);
                if (
                  wsMsg.success &&
                  wsMsg.data.type === "session" &&
                  wsMsg.data.message.type === "status" &&
                  wsMsg.data.message.payload?.status === "server_info"
                ) {
                  if (!pingSent && channelRef) {
                    pingSent = true;
                    void channelRef.send(JSON.stringify({ type: "ping" }));
                  }
                  return;
                }
                if (wsMsg.success && wsMsg.data.type === "pong") {
                  clearTimeout(timeout);
                  resolve(wsMsg.data);
                  ws.close();
                }
              },
              onerror: (err) => {
                clearTimeout(timeout);
                reject(err);
              },
            });
            channelRef = channel;
            await channel.send(
              JSON.stringify({
                type: "hello",
                clientId: stableClientId,
                clientType: "cli",
                protocolVersion: 1,
              }),
            );
          } catch (err) {
            clearTimeout(timeout);
            reject(err);
          }
        });
      });

      expect(received).toEqual({ type: "pong" });

      // Guard against the dual-ping regression: if a JSON {type:"ping"} reaches the DO during
      // the idle window, the DO logs `legacy_json_ping_received`. The current daemon code must
      // not send JSON pings on the control socket — only protocol pings via socket.ping().
      // Its output is complete once the relay has exited.
      await stopRelay();
      const legacyPingLines = relayStdoutLines.filter((l) =>
        l.includes("legacy_json_ping_received"),
      );
      expect(legacyPingLines.length).toBe(0);
    } catch (err) {
      const tail = lines.slice(-50).join("");
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", tail);
      throw err;
    } finally {
      vi.useRealTimers();
      await daemon.close();
      await stopRelay();
    }
  }, 90000);

  test("daemon accepts a relay client that pipelines app hello after E2EE hello", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    await startRelay();

    const daemon = await createTestPaseoDaemon({
      listen: "127.0.0.1",
      logger,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
      relayRequireProtectedSecurity: false,
    });

    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        relayRequireProtectedSecurity: daemon.config.relayRequireProtectedSecurity,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
      const clientKeyPair = generateKeyPair();
      const sharedKey = deriveSharedKey(
        clientKeyPair.secretKey,
        importPublicKey(daemonPublicKeyB64),
      );

      const ws = new WebSocket(
        buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
      );

      const received = await new Promise<unknown>((resolve, reject) => {
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error("timed out waiting for server_info"));
        }, 20000);

        const settleResolve = (value: unknown) => {
          clearTimeout(timeout);
          resolve(value);
          ws.close();
        };
        const settleReject = (reason: unknown) => {
          clearTimeout(timeout);
          reject(reason);
          ws.close();
        };

        ws.on("open", () => {
          ws.send(
            JSON.stringify({
              type: "e2ee_hello",
              key: exportPublicKey(clientKeyPair.publicKey),
            }),
          );
          ws.send(
            encodeCiphertext(
              encrypt(
                sharedKey,
                JSON.stringify({
                  type: "hello",
                  clientId: "cid_relay_pipelined_hello",
                  clientType: "cli",
                  protocolVersion: 1,
                }),
              ),
            ),
          );
        });

        ws.on("message", (data) => {
          try {
            const text = typeof data === "string" ? data : data.toString();
            const maybePlaintext = JSON.parse(text) as unknown;
            if (
              maybePlaintext &&
              typeof maybePlaintext === "object" &&
              "type" in maybePlaintext &&
              maybePlaintext.type === "e2ee_ready"
            ) {
              return;
            }
          } catch {
            // encrypted frame; parse below
          }

          try {
            const parsed = WSOutboundMessageSchema.parse(
              parseEncryptedJson(sharedKey, data.toString()),
            );
            if (
              parsed.type === "session" &&
              parsed.message.type === "status" &&
              parsed.message.payload?.status === "server_info"
            ) {
              settleResolve({
                type: parsed.type,
                message: {
                  type: parsed.message.type,
                  payload: { status: parsed.message.payload.status },
                },
              });
            }
          } catch (error) {
            settleReject(error);
          }
        });

        ws.on("close", (code, reason) => {
          settleReject(new Error(`relay client closed before server_info: ${code} ${reason}`));
        });
        ws.on("error", (err) => {
          settleReject(err);
        });
      });

      expect(received).toEqual({
        type: "session",
        message: {
          type: "status",
          payload: { status: "server_info" },
        },
      });
    } catch (err) {
      const tail = lines.slice(-50).join("");
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", tail);
      throw err;
    } finally {
      await daemon.close();
      await stopRelay();
    }
  }, 90000);

  test("reads a workspace file over the E2EE relay session byte-for-byte", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | null = null;
    let workspaceDir: string | null = null;
    const fileName = "rapport données.bin";
    const source = randomBytes(4 * FILE_EXPLORER_STREAM_CHUNK_BYTES + 123);
    let client: DaemonClient | null = null;

    try {
      await startRelay();
      daemon = await createTestPaseoDaemon({
        listen: "127.0.0.1",
        logger,
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relayPort}`,
      });
      workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paseo-relay-download-"));
      await writeFile(path.join(workspaceDir, fileName), source);
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);

      client = new DaemonClient({
        url: buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
        clientType: "cli",
        connectTimeoutMs: 30_000,
        e2ee: { enabled: true, daemonPublicKeyB64 },
        reconnect: { enabled: false },
      });
      await client.connect();

      const result = await client.readFile(workspaceDir, fileName, undefined, undefined, 0);

      expect(result.size).toBe(source.byteLength);
      expect(result.bytes.byteLength).toBe(source.byteLength);
      expect(sha256(result.bytes)).toBe(sha256(source));
    } catch (err) {
      const tail = lines.slice(-50).join("");
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", tail);
      throw err;
    } finally {
      await client?.close().catch(() => undefined);
      await daemon?.close();
      await stopRelay();
      if (workspaceDir) {
        await rm(workspaceDir, { recursive: true, force: true });
      }
    }
  }, 90000);
});

async function openConnectedHostTerminal(origin: HostClient, serverId: string, terminalId: string) {
  const routeId = await origin.openHostRoute(serverId, crypto.randomUUID());
  const messages: SessionOutboundMessage[] = [];
  let output = "";
  const detachBinary = origin.subscribeHostFrames((routed) => {
    if (routed.routeId !== routeId) return;
    const frame = decodeTerminalStreamFrame(routed.payload);
    if (frame?.opcode === TerminalStreamOpcode.Output)
      output += new TextDecoder().decode(frame.payload);
  });
  const detach = origin.subscribeRawMessages((message) => {
    if (message.type !== "hosts.route.frame" || message.payload.subscriptionId !== routeId) return;
    const frame = WSOutboundMessageSchema.parse(JSON.parse(message.payload.data));
    if (frame.type === "session") messages.push(frame.message);
  });
  const close = () => {
    detach();
    detachBinary();
    origin.closeHostRoute(routeId);
  };
  try {
    origin.sendHostFrame(
      routeId,
      JSON.stringify({
        type: "hello",
        clientId: "relay-binary",
        clientType: "cli",
        protocolVersion: 1,
      }),
    );
    await expect
      .poll(() =>
        messages.some(
          (message) => message.type === "status" && message.payload.status === "server_info",
        ),
      )
      .toBe(true);
    origin.sendHostFrame(
      routeId,
      JSON.stringify({
        type: "session",
        message: { type: "subscribe_terminal_request", terminalId, requestId: "binary" },
      }),
    );
    await expect
      .poll(() => messages.some((message) => message.type === "subscribe_terminal_response"))
      .toBe(true);
    const response = messages.find((message) => message.type === "subscribe_terminal_response");
    if (response?.type !== "subscribe_terminal_response" || response.payload.slot == null)
      throw new Error("Missing binary stream slot");
    const slot = response.payload.slot;
    return {
      close,
      output: () => output,
      write: (payload: string) =>
        origin.sendHostFrame(
          routeId,
          encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.Input, slot, payload }),
        ),
    };
  } catch (error) {
    close();
    throw error;
  }
}

async function relayWire(relayPort: number) {
  const sockets = new Set<net.Socket>();
  let connections = 0;
  let active = 0;
  const server = net.createServer((source) => {
    const target = net.connect(relayPort, "127.0.0.1");
    sockets.add(source);
    sockets.add(target);
    let counted = false;
    target.on("connect", () => {
      counted = true;
      connections++;
      active++;
    });
    target.on("error", () => source.destroy());
    source.on("error", () => target.destroy());
    target.on("close", () => {
      if (counted) active--;
      sockets.delete(target);
      source.destroy();
    });
    source.on("close", () => {
      sockets.delete(source);
      target.destroy();
    });
    source.pipe(target);
    target.pipe(source);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing relay wire port");
  return {
    port: address.port,
    connections: () => connections,
    active: () => active,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
