import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Locator } from "@playwright/test";
import { z } from "zod";
import { expect, test } from "../support/fixtures";
import {
  awaitAssistantMessage,
  expectAgentIdle,
  expectAgentReadyToInterrupt,
} from "../support/helpers/agent-stream";
import {
  encodeDeterministicPng,
  expectAssistantImageRendered,
} from "../support/helpers/assistant-images";
import {
  attachImageFromMenu,
  cancelAgent,
  fillComposerDraft,
  submitMessage,
} from "../support/helpers/composer";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import {
  chooseQuestionOption,
  continueToNextQuestion,
  fillQuestionAnswer,
  submitQuestionAnswers,
  waitForQuestionPrompt,
} from "../support/helpers/questions";
import { killProcessTree } from "../support/helpers/spawn-node";

const cliEntry = path.resolve(__dirname, "../../../cli/dist/index.js");
const heldPrompt = "Hold a parity turn until steered or stopped.";
const holding = "Parity turn waiting.";
const steeringText = "prefer the second route";
const steered = `Parity steer received: ${steeringText}`;
const questionPrompt = "Emit synthetic questions for parity.";
const success = "Keep the same thread.";
const answer = { surface: "App", rollout: "Behind feature flag", success };
const answered = `Parity answers: ${Object.values(answer).join(" / ")}`;

function startCli(session: MockAgentWorkspace, args: string[], port = Number(getE2EDaemonPort())) {
  const home = process.env.E2E_PASEO_HOME;
  if (!home) throw new Error("Missing isolated daemon home");
  const child = spawn(process.execPath, [cliEntry, "--host", `127.0.0.1:${port}`, ...args], {
    cwd: session.cwd,
    env: {
      NODE_ENV: "test",
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      SystemRoot: process.env.SystemRoot,
      PASEO_HOME: home,
      CI_DEEP_OWNER: process.env.CI_DEEP_OWNER,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const closed = once(child, "close");
  // An executable launch error belongs to the bounded wait or the follow assertion.
  void closed.catch(() => {});
  return { child, closed, stdout: () => stdout, stderr: () => stderr };
}

async function cli(session: MockAgentWorkspace, ...args: string[]): Promise<unknown> {
  const run = startCli(session, [...args, "--json"]);
  const deadline = setTimeout(() => {
    run.child.kill("SIGKILL");
  }, 20_000);
  try {
    const result = await run.closed;
    expect(result, `paseo ${args.join(" ")}\n${run.stderr()}\n${run.stdout()}`).toEqual([0, null]);
    return JSON.parse(run.stdout());
  } finally {
    clearTimeout(deadline);
    await killProcessTree(run.child);
  }
}

async function send(session: MockAgentWorkspace, prompt: string, ...options: string[]) {
  expect(
    await cli(session, "send", session.agentId, prompt, "--no-wait", ...options),
  ).toMatchObject({ agentId: session.agentId });
}

const followEvent = z.looseObject({
  type: z.string(),
  agentId: z.string(),
  cursor: z.object({ epoch: z.string(), seq: z.number().int() }).optional(),
  turnId: z.string().optional(),
  source: z.string().optional(),
  item: z.looseObject({ type: z.string() }).optional(),
});

function startFollow(session: MockAgentWorkspace, port: number) {
  const run = startCli(
    session,
    ["agent", "logs", session.agentId, "--follow", "--tail", "0", "--json", "--full"],
    port,
  );
  const lines = createInterface({ input: run.child.stdout });
  const frames: string[] = [];
  lines.on("line", (line) => frames.push(line));
  return {
    stdout: run.stdout,
    stderr: run.stderr,
    events() {
      if (run.child.exitCode !== null || run.child.signalCode !== null) {
        throw new Error(`Follow exited before the test finished: ${run.stderr()}\n${run.stdout()}`);
      }
      return frames.map((line) => {
        const frame = followEvent.parse(JSON.parse(line));
        expect(frame.agentId).toBe(session.agentId);
        expect(frame.type).not.toBe("gap");
        return frame;
      });
    },
    async close() {
      lines.close();
      await killProcessTree(run.child);
    },
  };
}

async function startFollowTransport() {
  const upstreamPort = Number(getE2EDaemonPort());
  const sockets = new Set<Socket>();
  let paused = false;
  const server = createServer((client) => {
    if (paused) {
      client.destroy();
      return;
    }
    const daemon = createConnection({ host: "127.0.0.1", port: upstreamPort });
    sockets.add(client);
    sockets.add(daemon);
    client.on("error", () => daemon.destroy());
    daemon.on("error", () => client.destroy());
    client.once("close", () => {
      sockets.delete(client);
      daemon.destroy();
    });
    daemon.once("close", () => {
      sockets.delete(daemon);
      client.destroy();
    });
    client.pipe(daemon).pipe(client);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No follow transport port");
  return {
    port: address.port,
    disconnect() {
      paused = true;
      for (const socket of sockets) socket.destroy();
    },
    reconnect() {
      paused = false;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function readRenderedPixels(locator: Locator, reference: Buffer) {
  return locator.evaluate(async (element, base64) => {
    const image = element instanceof HTMLImageElement ? element : element.querySelector("img");
    if (!image) throw new Error("Missing rendered assistant image");
    await image.decode();
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const expected = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    try {
      if (image.naturalWidth !== expected.width || image.naturalHeight !== expected.height) {
        throw new Error("Rendered assistant image dimensions differ from the download");
      }
      const canvas = document.createElement("canvas");
      canvas.width = expected.width;
      canvas.height = expected.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Cannot read assistant image pixels");
      context.drawImage(image, 0, 0);
      const actualPixels = Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data);
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(expected, 0, 0);
      const expectedPixels = Array.from(
        context.getImageData(0, 0, canvas.width, canvas.height).data,
      );
      return { actualPixels, expectedPixels };
    } finally {
      expected.close();
    }
  }, reference.toString("base64"));
}

async function seed(name: string) {
  const session = await seedMockAgentWorkspace({ repoPrefix: "ui-cli-parity-", title: name });
  try {
    expect(await cli(session, "agent", "status", session.agentId)).toMatchObject({
      snapshot: { id: session.agentId, provider: "mock", cwd: session.cwd },
    });
    return session;
  } catch (error) {
    await session.cleanup();
    throw error;
  }
}

test("steer, stop and continue the same mock thread through UI and CLI", async ({ page }) => {
  test.setTimeout(150_000);
  const ui = await seed("Parity UI controls");
  try {
    const command = await seed("Parity CLI controls");
    try {
      await page.addInitScript(() => {
        localStorage.setItem(
          "@paseo:app-settings",
          JSON.stringify({ sendBehavior: "steer", chatDisplay: "full" }),
        );
      });
      await openAgentRoute(page, ui);
      await submitMessage(page, heldPrompt);
      await awaitAssistantMessage(page, holding);
      await fillComposerDraft(page, steeringText);
      await page.getByRole("button", { name: "Send and steer", exact: true }).click();
      await awaitAssistantMessage(page, steered);

      await send(command, heldPrompt);
      await openAgentRoute(page, command);
      await awaitAssistantMessage(page, holding);
      await send(command, steeringText, "--behavior", "steer");
      await awaitAssistantMessage(page, steered);

      await openAgentRoute(page, ui);
      await submitMessage(page, heldPrompt);
      await expectAgentReadyToInterrupt(page);
      await cancelAgent(page);
      await expectAgentIdle(page);
      await openAgentRoute(page, command);
      await send(command, heldPrompt);
      await expectAgentReadyToInterrupt(page);
      expect(await cli(command, "agent", "stop", command.agentId)).toEqual({
        stoppedCount: 1,
        agentIds: [command.agentId],
        success: true,
      });
      await expectAgentIdle(page);

      // CLI close shuts down the runtime. Sending to the original ID must revive it.
      expect(await cli(command, "agent", "close", command.agentId)).toEqual({
        agentId: command.agentId,
        status: "closed",
      });
      await openAgentRoute(page, ui);
      await awaitAssistantMessage(page, steered);
      await submitMessage(page, questionPrompt);
      await waitForQuestionPrompt(page);
      await chooseQuestionOption(page, answer.surface);
      await continueToNextQuestion(page);
      await chooseQuestionOption(page, answer.rollout);
      await continueToNextQuestion(page);
      await fillQuestionAnswer(page, {
        question: "What success criteria should we use?",
        answer: success,
      });
      await submitQuestionAnswers(page);
      await awaitAssistantMessage(page, answered);

      await send(command, questionPrompt);
      await openAgentRoute(page, command);
      await awaitAssistantMessage(page, steered);
      await waitForQuestionPrompt(page);
      const requests = z
        .array(
          z.object({
            agentId: z.string(),
            id: z.string(),
            request: z.object({ kind: z.literal("question") }),
          }),
        )
        .parse(await cli(command, "permit", "ls"));
      expect(requests.map((request) => request.agentId)).toEqual([command.agentId]);
      await cli(
        command,
        "permit",
        "allow",
        command.agentId,
        requests[0].id,
        "--input",
        JSON.stringify({ answers: answer }),
      );
      await awaitAssistantMessage(page, answered);
      await expect(page.getByTestId("question-form-card")).toHaveCount(0);
      expect(await cli(command, "permit", "ls")).toEqual([]);
    } finally {
      await command.cleanup();
    }
  } finally {
    await ui.cleanup();
  }
});

test("follows live events in order and downloads the same assistant image shown in chat", async ({
  page,
}, testInfo) => {
  test.setTimeout(150_000);
  const session = await seed("Parity stream and images");
  const transport = await startFollowTransport();
  const follow = startFollow(session, transport.port);
  try {
    await openAgentRoute(page, session);
    await expect.poll(() => follow.events().map((event) => event.type)).toEqual(["ready"]);

    await send(session, heldPrompt);
    await expect
      .poll(() => follow.events().filter((event) => event.item?.text === holding))
      .toHaveLength(1);
    await awaitAssistantMessage(page, holding);
    const beforeSteer = follow.events();
    expect(beforeSteer.map((event) => event.type)).not.toContain("turn_completed");
    const runningTool = beforeSteer.find((event) => event.item?.type === "tool_call");
    expect(runningTool).toMatchObject({
      type: "timeline",
      source: "live",
      item: { type: "tool_call", status: "running", detail: { command: "printf parity" } },
    });

    await send(session, steeringText, "--behavior", "steer");
    await awaitAssistantMessage(page, steered);
    await expect
      .poll(() => follow.events().filter((event) => event.type === "turn_completed"))
      .toHaveLength(1);
    const frames = follow.events();
    const before = frames.findIndex((event) => event.item?.text === holding);
    const after = frames.findIndex((event) => event.item?.text === steered);
    const completedTool = frames.findIndex(
      (event) => event.item?.type === "tool_call" && event.item.status === "completed",
    );
    const done = frames.findIndex((event) => event.type === "turn_completed");
    expect(before).toBeGreaterThan(0);
    expect(completedTool).toBeGreaterThan(before);
    expect(after).toBeGreaterThan(completedTool);
    expect(done).toBeGreaterThan(after);
    const turnId = z.string().parse(frames[done].turnId);
    expect(
      [frames[before], frames[completedTool], frames[after]].map((event) => event.turnId),
    ).toEqual([turnId, turnId, turnId]);
    const cursors = frames
      .filter((event) => event.type === "timeline")
      .map((event) =>
        z
          .object({
            epoch: z.string(),
            seq: z.number().int(),
          })
          .parse(event.cursor),
      );
    expect(new Set(cursors.map((cursor) => cursor.epoch)).size).toBe(1);
    const sequences = cursors.map((cursor) => cursor.seq);
    expect(sequences).toEqual([...new Set(sequences)].sort((a, b) => a - b));

    const recovered = "Parity steer received: reconnect marker";
    await send(session, heldPrompt);
    await expect
      .poll(() => follow.events().filter((event) => event.item?.text === holding))
      .toHaveLength(2);
    transport.disconnect();
    await send(session, "reconnect marker", "--behavior", "steer");
    await awaitAssistantMessage(page, recovered);
    expect(follow.events().filter((event) => event.item?.text === recovered)).toHaveLength(0);
    transport.reconnect();
    await expect
      .poll(() => follow.events().filter((event) => event.type === "reconnected"))
      .toHaveLength(1);
    const recoveredFrames = follow.events().filter((event) => event.item?.text === recovered);
    expect(recoveredFrames).toHaveLength(1);
    expect(recoveredFrames[0]).toMatchObject({ type: "timeline", source: "replay" });
    await openAgentRoute(page, session);
    await expect(page.getByTestId("assistant-message").filter({ hasText: recovered })).toHaveCount(
      1,
    );

    const png = encodeDeterministicPng(3, 2);
    const image = {
      alt: "Parity raster",
      relativePath: "parity.png",
      width: 3,
      height: 2,
      size: png.length,
    };
    await writeFile(path.join(session.cwd, image.relativePath), png);
    const prompt = `Emit parity assistant image Markdown: ![${image.alt}](${image.relativePath})`;
    // Send through the UI using its attachment picker, then repeat with the shipped --image flag.
    await expectAgentIdle(page);
    await attachImageFromMenu(page, {
      name: image.relativePath,
      mimeType: "image/png",
      buffer: png,
    });
    await submitMessage(page, prompt);
    await expectAssistantImageRendered(page, image);
    await expectAgentIdle(page);
    await send(session, prompt, "--image", path.join(session.cwd, image.relativePath));
    await expect
      .poll(() =>
        follow
          .events()
          .filter((event) => event.item?.text === `![${image.alt}](${image.relativePath})`),
      )
      .toHaveLength(2);
    const digest = createHash("sha256").update(png).digest("hex");
    expect(
      follow
        .events()
        .filter((event) => event.item?.text === `Parity input image SHA-256: ${digest}`),
    ).toHaveLength(2);
    const images = follow
      .events()
      .filter((event) => event.item?.text === `![${image.alt}](${image.relativePath})`);
    const records = z
      .object({
        agentId: z.string(),
        images: z.array(z.object({ id: z.string(), messageId: z.string(), kind: z.string() })),
      })
      .parse(await cli(session, "agent", "images", "ls", session.agentId));
    expect(records.agentId).toBe(session.agentId);
    expect(records.images.map((entry) => entry.messageId).sort()).toEqual(
      images.map((event) => event.item?.messageId).sort(),
    );
    expect(new Set(records.images.map((entry) => entry.id)).size).toBe(2);
    const renderedImages = page.getByRole("button", { name: image.alt, exact: true });
    await expect(renderedImages).toHaveCount(2);
    for (const [index, entry] of records.images.entries()) {
      expect(entry.kind).toBe("workspace");
      const localPath = path.join(session.cwd, `download-${index}.png`);
      expect(
        await cli(
          session,
          "agent",
          "images",
          "download",
          session.agentId,
          entry.id,
          "--output",
          localPath,
        ),
      ).toMatchObject({
        agentId: session.agentId,
        id: entry.id,
        localPath,
        size: png.length,
        mimeType: "image/png",
      });
      const downloaded = await readFile(localPath);
      expect(downloaded).toEqual(png);
      const rendered = renderedImages.nth(index);
      await rendered.scrollIntoViewIfNeeded();
      const { actualPixels, expectedPixels } = await readRenderedPixels(rendered, downloaded);
      expect(actualPixels).toEqual(expectedPixels);
    }
  } finally {
    try {
      await follow.close();
      await testInfo.attach("cli-follow.ndjson", {
        body: follow.stdout(),
        contentType: "application/x-ndjson",
      });
      await testInfo.attach("cli-follow-stderr", {
        body: follow.stderr(),
        contentType: "text/plain",
      });
    } finally {
      await transport.close();
      await session.cleanup();
    }
  }
});
