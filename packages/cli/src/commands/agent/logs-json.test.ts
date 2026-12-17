import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createTestPaseoDaemon } from "../../../../server/src/server/test-utils/paseo-daemon.js";
import { resolve, join } from "node:path";
import { connectToDaemon } from "../../utils/client.js";
import { runPaseoCli, startTestDaemon } from "../../../tests/helpers/test-daemon.js";

describe("paseo logs JSON output", () => {
  let daemon: Awaited<ReturnType<typeof startTestDaemon>>;
  let agentId: string;
  let host: string;
  let ownedCompileCacheDir: string | null = null;
  let testEnv: NodeJS.ProcessEnv = {};

  beforeAll(async () => {
    const compileCacheDir =
      process.env.NODE_COMPILE_CACHE ||
      (ownedCompileCacheDir = await mkdtemp(join(tmpdir(), "paseo-logs-json-cache-")));
    testEnv = {
      NODE_COMPILE_CACHE: compileCacheDir,
      PASEO_DEFER_TERMINAL_WORKER_LAUNCH: "1",
      PASEO_DISABLE_BUILTIN_PLUGINS: "1",
    };
    await mkdir(".artifacts", { recursive: true });
    const paseoHome = await mkdtemp(resolve(".artifacts/logs-json-home-"));
    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({
        agents: {
          providers: {
            claude: {
              command: {
                mode: "replace",
                argv: [process.execPath, "-e", 'console.log("2.1.302 (Claude Code)")', "--"],
              },
            },
          },
        },
      }),
    );
    daemon = await startTestDaemon({
      paseoHome,
      workDir: await mkdtemp(resolve(".artifacts/logs-json-work-")),
      env: testEnv,
    });
    host = `127.0.0.1:${daemon.port}`;
    const client = await connectToDaemon({ target: { kind: "endpoint", host } });
    try {
      // Creating an idle agent needs no inference or external provider connection.
      const agent = await client.createAgent({
        provider: "claude",
        cwd: daemon.workDir,
        title: "JSON logs",
      });
      agentId = agent.id;
    } finally {
      await client.close();
    }
  }, 60_000);

  afterAll(async () => {
    await daemon?.stop();
    if (ownedCompileCacheDir) {
      await rm(ownedCompileCacheDir, { recursive: true, force: true });
    }
  });

  it.concurrent.each([
    { label: "top-level --json", args: ["logs", "--json"] },
    { label: "agent logs --json", args: ["agent", "logs", "--json"] },
    { label: "--format json alias", args: ["logs", "--format", "json"] },
  ])(
    "prints JSON through $label",
    async ({ args }) => {
      const result = await runPaseoCli(daemon, [...args, agentId, "--host", host], {
        env: testEnv,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        agentId,
        agent: expect.objectContaining({ id: agentId }),
        requestId: expect.any(String),
        epoch: expect.any(String),
        activeSegmentStartSeq: 0,
        retirements: [],
        direction: "tail",
        projection: "projected",
        entries: [],
        startCursor: null,
        endCursor: null,
        hasOlder: false,
        hasNewer: false,
        gap: false,
        reset: false,
        staleCursor: false,
        error: null,
        window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
      });
    },
    30_000,
  );
});

function createTimelineProxy(port: number, sockets: Set<Socket>, isPaused: () => boolean) {
  return createServer((downstream) => {
    if (isPaused()) {
      downstream.destroy();
      return;
    }
    const upstream = connect(port, "127.0.0.1");
    for (const [socket, peer] of [
      [upstream, downstream],
      [downstream, upstream],
    ]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        sockets.delete(socket);
        peer.destroy();
      });
    }
    upstream.pipe(downstream);
    downstream.pipe(upstream);
  });
}

describe("streaming timeline through the CLI", () => {
  it("follows live tool phases and recovers canonical history after a socket loss", async () => {
    const daemon = await createTestPaseoDaemon();
    const sockets = new Set<Socket>();
    let paused = false;
    const proxy = createTimelineProxy(daemon.port, sockets, () => paused);
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const client = await connectToDaemon({
      target: { kind: "endpoint", host: `127.0.0.1:${daemon.port}` },
    });

    const openStream = (args: string[]) => {
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(import.meta.resolve("tsx/cli")),
          resolve(import.meta.dirname, "../../index.ts"),
          ...args,
        ],
        {
          cwd: daemon.workDir,
          env: {
            HOME: daemon.paseoHome,
            USERPROFILE: daemon.paseoHome,
            PATH: process.env.PATH,
            PASEO_HOME: daemon.paseoHome,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const closed = once(child, "close");
      const lines: string[] = [];
      let stderr = "";
      createInterface({ input: child.stdout }).on("line", (line) => lines.push(line));
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      return {
        child,
        closed,
        records: () => lines.map((line) => JSON.parse(line)),
        text: () => lines.join("\n"),
        async waitForText(subject: string) {
          await vi.waitFor(() => expect(lines.join("\n"), stderr).toContain(subject), {
            timeout: 20_000,
          });
        },
        async waitFor(type: string, count = 1) {
          const selected = (line: string) => JSON.parse(line).type === type;
          await vi.waitFor(
            () => {
              expect(lines.filter(selected), stderr).toHaveLength(count);
            },
            { timeout: 20_000 },
          );
        },
      };
    };
    const streams: ReturnType<typeof openStream>[] = [];
    let textStream: ReturnType<typeof openStream> | undefined;

    try {
      const { id } = await client.createAgent({ provider: "claude", cwd: daemon.workDir });
      const host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      const send = async (text: string) => {
        const { messageId } = await client.sendMessage(id, text);
        await client.waitForFinish(id, 10_000, { messageId });
      };
      await send("Start background work");

      const variants = [
        { args: ["logs", id, "--follow", "--json"], full: false },
        { args: ["agent", "logs", id, "--follow", "--full"], full: true },
        { args: ["agent", "logs", id, "--follow", "--json", "--full"], full: true },
        { args: ["attach", id, "--full"], full: true },
      ];
      for (const variant of variants) streams.push(openStream([...variant.args, "--host", host]));
      textStream = openStream([
        "agent",
        "logs",
        id,
        "--follow",
        "--filter",
        "text",
        "--host",
        host,
      ]);
      await textStream.waitForText("Following logs");
      expect(textStream.text()).toContain("Audit started.");
      await Promise.all(streams.map((stream) => stream.waitFor("ready")));

      const assertToolDetail = (item: Record<string, unknown>, full: boolean) => {
        expect(item.type).toBe("tool_call");
        if (full) {
          expect(item.detail).toEqual({
            type: "sub_agent",
            subAgentType: "Explore",
            description: "Audit the migrations",
          });
        } else {
          expect(item).not.toHaveProperty("detail");
        }
      };

      await send("Start background work");
      await Promise.all(streams.map((stream) => stream.waitFor("turn_completed")));
      for (const [index, stream] of streams.entries()) {
        const records = stream.records();
        const ready = records.find((row) => row.type === "ready");
        expect(ready).toMatchObject({ cursor: { seq: 4 } });
        const historyTool = records.find(
          (row) => row.source === "history" && row.item.type === "tool_call",
        );
        expect(historyTool.item.status).toBe("completed");
        assertToolDetail(historyTool.item, variants[index].full);
        const live = records.filter((row) => row.source === "live");
        expect(live.map((row) => row.item.type)).toEqual([
          "user_message",
          "tool_call",
          "assistant_message",
          "tool_call",
        ]);
        expect(live.map((row) => row.cursor.seq)).toEqual([5, 6, 7, 8]);
        expect(live[1].item.status).toBe("running");
        expect(live[3].item).toMatchObject({ status: "completed", callId: live[1].item.callId });
        assertToolDetail(live[1].item, variants[index].full);
        assertToolDetail(live[3].item, variants[index].full);
      }

      paused = true;
      for (const socket of sockets) socket.destroy();
      await send("Start background work");
      await send("Respond with exactly: while offline");
      paused = false;
      await textStream.waitForText("[Reconnected");
      expect(
        textStream
          .text()
          .split("\n")
          .filter((line) => line === "while offline"),
      ).toHaveLength(1);
      await Promise.all(streams.map((stream) => stream.waitFor("reconnected")));
      await send("Respond with exactly: after reconnect");
      await Promise.all(streams.map((stream) => stream.waitFor("turn_completed", 2)));

      for (const [index, stream] of streams.entries()) {
        const records = stream.records();
        const replay = records.filter((row) => row.source === "replay");
        expect(replay.flatMap((row) => row.item.text ?? [])).toEqual([
          "Start background work",
          "Audit started.",
          "Respond with exactly: while offline",
          "while offline",
        ]);
        const replayTools = replay.filter((row) => row.item.type === "tool_call");
        expect(replayTools).toHaveLength(1);
        expect(replayTools[0].item.status).toBe("completed");
        assertToolDetail(replayTools[0].item, variants[index].full);
        const checkpoint = records.find((row) => row.type === "reconnected");
        expect(checkpoint).toMatchObject({ replay: "projected", cursor: replay.at(-1).cursor });
        expect(
          records
            .filter((row) => row.source === "live" && row.cursor.seq > checkpoint.cursor.seq)
            .filter((row) => row.item.type === "assistant_message")
            .map((row) => row.item.text)
            .join(""),
        ).toBe("after reconnect");
        stream.child.kill("SIGTERM");
        await expect(stream.closed).resolves.toEqual([0, null]);
      }
      textStream.child.kill("SIGTERM");
      await expect(textStream.closed).resolves.toEqual([0, null]);
    } finally {
      if (textStream) streams.push(textStream);
      for (const stream of streams) stream.child.kill("SIGKILL");
      await Promise.allSettled(streams.map((stream) => stream.closed));
      for (const socket of sockets) socket.destroy();
      proxy.close();
      await client.close();
      await daemon.close();
    }
  }, 60_000);
});
