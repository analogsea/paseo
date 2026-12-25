import { requireExactAgentId } from "../../utils/agent-target.js";
import {
  collectAttachment,
  prepareAttachments,
  resolveAttachments,
} from "../../utils/agent-attachments.js";
import { randomUUID } from "node:crypto";
import { type Command, Option } from "commander";
import {
  DEFAULT_AGENT_SEND_BEHAVIOR,
  type AgentActiveTurnBehavior,
  type AgentSendBehavior,
} from "@getpaseo/protocol/messages";
import { collectMultiple } from "../../utils/command-options.js";
import { connectToDaemon } from "../../utils/client.js";
import type { AgentMessageReceipt } from "@getpaseo/client/internal/daemon-client";
import { finishNotificationGuidance } from "../../utils/finish-notification.js";
import { resolveCallerAgentId } from "../../utils/caller-agent.js";
import type {
  CommandOptions,
  SingleResult,
  OutputSchema,
  CommandError,
} from "../../output/index.js";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { resolvePromptInput } from "../../utils/prompt-input.js";

/** Result type for agent send command */
export interface AgentSendResult {
  agentId: string;
  status: "queued" | "sent" | "completed" | "timeout" | "permission" | "error";
  /** What the host applied to an agent's message with a running turn. */
  clientMessageId?: string;
  replayed?: true;
  activeTurnBehavior?: AgentActiveTurnBehavior;
  message: string;
  disposition?: "out_of_band" | "steered" | "turn_started" | "queued";
}

/** Schema for agent send output */
export const agentSendSchema: OutputSchema<AgentSendResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId", width: 12 },
    { header: "STATUS", field: "status", width: 12 },
    { header: "MESSAGE", field: "message", width: 40 },
  ],
};

export interface AgentSendOptions extends CommandOptions {
  exact?: boolean;
  clientMessageId?: string;
  behavior?: AgentActiveTurnBehavior;
  wait?: boolean;
  image?: string[];
  attach?: string[];
  prompt?: string;
  promptFile?: string;
  mode?: string;
  ifRunning?: AgentSendBehavior;
  notifyOnFinish?: boolean;
}

export function addSendOptions(cmd: Command): Command {
  return cmd
    .description("Send a message/task to an existing agent")
    .argument("<id>", "Agent ID, prefix, or full session ID")
    .argument("[prompt]", "The message to send")
    .option(
      "--attach <kind:value>",
      "Attach text:<text>, file:<local-path>, github-issue:<url>, github-pr:<url>, or forge-item:<json-file> (repeatable)",
      collectAttachment,
      [],
    )
    .option("--prompt <text>", "Provide the message inline as a flag")
    .option("--exact", "Bind a full Paseo agent UUID to its workspace and preserve prompt text")
    .option("--client-message-id <uuid>", "Use a caller-generated ID for reconciliation")
    .option("--prompt-file <path>", "Read the message from a UTF-8 text file (- for stdin)")
    .option("--image <path>", "Attach image(s) to the message", collectMultiple, [])
    .addOption(
      new Option(
        "--behavior <behavior>",
        "Steer (default) joins the running turn when supported and waits otherwise. Queue waits for the turn to end. Interrupt replaces it.",
      ).choices(["queue", "steer", "interrupt"]),
    )
    .option("--mode <id>", "Set the provider mode before sending the message")
    .addOption(
      new Option(
        "--if-running <behavior>",
        "When the agent is mid-turn: steer adds the message to the turn, queue runs it once the agent is idle, interrupt cancels the turn",
      ).choices(["queue", "steer", "interrupt"]),
    )
    .option(
      "--notify-on-finish",
      "Notify the calling agent when the recipient finishes (by default, only for direct children)",
    )
    .option("--no-notify-on-finish", "Do not notify the calling agent when this agent finishes")
    .option("--wait", "Wait for completion even when the caller will be notified")
    .option("--no-wait", "Return immediately without waiting for completion");
}

/**
 * Read image files and convert them to base64 data URIs
 */
export async function readImageFiles(
  imagePaths: string[],
): Promise<Array<{ data: string; mimeType: string }>> {
  return Promise.all(
    imagePaths.map(async (path) => {
      try {
        const buffer = await readFile(path);
        const ext = extname(path).toLowerCase();

        let mimeType = "image/jpeg";
        switch (ext) {
          case ".png":
            mimeType = "image/png";
            break;
          case ".jpg":
          case ".jpeg":
            mimeType = "image/jpeg";
            break;
          case ".gif":
            mimeType = "image/gif";
            break;
          case ".webp":
            mimeType = "image/webp";
            break;
          default:
            mimeType = "image/jpeg";
        }

        return { data: buffer.toString("base64"), mimeType, fileName: basename(path) };
      } catch (err) {
        if (err && typeof err === "object" && "code" in err) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw {
          code: "IMAGE_READ_ERROR",
          message: `Failed to read image file: ${path}`,
          details: message,
        } satisfies CommandError;
      }
    }),
  );
}

type SendWaitState = Awaited<
  ReturnType<Awaited<ReturnType<typeof connectToDaemon>>["waitForFinish"]>
>;

function buildSendResult(agentIdArg: string, state: SendWaitState): AgentSendResult {
  const agentId = state.final?.id ?? agentIdArg;
  if (state.status === "timeout") {
    return { agentId, status: "timeout", message: "Timed out waiting for agent to finish" };
  }
  if (state.status === "permission") {
    return { agentId, status: "permission", message: "Agent is waiting for permission" };
  }
  if (state.status === "error") {
    return {
      agentId,
      status: "error",
      message: state.error ?? "Agent finished with error",
    };
  }
  return { agentId, status: "completed", message: "Agent completed processing the message" };
}

export function buildNoWaitResult(
  agentId: string,
  receipt: AgentMessageReceipt,
  willNotify = false,
): AgentSendResult {
  const message = sendReceiptMessage(receipt);
  return {
    agentId,
    status: receipt.deliveryStatus ?? "sent",
    ...(receipt.replayed ? { replayed: true } : {}),
    ...(receipt.activeTurnBehavior ? { activeTurnBehavior: receipt.activeTurnBehavior } : {}),
    ...(receipt.disposition ? { disposition: receipt.disposition } : {}),
    message: willNotify ? `${message} ${finishNotificationGuidance}` : message,
  };
}

function sendReceiptMessage(receipt: AgentMessageReceipt): string {
  if (receipt.deliveryStatus !== "queued") return "Message sent, not waiting for completion";
  // COMPAT(agentActiveTurnBehaviors): added in v0.17.2, remove after 2027-05-22 once daemon
  // floor >= v0.17.2. Older hosts return no guidance.
  return receipt.guidance ?? "Message queued for delivery after the current turn ends";
}

async function resolveSubmissionId(options: AgentSendOptions): Promise<string> {
  if (options.clientMessageId === undefined) return randomUUID();
  const { z } = await import("zod");
  if (!z.uuid().safeParse(options.clientMessageId).success) {
    throw {
      code: "INVALID_CLIENT_MESSAGE_ID",
      message: "--client-message-id must be a UUID.",
    } satisfies CommandError;
  }
  return options.clientMessageId;
}

async function prepareSendTarget(
  client: Awaited<ReturnType<typeof connectToDaemon>>,
  agentIdArg: string,
  preparedAttachments: Awaited<ReturnType<typeof prepareAttachments>>,
  options: AgentSendOptions,
) {
  if (options.exact && !client.getLastServerInfoMessage()?.features?.workspaceBoundVerbatimPrompt) {
    throw {
      code: "UNSUPPORTED_DAEMON_FEATURE",
      message: "--exact requires a host that preserves workspace-bound prompt text.",
    } satisfies CommandError;
  }
  const target = options.exact ? await requireExactAgentId(agentIdArg) : agentIdArg;
  const exact = options.exact ? (await client.fetchAgent({ agentId: target }))?.agent : undefined;
  if (options.exact && (exact?.id !== target || !exact.workspaceId)) {
    throw {
      code: "AGENT_NOT_FOUND",
      message: "No exact Paseo agent with a workspace matched the requested ID.",
    } satisfies CommandError;
  }
  const attachments = exact
    ? await resolveAttachments(client, preparedAttachments, exact.cwd)
    : await resolveSendAttachments(client, preparedAttachments, target);
  return { target, exact, attachments };
}

export async function runSendCommand(
  agentIdArg: string,
  prompt: string | undefined,
  options: AgentSendOptions,
  _command: Command,
): Promise<SingleResult<AgentSendResult>> {
  // Validate arguments
  if (!agentIdArg || agentIdArg.trim().length === 0) {
    const error: CommandError = {
      code: "MISSING_AGENT_ID",
      message: "Agent ID is required",
      details: "Usage: paseo agent send [options] <id> [prompt]",
    };
    throw error;
  }

  const messageId = await resolveSubmissionId(options);
  const promptInput = await resolvePromptInput({
    promptArgument: prompt,
    promptOption: options.prompt,
    promptFile: options.promptFile,
  });

  const preparedAttachments = await prepareAttachments(options.attach);
  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    const { target, exact, attachments } = await prepareSendTarget(
      client,
      agentIdArg,
      preparedAttachments,
      options,
    );
    const callerAgentId = await resolveCallerAgentId(client);
    // Read image files if provided
    const images =
      options.image && options.image.length > 0 ? await readImageFiles(options.image) : undefined;

    const dispatch = await client.sendAgentMessage(target, promptInput, {
      images,
      attachments,
      sourceAgentId: callerAgentId,
      ...(exact?.workspaceId ? { expectedWorkspaceId: exact.workspaceId } : {}),
      messageId,
      activeTurnBehavior:
        options.behavior ??
        options.ifRunning ??
        (callerAgentId ? undefined : DEFAULT_AGENT_SEND_BEHAVIOR),
      sessionMode: options.mode,
      ...(options.notifyOnFinish !== undefined ? { notifyOnFinish: options.notifyOnFinish } : {}),
    });

    // Wait on and report the Paseo ID the daemon resolved, not the prefix or session ID typed.
    const agentId = dispatch.agentId;

    const willNotify = Boolean(callerAgentId && dispatch.notifyOnFinish);
    if (!(options.wait ?? !willNotify)) {
      return {
        type: "single",
        data: { ...buildNoWaitResult(agentId, dispatch, willNotify), clientMessageId: messageId },
        schema: agentSendSchema,
      };
    }

    const state = await client.waitForFinish(agentId, 600000, { messageId }); // 10 minute timeout
    return {
      type: "single",
      data: { ...dispatch, ...buildSendResult(agentId, state), clientMessageId: messageId },
      schema: agentSendSchema,
    };
  } catch (err) {
    // Re-throw CommandError as-is
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }

    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "SEND_FAILED",
      message: `Failed to send message: ${message}`,
    };
    throw error;
  } finally {
    await client.close().catch(() => {});
  }
}

export async function resolveSendAttachments(
  client: Awaited<ReturnType<typeof connectToDaemon>>,
  prepared: Awaited<ReturnType<typeof prepareAttachments>>,
  agentId: string,
) {
  if (!prepared.length) return undefined;
  if (
    prepared.every((attachment) => attachment.kind === "text" || attachment.kind === "forge-item")
  )
    return resolveAttachments(client, prepared, "");
  const target = await client.fetchAgent({ agentId });
  if (!target) throw new Error(`No agent found matching: ${agentId}`);
  return resolveAttachments(client, prepared, target.agent.cwd);
}
