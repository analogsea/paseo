import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentAttachment, AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { Command } from "commander";
import { randomUUID } from "node:crypto";
import { collectAttachment, prepareAttachments } from "../../utils/agent-attachments.js";
import { resolveCallerAgentId } from "../../utils/caller-agent.js";
import { connectToDaemon } from "../../utils/client.js";
import { collectMultiple } from "../../utils/command-options.js";
import { resolvePromptInput } from "../../utils/prompt-input.js";
import { readImageFiles, resolveSendAttachments } from "./send.js";
import { resolveAgentTarget } from "../../utils/agent-target.js";
import type { CommandOptions, SingleResult, OutputSchema } from "../../output/index.js";

interface RewindOptions extends CommandOptions {
  to?: string;
  mode?: string;
  prompt?: string;
  promptFile?: string;
  image?: string[];
  attach?: string[];
}
interface RewindResult {
  agentId: string;
  messageId: string;
  mode: "conversation" | "files" | "both";
  changed: true;
  /** Set when a revised message was sent after the rewind. */
  clientMessageId?: string;
}
const schema: OutputSchema<RewindResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT", field: "agentId" },
    { header: "MESSAGE", field: "messageId" },
    { header: "MODE", field: "mode" },
    { header: "CHANGED", field: "changed" },
  ],
};
export function addRewindOptions(command: Command): Command {
  return command
    .description("Rewind an agent conversation, files, or both")
    .argument("<id>", "Agent ID, prefix, or full session ID")
    .requiredOption("--to <message-id>", "User message ID from the timeline")
    .option("--mode <mode>", "conversation, files, or both", "conversation")
    .option("--prompt <text>", "Send this revised message after the rewind")
    .option("--prompt-file <path>", "Read the revised message from a UTF-8 text file (- for stdin)")
    .option("--image <path>", "Attach an image to the revised message", collectMultiple, [])
    .option(
      "--attach <kind:value>",
      "Attach text:, file:, github-issue:, github-pr: or forge-item: content (repeatable)",
      collectAttachment,
      [],
    );
}

// The daemon's limits (agent/preprocess-image.ts, agent/prompt-attachments.ts). It checks them only
// after the rewind.
const MAX_IMAGES = 100;
const MAX_ENCODED_IMAGE_LENGTH = 64 * 1024 * 1024;
const MAX_REMOTE_FILES = 100;
const MAX_REMOTE_BYTES = 50 * 1024 * 1024;

async function readRevisionImages(paths: string[]) {
  if (paths.length > MAX_IMAGES)
    throw { code: "TOO_MANY_IMAGES", message: `Attach at most ${MAX_IMAGES} images.` };
  const images = await readImageFiles(paths);
  const large = images.findIndex((image) => image.data.length > MAX_ENCODED_IMAGE_LENGTH);
  if (large >= 0)
    throw { code: "IMAGE_TOO_LARGE", message: `Image is larger than 48 MiB: ${paths[large]}` };
  return images;
}

/** Remote-execution workspaces also limit all images and files together. */
export function assertRemoteRevisionBudget(
  images: ReadonlyArray<{ data: string }> = [],
  attachments: readonly AgentAttachment[] = [],
): void {
  const sizes = [
    ...images.map((image) => Buffer.byteLength(image.data, "base64")),
    ...attachments.flatMap((item) => (item.type === "uploaded_file" ? [item.size] : [])),
  ];
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (sizes.length > MAX_REMOTE_FILES || total > MAX_REMOTE_BYTES)
    throw {
      code: "ATTACHMENTS_TOO_LARGE",
      message: "A remote workspace accepts at most 100 images and files, 50 MiB in total.",
    };
}

/** Reads everything the revised message needs, so a bad input fails before the rewind. */
async function prepareRevision(options: RewindOptions) {
  if (options.prompt === undefined && options.promptFile === undefined) {
    if (options.image?.length || options.attach?.length)
      throw {
        code: "MISSING_PROMPT",
        message: "--image and --attach need --prompt or --prompt-file.",
      };
    return undefined;
  }
  return {
    text: await resolvePromptInput({
      promptArgument: undefined,
      promptOption: options.prompt,
      promptFile: options.promptFile,
    }),
    images: options.image?.length ? await readRevisionImages(options.image) : undefined,
    attachments: await prepareAttachments(options.attach),
  };
}

/** Uploads files and checks the target's limits, still before the rewind. */
async function resolveRevisionMessage(
  client: DaemonClient,
  revision: NonNullable<Awaited<ReturnType<typeof prepareRevision>>>,
  agent: AgentSnapshotPayload,
) {
  const attachments = await resolveSendAttachments(client, revision.attachments, agent.id);
  const workspace = agent.workspaceId && (await client.fetchWorkspace(agent.workspaceId));
  if (workspace && workspace.execution) assertRemoteRevisionBudget(revision.images, attachments);
  return {
    images: revision.images,
    attachments,
    sourceAgentId: await resolveCallerAgentId(client),
    messageId: randomUUID(),
  };
}

export async function runRewindCommand(
  id: string,
  options: RewindOptions,
  _command: Command,
): Promise<SingleResult<RewindResult>> {
  const mode = options.mode ?? "conversation";
  if (mode !== "conversation" && mode !== "files" && mode !== "both")
    throw { code: "INVALID_ARGUMENT", message: "--mode must be conversation, files, or both." };
  const messageId = options.to?.trim();
  if (!messageId) throw { code: "INVALID_ARGUMENT", message: "--to must name a user message." };
  const revision = await prepareRevision(options);
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const agentId = await resolveAgentTarget(client, id);
    const snapshot = await client.fetchAgent({ agentId });
    const capabilities = snapshot?.agent.capabilities;
    const supported = {
      conversation: capabilities?.supportsRewindConversation,
      files: capabilities?.supportsRewindFiles,
      both: capabilities?.supportsRewindBoth,
    };
    if (supported[mode] !== true)
      throw { code: "UNSUPPORTED_FEATURE", message: `This agent cannot rewind ${mode}.` };
    const message =
      revision && snapshot && (await resolveRevisionMessage(client, revision, snapshot.agent));
    await client.rewindAgent(agentId, messageId, mode);
    if (!message)
      return { type: "single", data: { agentId, messageId, mode, changed: true }, schema };
    try {
      await client.sendAgentMessage(agentId, revision.text, message);
    } catch (error) {
      throw {
        code: "REVISION_NOT_SENT",
        message: "The agent was rewound, but the revised message was not confirmed.",
        details: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      type: "single",
      data: { agentId, messageId, mode, changed: true, clientMessageId: message.messageId },
      schema,
    };
  } finally {
    await client.close();
  }
}
