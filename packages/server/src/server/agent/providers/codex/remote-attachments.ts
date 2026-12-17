import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { WebSocket } from "ws";
import { z } from "zod";

const requestTimeoutMs = 15_000;
const transferTimeoutMs = 60_000;
const chunkBytes = 256 * 1024;
const retentionSeconds = 24 * 60 * 60;

// This process belongs to the executor. The expiry continues across a controller restart.
// Write access is restricted to its account even when the executor has a shared temp directory.
const reserveScript = `
set -eu
umask 077
command -v nohup >/dev/null
mkdir -m 700 -- "$1"
nohup /bin/sh -c 'sleep "$2"; rm -rf -- "$1"' paseo-expiry "$1" "$2" </dev/null >/dev/null 2>&1 &
`;

const executorInfo = z.object({
  environmentInfo: z.object({
    platformOs: z.enum(["linux", "macos"]),
    tempDir: z.string().url(),
    shell: z.object({ name: z.string(), path: z.string() }),
    capabilities: z.object({ fileWriteStreaming: z.literal(true) }),
  }),
});

const processExit = z.object({
  processId: z.string(),
  exitCode: z.number(),
});

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

function nativePath(path: string): string {
  const uri = new URL("file:///");
  uri.pathname = path.replaceAll("%", "%25").replaceAll("\\", "%5C");
  return uri.href;
}

function executorTempPath(uri: string): string {
  const url = new URL(uri);
  const path = decodeURIComponent(url.pathname);
  if (
    url.protocol !== "file:" ||
    url.host ||
    url.search ||
    url.hash ||
    !posix.isAbsolute(path) ||
    /[\p{Cc}]/u.test(path)
  ) {
    throw new Error("Invalid executor temporary directory.");
  }
  return path;
}

class AttachmentConnection {
  private nextId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly processes = new Map<string, PendingRequest>();

  constructor(private readonly socket: WebSocket) {
    socket.on("error", () => this.fail());
    socket.on("close", () => this.fail());
    socket.on("message", (raw) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        this.fail();
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      const message = parsed as Record<string, unknown>;
      if (typeof message.id === "number") {
        const pending = this.pending.get(message.id);
        if (message.error || !Object.hasOwn(message, "result")) {
          pending?.reject(new Error("Executor rejected attachment staging."));
        } else {
          pending?.resolve(message.result);
        }
      } else if (message.method === "process/exited") {
        const result = processExit.safeParse(message.params);
        if (result.success) {
          const pending = this.processes.get(result.data.processId);
          if (result.data.exitCode === 0) pending?.resolve(undefined);
          else
            pending?.reject(
              new Error("Executor could not reserve a private attachment directory."),
            );
        }
      }
    });
  }

  private fail(): void {
    const error = new Error("Executor attachment connection closed.");
    for (const pending of this.pending.values()) pending.reject(error);
    for (const pending of this.processes.values()) pending.reject(error);
  }

  private send(message: object): void {
    this.socket.send(JSON.stringify(message));
  }

  async request(method: string, params: object): Promise<unknown> {
    const id = ++this.nextId;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Executor attachment request timed out.")),
          requestTimeoutMs,
        );
        this.pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        try {
          this.send({ id, method, params });
        } catch {
          this.pending.get(id)?.reject(new Error("Executor attachment request could not be sent."));
        }
      });
    } finally {
      this.pending.delete(id);
    }
  }

  async initialize() {
    const result = executorInfo.parse(
      await this.request("initialize", { clientName: "paseo", clientVersion: "1" }),
    );
    this.send({ method: "initialized" });
    return result.environmentInfo;
  }

  async writeFile(path: string, bytes: Buffer): Promise<void> {
    const handleId = "attachment";
    await this.request("fs/open", { path: nativePath(path), handleId, mode: "replace" });
    for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
      await this.request("fs/writeBlock", {
        handleId,
        offset,
        chunk: bytes.subarray(offset, offset + chunkBytes).toString("base64"),
      });
    }
    await this.request("fs/close", { handleId });
  }

  async reserve(directory: string, cwd: string): Promise<void> {
    const processId = randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = new Promise((resolve, reject) => {
      this.processes.set(processId, { resolve, reject });
      timer = setTimeout(
        () => reject(new Error("Executor attachment setup timed out.")),
        requestTimeoutMs,
      );
    });
    try {
      await Promise.all([
        exited,
        this.request("process/start", {
          processId,
          cwd: nativePath(cwd),
          argv: [
            "/bin/sh",
            "-c",
            reserveScript,
            "paseo-attachments",
            directory,
            String(retentionSeconds),
          ],
          env: { PATH: "/usr/bin:/bin" },
          tty: false,
        }),
      ]);
    } finally {
      clearTimeout(timer);
      this.processes.delete(processId);
    }
  }
}

export interface RemoteAttachment {
  extension: string;
  bytes: Buffer;
}

export async function stageRemoteAttachments(input: {
  url: string;
  cwd: string;
  shell: { name: string; path: string };
  files: readonly RemoteAttachment[];
  checkApproval(): void;
}): Promise<string[]> {
  input.checkApproval();
  const socket = new WebSocket(input.url, {
    followRedirects: false,
    handshakeTimeout: requestTimeoutMs,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false,
  });
  const client = new AttachmentConnection(socket);
  const deadline = setTimeout(() => socket.terminate(), transferTimeoutMs);
  let directory: string | undefined;
  let reserved = false;
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("Executor connection closed.")));
    });
    const info = await client.initialize();
    if (info.shell.name !== input.shell.name || info.shell.path !== input.shell.path) {
      throw new Error("Executor configuration differs from the registered environment.");
    }
    input.checkApproval();
    directory = posix.join(executorTempPath(info.tempDir), `paseo-codex-upload-${randomUUID()}`);
    await client.reserve(directory, input.cwd);
    reserved = true;
    const paths: string[] = [];
    for (const [index, file] of input.files.entries()) {
      input.checkApproval();
      const extension = /^[a-z0-9]{1,10}$/i.test(file.extension) ? file.extension : "bin";
      const path = posix.join(directory, `${index + 1}.${extension}`);
      await client.writeFile(path, file.bytes);
      paths.push(path);
    }
    return paths;
  } catch {
    if (directory && reserved && socket.readyState === WebSocket.OPEN) {
      await client
        .request("fs/remove", { path: nativePath(directory), recursive: true, force: true })
        .catch(() => {});
    }
    throw new Error("Unable to deliver attachments to the selected Codex executor.");
  } finally {
    clearTimeout(deadline);
    socket.close();
  }
}
