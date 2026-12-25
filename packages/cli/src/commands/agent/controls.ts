import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Command, Option } from "commander";
import { AgentProviderSwitchError } from "@getpaseo/client/internal/daemon-client";
import { withOutput, type CommandOptions, type SingleResult } from "../../output/index.js";
import { resolveAgentTarget } from "../../utils/agent-target.js";
import { addJsonAndDaemonHostOptions, collectMultiple } from "../../utils/command-options.js";
import { connectToDaemon } from "../../utils/client.js";
import { resolvePromptInput } from "../../utils/prompt-input.js";
import { collectAttachment, prepareAttachments } from "../../utils/agent-attachments.js";
import { readImageFiles, resolveSendAttachments } from "./send.js";

type Client = Awaited<ReturnType<typeof connectToDaemon>>;

function agentArgument(command: Command): Command {
  return command.argument("<agent>", "Agent ID, prefix, or full session ID");
}

function exactAgentArgument(command: Command): Command {
  return agentArgument(command).option(
    "--exact",
    "Require a full Paseo agent UUID and disable fallbacks",
  );
}

async function withAgent<T>(
  target: string,
  options: CommandOptions & { exact?: boolean },
  run: (client: Client, agentId: string) => Promise<T>,
): Promise<SingleResult<T>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const agentId = await resolveAgentTarget(client, target, options.exact);
    return {
      type: "single",
      data: await run(client, agentId),
      schema: {
        idField: () => agentId,
        columns: [],
        renderHuman: (result) => JSON.stringify(result.data, null, 2),
      },
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

function unavailableQueueItem(reason: "not_found" | "already_dispatching"): never {
  throw {
    code: reason === "not_found" ? "QUEUE_ITEM_NOT_FOUND" : "QUEUE_ITEM_DISPATCHING",
    message:
      reason === "not_found"
        ? "Queued message not found."
        : "Queued message is already dispatching.",
  };
}

export function createAgentAttachmentCommand(): Command {
  const group = new Command("attachment").description("Read original chat attachments");
  addJsonAndDaemonHostOptions(
    agentArgument(group.command("download").description("Download an original chat attachment"))
      .argument("<client-message-id>", "Submitting message ID from the timeline")
      .argument("<attachment-id>", "Exact attachment ID from the timeline")
      .requiredOption("--output <path>", "Create a new private local file"),
  ).action(
    withOutput(
      (
        target: string,
        messageId: string,
        attachmentId: string,
        options: CommandOptions,
        _command: Command,
      ) =>
        withAgent(target, options, async (client, agentId) => {
          const { bytes, mimeType } = await client.readAgentAttachment(
            agentId,
            messageId,
            attachmentId,
          );
          const { output } = options as CommandOptions & { output: string };
          await writeFile(output, bytes, { flag: "wx", mode: 0o600 });
          return {
            agentId,
            clientMessageId: messageId,
            attachmentId,
            mimeType,
            size: bytes.length,
          };
        }),
    ),
  );
  return group;
}

export function createAgentQueueCommand(): Command {
  const group = new Command("queue").description("Inspect and control pending chat messages");
  addJsonAndDaemonHostOptions(
    exactAgentArgument(group.command("ls").description("List queued messages")),
  ).action(
    withOutput((target: string, options: CommandOptions, _command: Command) =>
      withAgent(target, options, async (client, agentId) => ({
        agentId,
        ...(await client.listAgentQueue(agentId)),
      })),
    ),
  );

  addJsonAndDaemonHostOptions(
    exactAgentArgument(
      group.command("withdraw").description("Take back a queued message for editing"),
    ).argument("<message-id>", "Exact ID from agent queue ls"),
  ).action(
    withOutput((target: string, id: string, options: CommandOptions, _command: Command) =>
      withAgent(target, options, async (client, agentId) => {
        const result = await client.withdrawAgentQueueItem(agentId, id);
        if (!result.withdrawn) unavailableQueueItem(result.reason);
        return { agentId, ...result };
      }),
    ),
  );

  addJsonAndDaemonHostOptions(
    exactAgentArgument(group.command("promote").description("Send a queued message now"))
      .argument("<message-id>", "Exact ID from agent queue ls")
      .addOption(
        new Option("--behavior <behavior>", "How to deliver during a running turn")
          .choices(["steer", "interrupt"])
          .default("steer"),
      ),
  ).action(
    withOutput((target: string, id: string, options: CommandOptions, _command: Command) =>
      withAgent(target, options, async (client, agentId) => {
        const behavior = options.behavior === "interrupt" ? "interrupt" : "steer";
        const result = await client.promoteAgentQueueItem(agentId, id, behavior);
        if (!result.promoted) unavailableQueueItem(result.reason);
        return { agentId, ...result };
      }),
    ),
  );

  return group;
}

export function createAgentBackgroundCommand(): Command {
  const group = new Command("background").description(
    "Inspect and stop individual background tasks",
  );
  addJsonAndDaemonHostOptions(
    exactAgentArgument(group.command("ls").description("List an agent's background tasks")),
  ).action(
    withOutput((target: string, options: CommandOptions, _command: Command) =>
      withAgent(target, options, async (client, agentId) => {
        const items = await client.listAgentBackgroundWork(agentId);
        return { agentId, items: items.map(({ stopToken: _stopToken, ...item }) => item) };
      }),
    ),
  );

  addJsonAndDaemonHostOptions(
    exactAgentArgument(group.command("stop").description("Stop one background task")).argument(
      "<task-id>",
      "Exact ID from agent background ls",
    ),
  ).action(
    withOutput((target: string, id: string, options: CommandOptions, _command: Command) =>
      withAgent(target, options, async (client, agentId) => {
        const items = await client.listAgentBackgroundWork(agentId);
        const item = items.find((entry) => entry.id === id);
        if (!item)
          throw { code: "BACKGROUND_TASK_NOT_FOUND", message: "Background task not found." };
        await client.stopAgentBackgroundWork(agentId, item);
        return { agentId, id, stopped: true };
      }),
    ),
  );

  return group;
}

interface SwitchOptions extends CommandOptions {
  prompt?: string;
  promptFile?: string;
  model?: string;
  mode?: string;
  thinking?: string;
  queue?: boolean;
  image?: string[];
  attach?: string[];
}

export function createAgentSwitchProviderCommand(): Command {
  return addJsonAndDaemonHostOptions(
    agentArgument(
      new Command("switch-provider").description("Switch providers in this chat and send a prompt"),
    )
      .argument("<provider>", "Target provider ID from provider ls")
      .argument("[prompt]", "First message for the target provider")
      .option("--prompt <text>", "Provide the message inline as a flag")
      .option("--prompt-file <path>", "Read the message from a UTF-8 text file (- for stdin)")
      .option("--model <id>", "Target model ID")
      .option("--mode <id>", "Target mode ID")
      .option("--thinking <id>", "Target thinking option ID")
      .option("--image <path>", "Attach image(s) to the message", collectMultiple, [])
      .option(
        "--attach <kind:value>",
        "Attach text:<text>, file:<local-path>, github-issue:<url>, github-pr:<url>, or forge-item:<json-file> (repeatable)",
        collectAttachment,
        [],
      )
      .option("--queue", "Queue the switch and prompt behind the current turn"),
  ).action(
    withOutput(
      async (
        target: string,
        provider: string,
        prompt: string | undefined,
        options: SwitchOptions,
        _command: Command,
      ) => {
        const text = await resolvePromptInput({
          promptArgument: prompt,
          promptOption: options.prompt,
          promptFile: options.promptFile,
        });
        const images = options.image?.length ? await readImageFiles(options.image) : undefined;
        const prepared = await prepareAttachments(options.attach);
        return withAgent(target, options, async (client, agentId) => {
          const attachments = await resolveSendAttachments(client, prepared, agentId);
          const messageId = randomUUID();
          try {
            const result = await client.switchAgentProvider(agentId, {
              provider,
              text,
              messageId,
              images,
              attachments,
              model: options.model,
              modeId: options.mode,
              thinkingOptionId: options.thinking,
              ...(options.queue ? { activeTurnBehavior: "queue" } : {}),
            });
            return {
              agentId,
              messageId,
              provider,
              status: result.deliveryStatus === "queued" ? "queued" : "switched",
            };
          } catch (error) {
            if (error instanceof AgentProviderSwitchError && error.agent?.provider === provider) {
              throw {
                code: "PROVIDER_SWITCH_TURN_FAILED",
                message: `Provider switched to ${provider}, but the prompt failed to start: ${error.message}`,
                details: { agentId, messageId, provider },
              };
            }
            throw error;
          }
        });
      },
    ),
  );
}
