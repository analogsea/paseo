import { INTERRUPT_SETTLEMENT_TIMEOUT_MS } from "../agent/agent-manager.js";
import { QUIET_MS } from "../agent/agent-messages/delivery.js";
import { AgentStorage } from "../agent/agent-storage.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  agentMessageQueueSchema,
  createSqliteAgentMessageQueueStore,
} from "../agent/agent-messages/index.js";
import { openDaemonDatabase } from "../database/index.js";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import type { PersistenceHandle } from "@getpaseo/protocol/messages";

function tmpCwd(): string {
  return mkdtempSync(path.join(tmpdir(), "daemon-restart-resume-"));
}

describe("daemon restart resume", () => {
  let ctx: DaemonTestContext;

  beforeEach(async () => {
    ctx = await createDaemonTestContext();
  });

  afterEach(async () => {
    await ctx.cleanup();
  }, 60_000);

  test("Codex agent survives daemon restart with persistence handle", async () => {
    const cwd = tmpCwd();
    const marker = `DAEMON_RESTART_MARKER_${Date.now()}`;
    try {
      const agent = await ctx.client.createAgent({
        provider: "codex",
        cwd,
        title: "Daemon Restart Test Agent",
        modeId: "full-access",
      });

      await ctx.client.sendMessage(
        agent.id,
        `Remember this marker string for a test: "${marker}".`,
      );

      const afterRemember = await ctx.client.waitForFinish(agent.id, 5_000);
      expect(afterRemember.status).toBe("idle");
      expect(afterRemember.final?.persistence).toBeTruthy();
      expect(afterRemember.final!.persistence!.metadata).toMatchObject({ marker });

      const handle = afterRemember.final!.persistence as PersistenceHandle;

      await ctx.cleanup();
      ctx = await createDaemonTestContext();

      const resumed = await ctx.client.resumeAgent(handle);
      await ctx.client.sendMessage(
        resumed.id,
        "What was the marker string I asked you to remember earlier?",
      );

      const afterRecall = await ctx.client.waitForFinish(resumed.id, 5_000);
      expect(afterRecall.status).toBe("idle");
      expect(afterRecall.final?.persistence).toBeTruthy();
      expect(afterRecall.final!.persistence!.metadata).toMatchObject({ marker });

      await ctx.client.deleteAgent(resumed.id);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});

// These run in separate OS processes so SIGKILL cannot invoke daemon shutdown hooks.
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DaemonClient } from "../test-utils/daemon-client.js";
import type { PaseoToolResult } from "../agent/tools/types.js";
import { createProcessClock } from "../test-utils/process-clock.js";

const DELIVERY_TIMER_OWNER = "agent-messages/delivery.";

async function restartFixture(
  root: string,
  settings: { resumeOnStartup?: boolean; resumePrompt?: string } = {},
  fixture: { holdResume?: boolean } = {},
  clockOptions?: Parameters<typeof createProcessClock>[0],
) {
  const clock = createProcessClock(clockOptions);
  let child: ChildProcess;
  try {
    child = fork(
      fileURLToPath(new URL("../test-utils/finish-subscription-daemon.ts", import.meta.url)),
      [root, JSON.stringify(settings), JSON.stringify(fixture)],
      {
        execArgv: ["--conditions=source", "--import", "tsx", clock.nodeOptions],
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );
  } catch (error) {
    clock.dispose();
    throw error;
  }
  child.once("exit", () => clock.dispose());
  child.once("error", () => clock.dispose());
  onTestFinished(() => stopFixture(child, true));
  let output = "";
  child.stdout?.on("data", (data) => {
    output += data;
  });
  child.stderr?.on("data", (data) => {
    output += data;
  });
  const controller = new AbortController();
  try {
    const ready = await Promise.race([
      once(child, "message", { signal: controller.signal }).then(
        ([message]) => message as { port: number; paseoHome: string; cwd: string },
      ),
      once(child, "exit", { signal: controller.signal }).then(([code]) => {
        throw new Error(`Fixture exited ${code}: ${output}`);
      }),
    ]);
    return { child, clock, ...ready };
  } catch (error) {
    await stopFixture(child, true);
    throw error;
  } finally {
    controller.abort();
  }
}
async function observeWithFixtureDeadline<T>(
  fixture: Awaited<ReturnType<typeof restartFixture>>,
  deadline: "delivery" | "interrupt",
  observed: Promise<T>,
): Promise<T> {
  // The preload attributes an armed timeout to its writer's source in the child.
  // Expiry expedites delivery, but the real response or journal entry proves completion.
  const [owner, delay] =
    deadline === "delivery"
      ? ([DELIVERY_TIMER_OWNER, QUIET_MS] as const)
      : (["agent-manager.", INTERRUPT_SETTLEMENT_TIMEOUT_MS] as const);
  const controller = new AbortController();
  const expiry = fixture.clock.expireTimer(fixture.child.pid!, owner, delay, controller.signal);
  try {
    return await Promise.race([observed, expiry.then(() => observed)]);
  } finally {
    controller.abort();
  }
}

async function callFixtureTool(
  child: ChildProcess,
  callerAgentId: string,
  tool: { name: string; arguments?: Record<string, unknown> },
): Promise<PaseoToolResult> {
  const controller = new AbortController();
  try {
    const result = once(child, "message", { signal: controller.signal });
    const earlyExit = once(child, "exit", { signal: controller.signal });
    child.send({ kind: "call-tool", callerAgentId, tool });
    return await Promise.race([
      result.then(([message]) => message as PaseoToolResult),
      earlyExit.then(([code]) => {
        throw new Error(`Fixture exited ${code} before replying to ${tool.name}`);
      }),
    ]);
  } finally {
    controller.abort();
  }
}

async function stopFixture(child: ChildProcess, abrupt: boolean) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  if (abrupt) child.kill("SIGKILL");
  else child.send("stop");
  await exited;
}
async function readPrompts(root: string): Promise<string[]> {
  try {
    return (await readFile(path.join(root, "parent-prompts.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

test("a reserved child delivery deadline uses the product quiet period", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "delivery-clock-fixture-"));
  let fixture: Awaited<ReturnType<typeof restartFixture>> | undefined;
  let client: DaemonClient | undefined;
  try {
    fixture = await restartFixture(
      root,
      {},
      {},
      {
        holdSetBy: DELIVERY_TIMER_OWNER,
        releaseOnMessage: "stop",
      },
    );
    client = await connectClient(fixture.port);
    const config = { provider: "claude", cwd: fixture.cwd, modeId: "full-access" };
    const sender = await client.createAgent(config);
    const receiver = await client.createAgent(config);
    const sent = await callFixtureTool(fixture.child, sender.id, {
      name: "send_agent_prompt",
      arguments: {
        agentId: receiver.id,
        prompt: "CLOCK_DELIVERY_MARKER",
        ifRunning: "queue",
        notifyOnFinish: false,
      },
    });
    expect(sent.structuredContent).toMatchObject({ deliveryStatus: "queued" });
    await fixture.clock.waitForHeldTimer(
      fixture.child.pid!,
      DELIVERY_TIMER_OWNER,
      AbortSignal.timeout(10_000),
    );
    expect(await promptsContaining(root, "CLOCK_DELIVERY_MARKER")).toEqual([]);
    await observeWithFixtureDeadline(
      fixture,
      "delivery",
      expect
        .poll(() => promptsContaining(root, "CLOCK_DELIVERY_MARKER"), { timeout: 10_000 })
        .toHaveLength(1),
    );
  } finally {
    await client?.close();
    if (fixture) await stopFixture(fixture.child, true);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test.each([false, true])(
  "durable finish subscriptions recover a running child after restart (abrupt=%s)",
  async (abrupt) => {
    const root = await mkdtemp(path.join(tmpdir(), "durable-finish-process-"));
    const processes: ChildProcess[] = [];
    let client: DaemonClient | undefined;
    try {
      const first = await restartFixture(root, { resumeOnStartup: true });
      processes.push(first.child);
      client = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws`, appVersion: "0.13.0" });
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      const parent = await client.createAgent({
        provider: "claude",
        cwd: first.cwd,
        title: "Durable parent",
        modeId: "full-access",
      });
      const result = await callFixtureTool(first.child, parent.id, {
        name: "create_agent",
        arguments: {
          provider: "claude/claude-test",
          title: "Held child",
          initialPrompt: "HOLD_CHILD",
        },
      });
      expect(result.isError).not.toBe(true);
      const childId = (result.structuredContent as { agentId: string }).agentId;
      expect((await client.fetchAgent(childId))?.agent.status).toBe("running");
      // Kill only after the running snapshot commits, so this exercises bootstrap repair
      // rather than recovery of the earlier idle snapshot while its write is pending.
      await expect
        .poll(async () => (await readStoredAgent(first.paseoHome, childId))?.lastStatus)
        .toBe("running");
      expect(
        JSON.parse(await readFile(path.join(first.paseoHome, "finish-subscriptions.json"), "utf8")),
      ).toHaveLength(1);
      await client.close();
      client = undefined;
      await stopFixture(first.child, abrupt);
      const second = await restartFixture(root, { resumeOnStartup: true });
      processes.push(second.child);
      await observeWithFixtureDeadline(
        second,
        "delivery",
        expect.poll(() => readPrompts(root), { timeout: 15000 }).toHaveLength(1),
      );
      const prompts = await readPrompts(root);
      expect(prompts[0]).toContain(`Agent ${childId}`);
      expect(prompts[0]).not.toContain("was closed");
      const recoveredPrompts = (await readFile(path.join(root, "all-prompts.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(recoveredPrompts.filter((entry) => entry.prompt === "Resume working.")).toHaveLength(
        1,
      );
      const restored = recoveredPrompts.find((entry) => entry.prompt === "Resume working.").config;
      const original = recoveredPrompts.find((entry) =>
        String(entry.prompt).includes("HOLD_CHILD"),
      ).config;
      expect(restored).toMatchObject({
        provider: original.provider,
        model: original.model,
        modeId: original.modeId,
        cwd: original.cwd,
      });

      await expect
        .poll(
          async () =>
            JSON.parse(
              await readFile(path.join(second.paseoHome, "finish-subscriptions.json"), "utf8"),
            ),
          { timeout: 5000 },
        )
        .toEqual([]);
      client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws`, appVersion: "0.13.0" });
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      expect((await client.fetchAgent(childId))?.agent.status).toBe("idle");
      await client.close();
      client = undefined;
      await stopFixture(second.child, false);
      const third = await restartFixture(root, { resumeOnStartup: true });
      processes.push(third.child);
      const restarted = await connectClient(third.port);
      try {
        expect((await restarted.listAgentQueue(parent.id)).items).toEqual([]);
        expect(
          JSON.parse(
            await readFile(path.join(third.paseoHome, "finish-subscriptions.json"), "utf8"),
          ),
        ).toEqual([]);
      } finally {
        await restarted.close();
      }
      await stopFixture(third.child, false);
      expect(await readPrompts(root)).toHaveLength(1);
    } catch (error) {
      console.error(
        await readFile(path.join(root, "fixture.log"), "utf8").catch(() => "No fixture log"),
      );
      throw error;
    } finally {
      await client?.close();
      for (const child of processes.toReversed()) await stopFixture(child, true);
      await rm(root, { recursive: true, force: true });
    }
  },
  60000,
);

test.each([undefined, false, true])(
  "host restart recovery settings (enabled=%s)",
  async (enabled) => {
    const root = await mkdtemp(path.join(tmpdir(), "resume-settings-process-"));
    const processes: ChildProcess[] = [];
    let client: DaemonClient | undefined;
    const settings = { resumeOnStartup: enabled, resumePrompt: "Continue exactly.\n" };
    try {
      const first = await restartFixture(root, settings);
      processes.push(first.child);
      client = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws`, appVersion: "0.13.0" });
      await client.connect();
      const working = await client.createAgent({
        provider: "claude",
        cwd: first.cwd,
        modeId: "full-access",
      });
      const idle = await client.createAgent({
        provider: "claude",
        cwd: first.cwd,
        modeId: "full-access",
      });
      await client.sendMessage(working.id, "HOLD_CHILD");
      await expect
        .poll(async () => (await readStoredAgent(first.paseoHome, working.id))?.lastStatus)
        .toBe("running");
      const original = await readStoredAgent(first.paseoHome, working.id);
      await client.close();
      client = undefined;
      await stopFixture(first.child, false);
      const second = await restartFixture(root, settings);
      processes.push(second.child);
      client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws`, appVersion: "0.13.0" });
      await client.connect();
      // Resume runs in the background; it is done once the saved intent is consumed.
      await expect
        .poll(async () => (await readStoredAgent(second.paseoHome, working.id))?.resumeOnStartup)
        .toBe(false);
      const resumePrompts = async () =>
        (await readFile(path.join(root, "all-prompts.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((entry) => entry.prompt === settings.resumePrompt);
      await expect.poll(resumePrompts).toHaveLength(enabled ? 1 : 0);
      expect((await client.fetchAgent(idle.id))?.agent.status).toBe("closed");
      const restored = await readStoredAgent(second.paseoHome, working.id);
      expect(restored?.persistence?.sessionId).toBe(original?.persistence?.sessionId);
    } finally {
      await client?.close();
      for (const child of processes.toReversed()) await stopFixture(child, true);
      await rm(root, { recursive: true, force: true });
    }
  },
  60000,
);

test("a provider that is slow to reopen does not hold daemon startup", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "resume-background-process-"));
  const processes: ChildProcess[] = [];
  let client: DaemonClient | undefined;
  try {
    const first = await restartFixture(root, { resumeOnStartup: true });
    processes.push(first.child);
    client = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws`, appVersion: "0.13.0" });
    await client.connect();
    const working = await client.createAgent({
      provider: "claude",
      cwd: first.cwd,
      modeId: "full-access",
    });
    await client.sendMessage(working.id, "HOLD_CHILD");
    await expect
      .poll(async () => (await readStoredAgent(first.paseoHome, working.id))?.lastStatus)
      .toBe("running");
    await client.close();
    client = undefined;
    await stopFixture(first.child, false);

    const second = await restartFixture(root, { resumeOnStartup: true }, { holdResume: true });
    processes.push(second.child);
    client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws`, appVersion: "0.13.0" });
    await client.connect();
    expect((await client.fetchAgent(working.id))?.agent.id).toBe(working.id);
    second.child.send("release-resume");
    await expect
      .poll(async () =>
        (await readFile(path.join(root, "all-prompts.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line).prompt)
          .filter((prompt) => prompt === "Resume working."),
      )
      .toHaveLength(1);
  } finally {
    await client?.close();
    for (const child of processes.toReversed()) await stopFixture(child, true);
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

/** Real daemon processes: state reaches disk asynchronously. */
const SETTLE = { timeout: 15000 };
async function connectClient(port: number): Promise<DaemonClient> {
  const client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws`, appVersion: "0.13.0" });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  return client;
}
async function readSavedQueue(
  paseoHome: string,
  agentId: string,
): Promise<Array<{ text: string; held: boolean; attachments: unknown[] }>> {
  const dbPath = path.join(paseoHome, "paseo.db");
  if (!existsSync(dbPath)) return [];
  const database = openDaemonDatabase({
    path: dbPath,
    modules: [agentMessageQueueSchema],
    logger: createTestLogger(),
  });
  try {
    return await createSqliteAgentMessageQueueStore(database).listByRecipient(agentId);
  } finally {
    database.close();
  }
}
async function readAllPrompts(root: string): Promise<string[]> {
  const contents = await readFile(path.join(root, "all-prompts.jsonl"), "utf8").catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  });
  return contents
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.stringify(JSON.parse(line).prompt));
}
async function promptsContaining(root: string, text: string): Promise<string[]> {
  return (await readAllPrompts(root)).filter((prompt) => prompt.includes(text));
}
// AgentStorage reads the disk once and then answers from memory, so each look needs a new one.
async function readStoredAgent(paseoHome: string, agentId: string) {
  return new AgentStorage(path.join(paseoHome, "agents"), createTestLogger()).get(agentId);
}
/** An agent whose turn stays open until the daemon process goes away. */
async function createBusyAgent(client: DaemonClient, paseoHome: string, cwd: string) {
  const agent = await client.createAgent({ provider: "claude", cwd, modeId: "full-access" });
  await client.sendMessage(agent.id, "HOLD_CHILD");
  await expect
    .poll(async () => (await readStoredAgent(paseoHome, agent.id))?.lastStatus, SETTLE)
    .toBe("running");
  return agent.id;
}
async function withDaemons(
  run: (daemons: {
    root: string;
    start(): ReturnType<typeof restartFixture>;
    connect(port: number): Promise<DaemonClient>;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "durable-queue-process-"));
  const processes: ChildProcess[] = [];
  const clients: DaemonClient[] = [];
  try {
    await run({
      root,
      async start() {
        const fixture = await restartFixture(root);
        processes.push(fixture.child);
        return fixture;
      },
      async connect(port) {
        const client = await connectClient(port);
        clients.push(client);
        return client;
      },
    });
  } catch (error) {
    console.error(
      await readFile(path.join(root, "fixture.log"), "utf8").catch(() => "No fixture log"),
    );
    throw error;
  } finally {
    for (const client of clients) await client.close();
    for (const child of processes.toReversed()) await stopFixture(child, true);
    await rm(root, { recursive: true, force: true });
  }
}

test.each([false, true])(
  "a queued agent message survives a restart and runs before its finish notice (abrupt=%s)",
  async (abrupt) => {
    await withDaemons(async ({ root, start, connect }) => {
      const first = await start();
      const client = await connect(first.port);
      const parent = await client.createAgent({
        provider: "claude",
        cwd: first.cwd,
        modeId: "full-access",
      });
      const childId = await createBusyAgent(client, first.paseoHome, first.cwd);
      const sent = await callFixtureTool(first.child, parent.id, {
        name: "send_agent_prompt",
        arguments: { agentId: childId, prompt: "QUEUED_FOLLOW_UP", notifyOnFinish: true },
      });
      expect(sent.structuredContent).toMatchObject({ deliveryStatus: "queued" });
      expect(await readSavedQueue(first.paseoHome, childId)).toMatchObject([
        { text: "QUEUED_FOLLOW_UP", held: false },
      ]);
      await client.close();
      await stopFixture(first.child, abrupt);

      const second = await start();
      await observeWithFixtureDeadline(
        second,
        "delivery",
        expect.poll(() => readPrompts(root), SETTLE).toHaveLength(1),
      );

      const prompts = await readAllPrompts(root);
      if (!abrupt) {
        // The deadline has already fired and delivery is verified. A late
        // control request must finish even if the child has no timer left.
        await expect(
          observeWithFixtureDeadline(second, "delivery", Promise.resolve(prompts)),
        ).resolves.toBe(prompts);
      }
      const followUp = prompts.findIndex(
        (prompt) => prompt.includes("QUEUED_FOLLOW_UP") && !prompt.includes("agent-notification"),
      );
      const notice = prompts.findIndex((prompt) => prompt.includes("agent-notification"));
      expect(followUp).toBeGreaterThanOrEqual(0);
      expect(notice).toBeGreaterThan(followUp);
      expect(prompts[notice]).toContain("finished.");
      expect(prompts[notice]).not.toContain("was closed");
    });
  },
  60000,
);

test("Stop holds the queue and its finish notice across a restart until the next prompt", async () => {
  await withDaemons(async ({ root, start, connect }) => {
    const first = await start();
    const client = await connect(first.port);
    const parent = await client.createAgent({
      provider: "claude",
      cwd: first.cwd,
      modeId: "full-access",
    });
    const agentId = await createBusyAgent(client, first.paseoHome, first.cwd);
    await callFixtureTool(first.child, parent.id, {
      name: "send_agent_prompt",
      arguments: { agentId, prompt: "HELD_NOTE", notifyOnFinish: true },
    });
    await observeWithFixtureDeadline(first, "interrupt", client.cancelAgent(agentId));
    await expect
      .poll(() => readSavedQueue(first.paseoHome, agentId), SETTLE)
      .toMatchObject([{ text: "HELD_NOTE", held: true }]);
    await client.close();
    await stopFixture(first.child, false);

    const second = await start();
    const restarted = await connect(second.port);
    expect(await readSavedQueue(second.paseoHome, agentId)).toMatchObject([{ held: true }]);
    await restarted.sendMessage(agentId, "NEXT_PROMPT respond with exactly: FOLLOW_UP_DONE");

    // The next prompt runs by itself and reopens the queue. Only the held message asked for a notice.
    await observeWithFixtureDeadline(
      second,
      "delivery",
      expect.poll(() => readPrompts(root), SETTLE).toHaveLength(1),
    );
    await expect.poll(() => readSavedQueue(second.paseoHome, agentId), SETTLE).toEqual([]);
    const prompts = await readAllPrompts(root);
    const next = prompts.findIndex((prompt) => prompt.includes("NEXT_PROMPT"));
    const held = prompts.findIndex((prompt) => prompt.includes("HELD_NOTE"));
    const notice = prompts.findIndex((prompt) => prompt.includes("agent-notification"));
    expect(next).toBeGreaterThanOrEqual(0);
    expect(held).toBeGreaterThan(next);
    expect(notice).toBeGreaterThan(held);
  });
}, 60000);

test("archive and delete drop a recipient's queue, and shutdown keeps it", async () => {
  await withDaemons(async ({ root, start, connect }) => {
    const first = await start();
    const client = await connect(first.port);
    const archived = await createBusyAgent(client, first.paseoHome, first.cwd);
    const deleted = await createBusyAgent(client, first.paseoHome, first.cwd);
    const kept = await createBusyAgent(client, first.paseoHome, first.cwd);
    for (const agentId of [archived, deleted, kept])
      await client.sendMessage(agentId, `NOTE_FOR_${agentId}`, { activeTurnBehavior: "queue" });

    await observeWithFixtureDeadline(first, "interrupt", client.archiveAgent(archived));
    await client.deleteAgent(deleted);

    await expect.poll(() => readSavedQueue(first.paseoHome, archived), SETTLE).toEqual([]);
    await expect.poll(() => readSavedQueue(first.paseoHome, deleted), SETTLE).toEqual([]);
    await client.close();
    await stopFixture(first.child, false);
    expect(await readSavedQueue(first.paseoHome, kept)).toMatchObject([
      { text: `NOTE_FOR_${kept}`, held: false },
    ]);
    expect(await promptsContaining(root, `NOTE_FOR_${archived}`)).toEqual([]);
    expect(await promptsContaining(root, `NOTE_FOR_${deleted}`)).toEqual([]);
    expect(await promptsContaining(root, `NOTE_FOR_${kept}`)).toEqual([]);
  });
}, 60000);

test("a retried queued message is delivered once across a restart, with its image in uploads", async () => {
  await withDaemons(async ({ root, start, connect }) => {
    const first = await start();
    const client = await connect(first.port);
    const agentId = await createBusyAgent(client, first.paseoHome, first.cwd);
    const imageData = Buffer.from("queued image bytes").toString("base64");
    const options = {
      messageId: "retried-message",
      activeTurnBehavior: "queue" as const,
      images: [{ data: imageData, mimeType: "image/png" }],
    };
    await client.sendMessage(agentId, "RETRIED_NOTE", options);
    await client.sendMessage(agentId, "RETRIED_NOTE", options);

    const saved = await readSavedQueue(first.paseoHome, agentId);
    expect(saved).toMatchObject([
      { text: "RETRIED_NOTE", attachments: [{ type: "uploaded_file", role: "image" }] },
    ]);
    expect(JSON.stringify(saved)).not.toContain(imageData);
    await client.close();
    await stopFixture(first.child, true);

    const second = await start();
    await expect.poll(() => promptsContaining(root, "RETRIED_NOTE"), SETTLE).toHaveLength(1);
    await expect.poll(() => readSavedQueue(second.paseoHome, agentId), SETTLE).toEqual([]);
    const restarted = await connect(second.port);
    await restarted.sendMessage(agentId, "RETRIED_NOTE", options);
    await restarted.sendMessage(agentId, "AFTER_RETRY", { activeTurnBehavior: "queue" });

    await expect.poll(() => promptsContaining(root, "AFTER_RETRY"), SETTLE).toHaveLength(1);
    const delivered = await promptsContaining(root, "RETRIED_NOTE");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain(imageData);
  });
}, 60000);

test("a message the saved timeline holds is not sent again after a crash mid-dispatch", async () => {
  await withDaemons(async ({ root, start, connect }) => {
    const first = await start();
    const client = await connect(first.port);
    const agent = await client.createAgent({
      provider: "claude",
      cwd: first.cwd,
      modeId: "full-access",
    });
    const text = "DELIVERED_ONCE respond with exactly: OK";
    await client.sendMessage(agent.id, text, { messageId: "crashed-delivery" });
    expect((await client.waitForFinish(agent.id, 15000)).status).toBe("idle");
    await client.close();
    await stopFixture(first.child, false);
    // What a daemon leaves when it dies after the provider took a queued message.
    expect(existsSync(path.join(first.paseoHome, "agent-queues"))).toBe(false);
    const database = openDaemonDatabase({
      path: path.join(first.paseoHome, "paseo.db"),
      modules: [agentMessageQueueSchema],
      logger: createTestLogger(),
    });
    try {
      const store = createSqliteAgentMessageQueueStore(database);
      await store.enqueue({
        id: "crashed-delivery",
        recipientId: agent.id,
        enqueuedAt: new Date().toISOString(),
        text,
        attachments: [],
        source: null,
        unarchive: true,
        clearPendingPermissions: false,
        urgency: null,
        held: false,
      });
      await store.markDispatching(agent.id, ["crashed-delivery"], new Date().toISOString());
    } finally {
      database.close();
    }

    const second = await start();
    const restarted = await connect(second.port);

    await expect.poll(() => readSavedQueue(second.paseoHome, agent.id), SETTLE).toEqual([]);
    expect(await promptsContaining(root, "DELIVERED_ONCE")).toHaveLength(1);
    // Reading the saved timeline opened no provider session.
    expect((await restarted.fetchAgent(agent.id))?.agent.status).toBe("closed");
  });
}, 60000);
