import pino from "pino";
// Isolated process fixture for restart/termination tests. Never targets a developer home.
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createTestPaseoDaemon } from "./paseo-daemon.js";
import { createTestAgentClients } from "./fake-agent-client.js";

const root = process.argv[2];
if (!root || !process.send) throw new Error("Expected isolated test home and IPC parent");
await mkdir(join(root, "static"), { recursive: true });
const held = Promise.withResolvers<void>();
const fixture = JSON.parse(process.argv[4] ?? "{}") as { holdResume?: boolean };
const resumeReleased = Promise.withResolvers<void>();
if (!fixture.holdResume) resumeReleased.resolve();
let promptWrites = Promise.resolve();
const daemon = await createTestPaseoDaemon({
  paseoHomeRoot: root,
  ...JSON.parse(process.argv[3] ?? "{}"),
  workDir: join(root, "static"),
  logger: pino({ level: "warn" }, pino.destination(join(root, "fixture.log"))),
  cleanup: false,
  agentToolsEnabled: true,
  agentClients: createTestAgentClients({
    onStartTurn: (prompt, config) => {
      // Preserve provider delivery order and finish writes before the process exits.
      promptWrites = promptWrites.then(async () => {
        await appendFile(
          join(root, "all-prompts.jsonl"),
          `${JSON.stringify({ prompt, config })}\n`,
        );
        if (String(prompt).includes('kind="agent-notification"')) {
          await appendFile(join(root, "parent-prompts.jsonl"), `${JSON.stringify(prompt)}\n`);
        }
        return undefined;
      });
      void promptWrites.catch(() => {});
    },
    beforeResumeSession: () => resumeReleased.promise,
    beforeTurnComplete: (prompt) =>
      String(prompt).includes("HOLD_CHILD") ? held.promise : Promise.resolve(),
  }),
});
process.send({ port: daemon.port, paseoHome: daemon.paseoHome, cwd: daemon.workDir });
process.on("message", (message) => {
  if (
    typeof message === "object" &&
    message !== null &&
    "kind" in message &&
    message.kind === "call-tool"
  ) {
    const { callerAgentId, tool } = message as {
      callerAgentId: string;
      tool: { name: string; arguments?: Record<string, unknown> };
    };
    void daemon
      .nativeTools(callerAgentId)
      .callTool(tool)
      .then(
        (result) => process.send?.(result),
        (error: unknown) =>
          process.send?.({ content: [{ type: "text", text: String(error) }], isError: true }),
      );
    return;
  }
  if (message === "finish") held.resolve();
  if (message === "release-resume") resumeReleased.resolve();
  if (message === "stop") {
    void daemon
      .close()
      .then(() => promptWrites)
      .then(
        () => process.exit(0),
        (error) => {
          console.error(error);
          process.exit(1);
        },
      );
  }
});
