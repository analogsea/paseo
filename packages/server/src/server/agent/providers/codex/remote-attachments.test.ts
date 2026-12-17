import { once } from "node:events";
import { WebSocketServer } from "ws";
import { expect, onTestFinished, test, vi } from "vitest";
import { stageRemoteAttachments } from "./remote-attachments.js";

interface NativeRequest {
  id?: number;
  method: string;
  params: Record<string, unknown>;
}

async function executor(failOn?: string) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  onTestFinished(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback port");
  const requests: NativeRequest[] = [];
  const shell = { name: "bash", path: "/bin/bash" };
  server.on("connection", (socket) => {
    socket.on("message", (message) => {
      const request = JSON.parse(message.toString()) as NativeRequest;
      requests.push(request);
      if (request.id === undefined) return;
      if (request.method === failOn) {
        socket.send(
          JSON.stringify({ id: request.id, error: { code: -32000, message: "fixture" } }),
        );
        return;
      }
      const result =
        request.method === "initialize"
          ? {
              environmentInfo: {
                platformOs: "linux",
                tempDir: "file:///tmp",
                shell,
                capabilities: { fileWriteStreaming: true },
              },
            }
          : {};
      socket.send(JSON.stringify({ id: request.id, result }));
      if (request.method === "process/start") {
        socket.send(
          JSON.stringify({
            method: "process/exited",
            params: { processId: request.params.processId, exitCode: 0 },
          }),
        );
      }
    });
  });
  return {
    requests,
    options: {
      url: `ws://127.0.0.1:${address.port}`,
      cwd: "/executor/repo",
      shell,
      checkApproval: vi.fn(),
    },
  };
}

test("uses native streaming to stage admitted bytes under generated private names", async () => {
  const fixture = await executor();
  const bytes = Buffer.alloc(800_000, 0xaa);
  const [path] = await stageRemoteAttachments({
    ...fixture.options,
    files: [{ bytes, extension: "../../outside" }],
  });
  expect(path).toMatch(/^\/tmp\/paseo-codex-upload-[a-f0-9-]+\/1\.bin$/);
  const reserve = fixture.requests.find((request) => request.method === "process/start");
  expect(reserve?.params).toMatchObject({
    cwd: "file:///executor/repo",
    env: { PATH: "/usr/bin:/bin" },
    argv: expect.arrayContaining([expect.stringContaining("mkdir -m 700"), "86400"]),
  });
  const open = fixture.requests.find((request) => request.method === "fs/open");
  expect(open?.params).toMatchObject({ path: `file://${path}`, mode: "replace" });
  const chunks = fixture.requests.filter((request) => request.method === "fs/writeBlock");
  expect(chunks.map(({ params }) => params.offset)).toEqual([0, 262144, 524288, 786432]);
  expect(
    Buffer.concat(chunks.map(({ params }) => Buffer.from(String(params.chunk), "base64"))),
  ).toEqual(bytes);
  expect(fixture.requests.at(-1)?.method).toBe("fs/close");
  expect(fixture.options.checkApproval).toHaveBeenCalledTimes(3);
});

test("rejects a detectable executor mismatch before it writes any bytes", async () => {
  const fixture = await executor();
  await expect(
    stageRemoteAttachments({
      ...fixture.options,
      shell: { name: "zsh", path: "/bin/zsh" },
      files: [{ bytes: Buffer.from("private"), extension: "txt" }],
    }),
  ).rejects.toThrow("selected Codex executor");
  expect(fixture.requests.filter(({ id }) => id !== undefined).map(({ method }) => method)).toEqual(
    ["initialize"],
  );
});

test("removes partial staging when the executor rejects a write", async () => {
  const fixture = await executor("fs/writeBlock");
  await expect(
    stageRemoteAttachments({
      ...fixture.options,
      files: [{ bytes: Buffer.from("private"), extension: "txt" }],
    }),
  ).rejects.toThrow("selected Codex executor");
  expect(fixture.requests.at(-1)).toMatchObject({
    method: "fs/remove",
    params: {
      path: expect.stringMatching(/^file:\/\/\/tmp\/paseo-codex-upload-/),
      recursive: true,
    },
  });
});
