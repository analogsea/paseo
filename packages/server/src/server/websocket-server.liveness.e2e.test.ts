import { expect, test, vi, onTestFinished } from "vitest";
import { WebSocket, type RawData } from "ws";
import { createTestPaseoDaemon } from "./test-utils/index.js";
import { WSOutboundMessageSchema, type WSOutboundMessage } from "./messages.js";
import {
  APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS,
  APPLICATION_SOCKET_LEASE_MS,
} from "./websocket/physical-socket.js";

const MESSAGE_TIMEOUT_MS = 5_000;

interface SocketClose {
  code: number;
  reason: string;
}

test("the daemon expires the original socket without disrupting its replacement", async () => {
  // The daemon owns the lease clock; sockets and their messages stay real.
  onTestFinished(() => void vi.useRealTimers());
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const daemon = await createTestPaseoDaemon();
  const clientId = "stale-physical-socket";
  let original: WebSocket | undefined;
  let replacement: WebSocket | undefined;
  try {
    original = await connectSocket(daemon.port, clientId);
    replacement = await connectSocket(daemon.port, clientId);
    const closed = waitForClose(original);
    const lease = APPLICATION_SOCKET_LEASE_MS + APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS;
    for (let ms = 0; ms < lease; ms += APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS) {
      vi.advanceTimersByTime(APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS);
      await sendAndWait(replacement, { type: "ping" }, (message) => message.type === "pong");
    }
    expect(await closed).toEqual({ code: 1006, reason: "" });

    const requestId = "replacement-still-active";
    await sendAndWait(
      replacement,
      {
        type: "session",
        message: { type: "ping", requestId, clientSentAt: 1 },
      },
      (message) =>
        message.type === "session" &&
        message.message.type === "pong" &&
        message.message.payload.requestId === requestId,
    );
  } finally {
    original?.terminate();
    replacement?.terminate();
    vi.useRealTimers();
    await daemon.close();
  }
}, 30_000);

async function connectSocket(port: number, clientId: string): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await waitForOpen(socket);
  await sendAndWait(
    socket,
    {
      type: "hello",
      clientId,
      clientType: "browser",
      protocolVersion: 1,
    },
    (message) =>
      message.type === "session" &&
      message.message.type === "status" &&
      message.message.payload.status === "server_info",
  );
  await sendAndWait(socket, { type: "ping" }, (message) => message.type === "pong");
  return socket;
}

function sendAndWait(
  socket: WebSocket,
  message: unknown,
  matches: (message: WSOutboundMessage) => boolean,
): Promise<WSOutboundMessage> {
  const response = waitForMessage(socket, matches);
  socket.send(JSON.stringify(message));
  return response;
}

function waitForOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
}

function waitForClose(socket: WebSocket): Promise<SocketClose> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off("close", onClose);
      reject(new Error("Timed out waiting for WebSocket to close"));
    }, MESSAGE_TIMEOUT_MS);
    const onClose = (code: number, reason: Buffer) => {
      clearTimeout(timeout);
      resolve({ code, reason: reason.toString() });
    };
    socket.once("close", onClose);
  });
}

function waitForMessage(
  socket: WebSocket,
  matches: (message: WSOutboundMessage) => boolean,
): Promise<WSOutboundMessage> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WebSocket message"));
    }, MESSAGE_TIMEOUT_MS);
    const onMessage = (data: RawData) => {
      const parsed = WSOutboundMessageSchema.safeParse(JSON.parse(data.toString()));
      if (!parsed.success || !matches(parsed.data)) return;
      cleanup();
      resolve(parsed.data);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("WebSocket closed before the expected message arrived"));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    socket.on("message", onMessage);
    socket.on("close", onClose);
  });
}
