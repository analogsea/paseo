import type { Command } from "commander";

export function addAttachOptions(cmd: Command): Command {
  return cmd
    .description("Attach to an agent's output stream")
    .argument("<id>", "Agent ID, prefix, or full session ID")
    .option("--json", "Output timeline event summaries as NDJSON")
    .option("--full", "Output timeline events with public tool details as NDJSON");
}
import { connectToDaemon } from "../../utils/client.js";
import { resolveAgentTarget } from "../../utils/agent-target.js";
import { rethrowCommandOrDisconnectError } from "../../utils/wait-for-stop.js";
import { followTimeline, type TimelineFollowClient } from "../../utils/timeline-follow.js";
import { createTimelineFollowOutput } from "../../utils/timeline-follow-output.js";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";

export interface AgentAttachOptions {
  host?: string;
  json?: boolean;
  full?: boolean;
  format?: string;
  daemonTarget: import("../../utils/daemon-target.js").DaemonTarget;
  [key: string]: unknown;
}

/**
 * Format and print a timeline item to the terminal
 */
function printTimelineItem(item: AgentTimelineItem): void {
  switch (item.type) {
    case "assistant_message":
      // Print assistant text directly
      process.stdout.write(item.text);
      break;

    case "reasoning":
      // Print reasoning in a muted color if available
      console.log(`\n[Reasoning] ${item.text}`);
      break;

    case "tool_call": {
      const toolName = item.name;
      const status = item.status ?? "started";
      console.log(`\n[Tool: ${toolName}] ${status}`);
      break;
    }

    case "todo": {
      const completed = item.items.filter((i) => i.completed).length;
      const total = item.items.length;
      console.log(`\n[Todo] ${completed}/${total} completed`);
      break;
    }

    case "error":
      console.error(`\n[Error] ${item.message}`);
      break;

    case "user_message":
      console.log(`\n[User] ${item.text}`);
      break;

    default:
      // Unknown item type, skip
      break;
  }
}

/**
 * Format and print a stream event to the terminal
 */
function printStreamEvent(event: AgentStreamEventPayload): void {
  switch (event.type) {
    case "timeline":
      // Print the timeline item
      printTimelineItem(event.item);
      break;

    case "permission_requested":
      console.log(`\n[Permission Required] ${event.request.name}`);
      if (event.request.description) {
        console.log(`  ${event.request.description}`);
      }
      break;

    case "permission_resolved":
      console.log(`\n[Permission ${event.resolution.behavior}]`);
      break;

    case "turn_failed":
      console.error(`\n[Turn Failed] ${event.error}`);
      break;

    case "attention_required":
      console.log(`\n[Attention Required: ${event.reason}]`);
      break;

    default:
      // Other event types are internal
      break;
  }
}

export type AttachSessionClient = TimelineFollowClient;

export interface AttachSessionInput {
  client: AttachSessionClient;
  agentId: string;
  signal?: AbortSignal;
  structured?: boolean;
  full?: boolean;
}

export async function runAttachSession({
  client,
  agentId,
  signal,
  structured = false,
  full = false,
}: AttachSessionInput): Promise<void> {
  if (!structured) {
    console.log(`Fetching history for agent ${agentId.substring(0, 7)}...`);
    console.log("(Press Ctrl+C to detach)\n");
  }
  await followTimeline({
    client,
    agentId,
    signal,
    emit: createTimelineFollowOutput({
      agentId,
      structured,
      full,
      printItem: printTimelineItem,
      printLifecycle: printStreamEvent,
      notice: (record, message) => {
        console.log(
          record.type === "ready" ? `Attached to agent ${agentId.substring(0, 7)}.` : message,
        );
      },
    }),
  });
  if (!structured) console.log("\n\nDetaching from agent...");
}

/**
 * Attach to a running agent's output stream
 */
export async function runAttachCommand(
  id: string,
  options: AgentAttachOptions,
  _command: Command,
): Promise<void> {
  if (!id) {
    console.error("Error: Agent ID required");
    console.error("Usage: paseo attach <id>");
    process.exit(1);
  }

  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    const agentId = await resolveAgentTarget(client, id);
    client.setReconnectEnabled(true);
    await runAttachSession({
      client,
      agentId,
      structured: options.json === true || options.full === true || options.format === "json",
      full: options.full,
    });
  } catch (err) {
    await client.close().catch(() => {});
    rethrowCommandOrDisconnectError(err);
    throw err;
  }
}
