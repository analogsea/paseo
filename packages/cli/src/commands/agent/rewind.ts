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

// The daemon's limits (agent/preprocess-image.ts). It checks them only after the rewind.
const MAX_IMAGES = 100;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

async function readRevisionImages(paths: string[]) {
  if (paths.length > MAX_IMAGES)
    throw { code: "TOO_MANY_IMAGES", message: `Attach at most ${MAX_IMAGES} images.` };
  const images = await readImageFiles(paths);
  const large = images.findIndex(
    (image) => Buffer.byteLength(image.data, "base64") > MAX_IMAGE_BYTES,
  );
  if (large >= 0)
    throw { code: "IMAGE_TOO_LARGE", message: `Image is larger than 64 MiB: ${paths[large]}` };
  return images;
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
    const attachments =
      revision && (await resolveSendAttachments(client, revision.attachments, agentId));
    const sourceAgentId = revision && (await resolveCallerAgentId(client));
    await client.rewindAgent(agentId, messageId, mode);
    if (!revision)
      return { type: "single", data: { agentId, messageId, mode, changed: true }, schema };
    const clientMessageId = randomUUID();
    try {
      await client.sendAgentMessage(agentId, revision.text, {
        images: revision.images,
        attachments,
        sourceAgentId,
        messageId: clientMessageId,
      });
    } catch (error) {
      throw {
        code: "REVISION_NOT_SENT",
        message: "The agent was rewound, but the revised message was not confirmed.",
        details: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      type: "single",
      data: { agentId, messageId, mode, changed: true, clientMessageId },
      schema,
    };
  } finally {
    await client.close();
  }
}
