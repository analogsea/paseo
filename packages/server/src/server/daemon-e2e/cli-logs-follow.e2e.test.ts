import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { DaemonClient } from "../test-utils/daemon-client.js";

// A real daemon and CLI with a deterministic provider emitting two text chunks.
// The live Claude reproduction is recorded in the PR; this locks its CLI behavior.
test("logs --follow preserves the same assistant text as one-shot logs", async () => {
  const daemon = await createTestPaseoDaemon();
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  let follow: ReturnType<typeof spawn> | undefined;
  let stdout = "";
  let stderr = "";
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const agent = await client.createAgent({
      provider: "claude",
      cwd: daemon.paseoHome,
      title: "Follow transcript regression",
      modeId: "bypassPermissions",
    });
    follow = spawn(
      process.execPath,
      [
        "--conditions=source",
        "--import",
        "tsx",
        fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
        "--host",
        `127.0.0.1:${daemon.port}`,
        "logs",
        "--follow",
        agent.id,
        "--tail",
        "0",
        "--filter",
        "assistant_message",
      ],
      {
        env: { ...process.env, PASEO_HOME: daemon.paseoHome },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const exited = once(follow, "exit");
    follow.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    follow.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    await expect
      .poll(
        () => {
          if (follow?.exitCode !== null) {
            throw new Error(`CLI exited before following logs: ${stderr}`);
          }
          return stdout;
        },
        { timeout: 20_000 },
      )
      .toContain("Following logs");
    await client.sendMessage(agent.id, "respond with exactly: paseo-pr-cycle 한국어 보고서");
    await client.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "idle", 20_000);
    const transcript = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 100,
      projection: "projected",
    });
    const assistantText = transcript.entries
      .filter((row) => row.item.type === "assistant_message")
      .map((row) => (row.item.type === "assistant_message" ? row.item.text : ""))
      .join("");
    expect(assistantText).not.toBe("");
    // Completion closes the message while follow mode is still running.
    // Then stop through the CLI's normal signal path.
    await expect.poll(() => stdout, { timeout: 10_000 }).toContain(`${assistantText.trim()}\n`);
    follow.kill("SIGINT");
    await exited;
    const output = stdout.slice(stdout.indexOf("---\n") + 4).trim();
    expect(output, stderr).toBe(assistantText.trim());
  } finally {
    follow?.kill("SIGTERM");
    await client.close();
    await daemon.close();
  }
}, 60_000);

test("omitted after limit pages forward while explicit zero preserves complete CLI history", async () => {
  const daemon = await createTestPaseoDaemon();
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const agent = await client.createAgent({ provider: "claude", cwd: daemon.paseoHome });
    const initial = await client.fetchAgentTimeline(agent.id, { direction: "tail", limit: 0 });
    const cursor = { epoch: initial.epoch, seq: initial.window.maxSeq };
    for (let index = 0; index < 451; index++) {
      await daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "user_message",
        text: String(index),
      });
    }
    const first = await client.fetchAgentTimeline(agent.id, { direction: "after", cursor });
    expect(first.entries).toHaveLength(200);
    expect(first.hasNewer).toBe(true);
    expect(first.endCursor).toEqual({ epoch: cursor.epoch, seq: cursor.seq + 200 });
    const second = await client.fetchAgentTimeline(agent.id, {
      direction: "after",
      cursor: first.endCursor!,
    });
    const third = await client.fetchAgentTimeline(agent.id, {
      direction: "after",
      cursor: second.endCursor!,
    });
    expect(second.entries).toHaveLength(200);
    expect(third.entries).toHaveLength(51);
    expect(third.hasNewer).toBe(false);
    expect(
      [...first.entries, ...second.entries, ...third.entries].map((entry) => entry.item),
    ).toEqual(
      Array.from({ length: 451 }, (_, index) => ({ type: "user_message", text: String(index) })),
    );
    const allAfter = await client.fetchAgentTimeline(agent.id, {
      direction: "after",
      cursor,
      limit: 0,
    });
    const allTail = await client.fetchAgentTimeline(agent.id, { direction: "tail", limit: 0 });
    expect(allAfter.entries).toHaveLength(451);
    expect(allAfter.hasNewer).toBe(false);
    expect(allTail.entries).toHaveLength(initial.entries.length + 451);
  } finally {
    await client.close();
    await daemon.close();
  }
}, 60_000);

test.each([
  { command: ["logs"], label: "logs" },
  { command: ["agent", "logs"], label: "agent logs" },
])(
  "$label --follow writes saved and live history",
  async ({ command }) => {
    await mkdir(".artifacts", { recursive: true });
    const paseoHomeRoot = await mkdtemp(resolve(".artifacts/logs-follow-history-"));
    const workDir = join(paseoHomeRoot, "static");
    await mkdir(workDir);
    const daemon = await createTestPaseoDaemon({ paseoHomeRoot, workDir });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    let follow: ReturnType<typeof spawn> | undefined;
    let stdout = "";
    let stderr = "";
    try {
      await client.connect();
      const agent = await client.createAgent({ provider: "claude", cwd: daemon.paseoHome });
      const history = [
        { type: "user_message" as const, text: "Saved JSON prompt" },
        { type: "assistant_message" as const, text: "Saved JSON reply", messageId: "saved" },
      ];
      for (const item of history)
        await daemon.daemon.agentManager.appendTimelineItem(agent.id, item);
      follow = spawn(
        process.execPath,
        [
          "--conditions=source",
          "--import",
          "tsx",
          fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
          "--host",
          `127.0.0.1:${daemon.port}`,
          ...command,
          agent.id,
          "--follow",
        ],
        {
          env: { ...process.env, PASEO_HOME: daemon.paseoHome },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const exited = once(follow, "exit");
      follow.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      follow.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      await expect
        .poll(
          () => {
            if (follow?.exitCode !== null)
              throw new Error(`CLI exited before following logs: ${stderr}`);
            return stdout + stderr;
          },
          { timeout: 20_000 },
        )
        .toContain("Following logs");
      const live = {
        type: "assistant_message" as const,
        text: "Live reply",
        messageId: "live",
      };
      await daemon.daemon.agentManager.appendTimelineItem(agent.id, live);
      await expect.poll(() => stdout, { timeout: 10_000 }).toContain(live.text);
      follow.kill("SIGINT");
      await exited;
      expect(stdout).toContain("Following logs");
      expect(stderr).not.toContain("Following logs");
      const expected = [...history, live].map((item) => item.text);
      const positions = expected.map((text) => stdout.indexOf(text));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      for (const text of expected) expect(stdout.lastIndexOf(text)).toBe(stdout.indexOf(text));
    } finally {
      follow?.kill("SIGTERM");
      await client.close();
      await daemon.close();
    }
  },
  60_000,
);

test.each([
  { command: ["logs"], label: "logs" },
  { command: ["agent", "logs"], label: "agent logs" },
])(
  "$label --follow exits when stdout closes before saved history is written",
  async ({ command }) => {
    await mkdir(".artifacts", { recursive: true });
    const paseoHomeRoot = await mkdtemp(resolve(".artifacts/logs-follow-closed-"));
    const workDir = join(paseoHomeRoot, "static");
    await mkdir(workDir);
    const daemon = await createTestPaseoDaemon({ paseoHomeRoot, workDir });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    let follow: ReturnType<typeof spawn> | undefined;
    let stderr = "";
    try {
      await client.connect();
      // No turn is started: the saved history must trigger shutdown on its own.
      const agent = await client.createAgent({ provider: "claude", cwd: daemon.paseoHome });
      await daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: "Saved reply before the reader closes",
        messageId: "saved",
      });
      follow = spawn(
        process.execPath,
        [
          "--conditions=source",
          "--import",
          "tsx",
          fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
          "--host",
          `127.0.0.1:${daemon.port}`,
          ...command,
          agent.id,
          "--follow",
        ],
        {
          env: { ...process.env, PASEO_HOME: daemon.paseoHome },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const exited = once(follow, "exit");
      follow.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      follow.stdout?.destroy();
      await expect.poll(() => follow?.exitCode, { timeout: 10_000 }).toBe(0);
      expect(await exited, stderr).toEqual([0, null]);
    } finally {
      follow?.kill("SIGKILL");
      await client.close();
      await daemon.close();
    }
  },
  30_000,
);

test.each([
  { command: ["logs"], flags: ["--limit", "10"] },
  { command: ["agent", "logs"], flags: ["--before", "epoch:1"] },
])("rejects live follow with $flags before contacting a daemon", async ({ command, flags }) => {
  await expect(
    promisify(execFile)(process.execPath, [
      "--conditions=source",
      "--import",
      "tsx",
      fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
      "--host",
      "127.0.0.1:1",
      ...command,
      "fixture-agent",
      "--follow",
      ...flags,
    ]),
  ).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringContaining("--follow cannot combine with --limit or --before."),
  });
});

// Windows kill("SIGINT") force-terminates rather than delivering a console interrupt.
test.skipIf(process.platform === "win32")(
  "logs --follow stops on SIGINT while subscription startup is waiting",
  async () => {
    await mkdir(".artifacts", { recursive: true });
    const paseoHomeRoot = await mkdtemp(resolve(".artifacts/logs-follow-startup-"));
    const workDir = join(paseoHomeRoot, "static");
    await mkdir(workDir);
    const daemon = await createTestPaseoDaemon({ paseoHomeRoot, workDir });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    const proxy = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(proxy, "listening");
    const address = proxy.address();
    if (typeof address === "string" || address === null) throw new Error("Missing proxy port");
    const upstreams: WebSocket[] = [];
    let waitingForSubscription = false;
    proxy.on("connection", (downstream) => {
      const upstream = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
      upstreams.push(upstream);
      const connected = once(upstream, "open");
      downstream.on("message", async (data, binary) => {
        await connected;
        const frame = binary ? undefined : JSON.parse(data.toString());
        // Hold only the subscription request. All other traffic uses the real daemon.
        if (frame?.message?.type === "agent.timeline.set_subscription.request") {
          waitingForSubscription = true;
          return;
        }
        upstream.send(data, { binary });
      });
      upstream.on("message", (data, binary) => downstream.send(data, { binary }));
      downstream.on("close", () => upstream.close());
    });
    let follow: ReturnType<typeof spawn> | undefined;
    try {
      await client.connect();
      const agent = await client.createAgent({ provider: "claude", cwd: daemon.paseoHome });
      follow = spawn(
        process.execPath,
        [
          "--conditions=source",
          "--import",
          "tsx",
          fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
          "--host",
          `127.0.0.1:${address.port}`,
          "logs",
          agent.id,
          "--follow",
        ],
        {
          env: { ...process.env, PASEO_HOME: daemon.paseoHome },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      follow.stdout?.resume();
      follow.stderr?.resume();
      const exited = once(follow, "exit");
      await expect.poll(() => waitingForSubscription, { timeout: 10_000 }).toBe(true);
      follow.kill("SIGINT");
      await expect.poll(() => follow?.exitCode, { timeout: 5_000 }).toBe(0);
      expect(await exited).toEqual([0, null]);
    } finally {
      if (follow && follow.exitCode === null && follow.signalCode === null) {
        follow.kill("SIGKILL");
        await once(follow, "exit");
      }
      for (const upstream of upstreams) upstream.terminate();
      for (const downstream of proxy.clients) downstream.terminate();
      await new Promise<void>((done) => proxy.close(() => done()));
      await client.close();
      await daemon.close();
    }
  },
  30_000,
);

test("CLI spend and Claude readings survive a cold daemon and repeated connections", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-spend-"));
  const claude = {
    inputTokens: 23,
    cachedInputTokens: 100,
    cacheWriteTokens: 12,
    outputTokens: 5,
    totalCostUsd: 1.25,
  };
  const context = { contextWindowUsedTokens: 147, contextWindowMaxTokens: 200000 };
  const cursor = { inputTokens: 100, cachedInputTokens: 30, cacheWriteTokens: 12, outputTokens: 5 };
  const options = {
    paseoHomeRoot: root,
    staticDir: root,
    cleanup: false,
    providerOverrides: { "cursor-sdk": { enabled: true } },
    agentClients: {
      claude: createTestAgentClient("claude", {
        reportedUsage: { stream: context, result: claude },
      }),
      "cursor-sdk": createTestAgentClient("cursor-sdk", { reportedUsage: { result: cursor } }),
      codex: createTestAgentClient("codex", { reportedUsage: { result: { totalCostUsd: 0 } } }),
    },
  };
  let daemon = await createTestPaseoDaemon(options);
  const cli = async (...args: string[]) =>
    (
      await promisify(execFile)(
        process.execPath,
        [
          "--conditions=source",
          "--import",
          "tsx",
          fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
          "--host",
          "127.0.0.1:" + daemon.port,
          ...args,
        ],
        { env: { ...process.env, PASEO_HOME: daemon.paseoHome }, timeout: 20000 },
      )
    ).stdout;
  const client = new DaemonClient({ url: "ws://127.0.0.1:" + daemon.port + "/ws" });
  try {
    await client.connect();
    const ids = new Map<string, string>();
    for (const provider of Object.keys(options.agentClients)) {
      const agent = await client.createAgent({ provider, cwd: root });
      ids.set(provider, agent.id);
      await client.sendMessage(agent.id, "say hello");
      await client.waitForFinish(agent.id, 10000);
    }
    const read = () =>
      Promise.all([
        cli("usage", "spend", "--time-zone", "UTC"),
        cli("usage", "spend", "--time-zone", "UTC", "--json"),
        cli("agent", "inspect", ids.get("claude")!, "--json"),
        cli("agent", "inspect", ids.get("cursor-sdk")!, "--json"),
      ]).then(([human, json, claudeInfo, cursorInfo]) => ({
        human,
        json: JSON.parse(json),
        claude: JSON.parse(claudeInfo).LastUsage,
        cursor: JSON.parse(cursorInfo).LastUsage,
      }));
    const live = await read();
    expect(live.human).toContain("Host: today $1.25 known + 1 run with unknown cost");
    expect(live.json.totals).toMatchObject({
      todayUsd: 1.25,
      unknownCostRuns: { today: 1, allTime: 1 },
    });
    expect(live.json.providers).toContainEqual(
      expect.objectContaining({ provider: "codex", todayUsd: 0 }),
    );
    expect(live.claude).toMatchObject({
      InputTokens: 23,
      CachedTokens: 100,
      CacheWriteTokens: 12,
      OutputTokens: 5,
      CostUsd: 1.25,
      ContextWindowUsedTokens: 147,
      ContextWindowMaxTokens: 200000,
      TokenReadingTurnId: "fake-turn-0",
      ContextReadingTurnId: "fake-turn-0",
    });
    expect(live.cursor).toMatchObject({
      InputTokens: 100,
      CachedTokens: 30,
      CacheWriteTokens: 12,
      OutputTokens: 5,
      CostUsd: null,
    });
    await client.close();
    await daemon.close();
    daemon = await createTestPaseoDaemon(options);
    expect(await read()).toEqual(live);
    expect(await read()).toEqual(live);
  } finally {
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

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

test("CLI logs and attach follow live tool phases and recover canonical history after a socket loss", async () => {
  const daemon = await createTestPaseoDaemon();
  const sockets = new Set<Socket>();
  let paused = false;
  const proxy = createTimelineProxy(daemon.port, sockets, () => paused);
  proxy.listen(0, "127.0.0.1");
  const listening = once(proxy, "listening");
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });

  const openStream = (args: string[]) => {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(import.meta.resolve("tsx/cli")),
        fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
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
    await listening;
    await client.connect();
    const { id } = await client.createAgent({ provider: "claude", cwd: daemon.workDir });
    const host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const send = async (text: string) => {
      const { messageId } = await client.sendMessage(id, text);
      await client.waitForFinish(id, 10_000, { messageId });
    };
    await send("Start background work");

    const variants = [
      { args: ["logs", id, "--follow", "--json"], full: false },
      { args: ["agent", "logs", id, "--follow", "--format", "json"], full: false },
      { args: ["agent", "logs", id, "--follow", "--full"], full: true },
      { args: ["agent", "logs", id, "--follow", "--json", "--full"], full: true },
      { args: ["attach", id, "--full"], full: true },
    ];
    for (const variant of variants) streams.push(openStream([...variant.args, "--host", host]));
    textStream = openStream(["agent", "logs", id, "--follow", "--filter", "text", "--host", host]);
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
