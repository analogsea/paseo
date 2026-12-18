import { Command } from "commander";
import { resolveAgentTarget } from "../../utils/agent-target.js";
import { connectToDaemon } from "../../utils/client.js";
import { rethrowCommandOrDisconnectError } from "../../utils/wait-for-stop.js";
import { followTimeline, type TimelineFollowClient } from "../../utils/timeline-follow.js";
import { createTimelineFollowOutput, publicItem } from "../../utils/timeline-follow-output.js";
import type { CommandError, CommandOptions } from "../../output/index.js";
import { fetchProjectedTimelineItems, readTimelinePages } from "../../utils/timeline.js";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  curateAgentActivity,
  curateProjectedActivityEntries,
  projectAgentActivityItems,
} from "@getpaseo/server/agent-activity";

export function addLogsOptions(cmd: Command): Command {
  return cmd
    .description("View agent activity/timeline")
    .argument("<id>", "Agent ID, prefix, or full session ID")
    .option("-f, --follow", "Follow log output (streaming)")
    .option("--tail <n>", "Show last n entries")
    .option("--all-history", "Replay all projected history before following")
    .option("--max-reconnects <n>", "Stop following after at most n transport retries")
    .option("--filter <type>", "Filter by event type (tools, text, errors, permissions)")
    .option("--since <time>", "Show logs since timestamp")
    .option(
      "--json",
      "Output timeline entries and cursors as JSON (summaries as NDJSON with --follow)",
    )
    .option(
      "--full",
      "Include tool details in JSON entries (public details as NDJSON with --follow)",
    )
    .option("--limit <n>", "Fetch at most n timeline rows (0 means all)")
    .option("--before <epoch:seq>", "Fetch rows before a page cursor (default limit 200)")
    .option("--search <query>", "Find conversation text; returns matching locations")
    .option("--cursor <seq>", "Continue search at its nextCursor");
}

export interface AgentLogsOptions extends CommandOptions {
  follow?: boolean;
  tail?: string;
  allHistory?: boolean;
  maxReconnects?: string;
  filter?: string;
  since?: string;
  full?: boolean;
  limit?: string;
  before?: string;
  search?: string;
  cursor?: string;
}

// Logs command returns void - it outputs directly to console
export type AgentLogsResult = void;

export const NO_ACTIVITY_MESSAGE = "No activity to display.";

interface FetchAgentTimelineItemsOptions {
  timeoutMs?: number;
  sinceTimestampMs?: number;
}

export type FollowLogsClient = TimelineFollowClient;

export interface FollowModeInput {
  client: FollowLogsClient;
  agentId: string;
  options: AgentLogsOptions;
  sinceTimestampMs: number | undefined;
  signal?: AbortSignal;
}

export async function fetchAgentTimelineItems(
  client: DaemonClient,
  agentId: string,
  options?: FetchAgentTimelineItemsOptions,
): Promise<AgentTimelineItem[]> {
  return fetchProjectedTimelineItems({
    client,
    agentId,
    timeoutMs: options?.timeoutMs,
    sinceTimestampMs: options?.sinceTimestampMs,
  });
}

export async function fetchOneShotTimelineItems(
  client: Pick<DaemonClient, "fetchAgentTimeline">,
  agentId: string,
  sinceTimestampMs: number | undefined,
  tailCount: number | undefined,
): Promise<AgentTimelineItem[]> {
  if (tailCount === 0) return [];
  const page = await readTimelinePages(client, agentId, sinceTimestampMs, tailCount);
  return page.entries.map((entry) => entry.item);
}

export function formatAgentActivityTranscript(
  timelineItems: AgentTimelineItem[],
  tailCount?: number,
): string {
  if (tailCount === 0) {
    return "";
  }
  return curateAgentActivity(
    timelineItems,
    tailCount !== undefined ? { maxItems: tailCount } : undefined,
  );
}

/**
 * Picks the items `--tail` keeps, the same way the transcript does: the last n
 * timeline items, before any of them are dropped from the curated view.
 */
function selectTailItems(
  timelineItems: AgentTimelineItem[],
  tailCount?: number,
): AgentTimelineItem[] {
  if (tailCount === undefined) {
    return timelineItems;
  }
  if (tailCount === 0) {
    return [];
  }
  return timelineItems.slice(-tailCount);
}

function usesJsonOutput(options: AgentLogsOptions): boolean {
  return options.json === true || options.format?.trim().toLowerCase() === "json";
}

type StreamingTextType = "assistant_message" | "reasoning";

const THOUGHT_PREFIX = "[Thought] ";

interface PendingStreamingText {
  type: StreamingTextType;
  turnId: string | undefined;
  messageId: string | undefined;
  buffer: string;
  emitted: boolean;
}

export interface FollowTranscriptWriter {
  push(item: AgentTimelineItem, turnId?: string): void;
  end(): void;
}

interface FollowTranscriptHistory {
  items: readonly AgentTimelineItem[];
  tailCount: number;
}

function lastNonWhitespaceIndex(text: string): number {
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (!/\s/.test(text[index])) {
      return index;
    }
  }
  return -1;
}

/**
 * Follow mode receives one streaming fragment per event, while the one-shot
 * transcript sees the whole timeline and merges consecutive assistant and
 * reasoning fragments with exact concatenation (`projectTimelineRows`). Printing
 * each fragment on its own line splits words at fragment boundaries and
 * reprints the reasoning prefix, so a chain of fragments is written as one
 * stream instead: text goes out as it arrives, and only the trailing whitespace
 * is held back so the message ends trimmed the way the transcript does.
 */
export function createFollowTranscriptWriter(
  write: (chunk: string) => void = (chunk) => void process.stdout.write(chunk),
  filter?: string,
  history?: FollowTranscriptHistory,
): FollowTranscriptWriter {
  let historyItems: AgentTimelineItem[] = [];
  // Limit the transcript after projection, so deduplication remembers the tool rows it printed.
  if (history && history.tailCount > 0) {
    const projected = projectAgentActivityItems(history.items);
    historyItems = selectTailItems(projected, history.tailCount);
  }
  const historyTranscript = curateProjectedActivityEntries(historyItems)
    .map((entry) => entry.text)
    .join("\n");
  if (historyTranscript && historyTranscript !== NO_ACTIVITY_MESSAGE) {
    write(`${historyTranscript}\n`);
  }

  const toolRows = new Map<string, string>();
  for (const item of historyItems) {
    if (item.type === "tool_call") {
      toolRows.set(item.callId, formatAgentActivityTranscript([item]));
    }
  }
  let pending: PendingStreamingText | null = null;

  const emit = (chain: PendingStreamingText, text: string): void => {
    if (!chain.emitted) {
      chain.emitted = true;
      if (chain.type === "reasoning") {
        write(THOUGHT_PREFIX);
      }
    }
    write(text);
  };

  const flushContent = (chain: PendingStreamingText): void => {
    if (!chain.emitted) {
      chain.buffer = chain.buffer.replace(/^\s+/, "");
    }
    const lastContent = lastNonWhitespaceIndex(chain.buffer);
    if (lastContent < 0) {
      return;
    }
    emit(chain, chain.buffer.slice(0, lastContent + 1));
    chain.buffer = chain.buffer.slice(lastContent + 1);
  };

  const closePending = (): void => {
    const chain = pending;
    pending = null;
    if (!chain) {
      return;
    }
    const tail = chain.emitted ? chain.buffer.trimEnd() : chain.buffer.trim();
    if (tail) {
      emit(chain, tail);
    }
    if (chain.emitted) {
      write("\n");
    }
  };

  const continuesChain = (item: AgentTimelineItem, turnId: string | undefined): boolean => {
    if (!pending || pending.type !== item.type || pending.turnId !== turnId) {
      return false;
    }
    if (item.type !== "assistant_message") {
      return true;
    }
    return item.messageId === undefined || item.messageId === pending.messageId;
  };

  const startChain = (
    item: Extract<AgentTimelineItem, { type: StreamingTextType }>,
    turnId: string | undefined,
  ): PendingStreamingText => {
    closePending();
    const chain: PendingStreamingText = {
      type: item.type,
      turnId,
      messageId: item.type === "assistant_message" ? item.messageId : undefined,
      buffer: "",
      emitted: false,
    };
    pending = chain;
    return chain;
  };

  return {
    push(item, turnId) {
      if (!matchesFilter(item, filter)) {
        closePending();
        return;
      }
      if (item.type === "assistant_message" || item.type === "reasoning") {
        const chain = continuesChain(item, turnId) && pending ? pending : startChain(item, turnId);
        chain.buffer += item.text;
        flushContent(chain);
        return;
      }
      closePending();
      const transcript = formatAgentActivityTranscript([item]);
      if (transcript && transcript !== NO_ACTIVITY_MESSAGE) {
        if (item.type === "tool_call") {
          if (toolRows.get(item.callId) === transcript) return;
          toolRows.set(item.callId, transcript);
        }
        write(`${transcript}\n`);
      }
    },
    end() {
      toolRows.clear();
      closePending();
    },
  };
}

function parseTailCount(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    return undefined;
  }
  return parsed;
}

function parseSinceTimestamp(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const timestampMs = Date.parse(raw);
  if (Number.isNaN(timestampMs)) {
    throw {
      code: "INVALID_TIMESTAMP",
      message: `Invalid --since value: ${raw}`,
      details: "Use a timestamp such as 2026-01-01T00:00:00Z.",
    } satisfies CommandError;
  }
  return timestampMs;
}

/**
 * Check if a timeline item matches the filter type
 */
function matchesFilter(item: AgentTimelineItem, filter?: string): boolean {
  if (!filter) return true;

  const filterLower = filter.toLowerCase();
  const type = item.type.toLowerCase();

  switch (filterLower) {
    case "tools":
      return type === "tool_call";
    case "text":
      return type === "user_message" || type === "assistant_message" || type === "reasoning";
    case "errors":
      return type === "error";
    case "permissions":
      // Permissions might be in tool_call status or a separate event type
      return type.includes("permission");
    default:
      // If filter doesn't match predefined types, match against the actual type
      return type.includes(filterLower);
  }
}

function validateFollowOptions(
  options: AgentLogsOptions,
  maxReconnects: number | undefined,
  tail: number | undefined,
) {
  if ((options.allHistory || maxReconnects !== undefined) && !options.follow) {
    throw {
      code: "INVALID_ARGUMENT",
      message: "--all-history and --max-reconnects require --follow.",
    };
  }
  if (options.allHistory && tail !== undefined) {
    throw { code: "INVALID_ARGUMENT", message: "--all-history cannot combine with --tail." };
  }
}

function validateSearchOptions(options: AgentLogsOptions, hasSearchCursor: boolean) {
  const searchModifiers = [
    options.before,
    options.limit,
    options.tail,
    options.since,
    options.filter,
  ];
  if (
    options.search !== undefined &&
    (options.follow || options.full || searchModifiers.some((value) => value !== undefined))
  ) {
    throw { code: "INVALID_ARGUMENT", message: "--search only combines with --json and --cursor." };
  }
  if (options.search !== undefined && !options.search.trim()) {
    throw { code: "INVALID_ARGUMENT", message: "--search must not be blank." };
  }
  if (hasSearchCursor && options.search === undefined) {
    throw { code: "INVALID_ARGUMENT", message: "--cursor requires --search." };
  }
}

export function parseTimelineOptions(options: AgentLogsOptions) {
  const integer = (value: string | undefined, flag: string): number | undefined => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed)) {
      throw { code: "INVALID_ARGUMENT", message: `${flag} must be a nonnegative safe integer.` };
    }
    return parsed;
  };
  const limit = integer(options.limit, "--limit");
  const searchCursor = integer(options.cursor, "--cursor");
  const tail = integer(options.tail, "--tail");
  const maxReconnects = integer(options.maxReconnects, "--max-reconnects");
  validateFollowOptions(options, maxReconnects, tail);
  let cursor: { epoch: string; seq: number } | undefined;
  if (options.before !== undefined) {
    const split = options.before.lastIndexOf(":");
    const epoch = options.before.slice(0, split);
    const seq = integer(options.before.slice(split + 1), "--before sequence");
    if (split < 1 || seq === undefined) {
      throw { code: "INVALID_ARGUMENT", message: "--before requires epoch:seq." };
    }
    cursor = { epoch, seq };
  }
  const json = options.json === true || options.format === "json";
  if (options.follow && (options.limit !== undefined || cursor)) {
    throw {
      code: "INVALID_ARGUMENT",
      message: "--follow cannot combine with --limit or --before.",
    };
  }
  validateSearchOptions(options, searchCursor !== undefined);
  return { limit: limit ?? (cursor ? 200 : 0), cursor, searchCursor, tail, json };
}

function publicTimelineEntry<T extends { item: AgentTimelineItem }>(entry: T) {
  if (entry.item.type !== "user_message") return entry;
  return { ...entry, item: publicItem(entry.item, true) };
}

async function printTimelinePage(
  client: DaemonClient,
  resolvedId: string,
  options: AgentLogsOptions,
  pageOptions: ReturnType<typeof parseTimelineOptions>,
  sinceTimestampMs: number | undefined,
): Promise<void> {
  const page = await client.fetchAgentTimeline(resolvedId, {
    direction: pageOptions.cursor ? "before" : "tail",
    cursor: pageOptions.cursor,
    limit: pageOptions.limit,
    wholeTurns: false,
    projection: "projected",
  });
  let entries = page.entries.filter((entry) => matchesFilter(entry.item, options.filter));
  if (sinceTimestampMs !== undefined)
    entries = entries.filter((entry) => Date.parse(entry.timestamp) >= sinceTimestampMs);
  if (pageOptions.tail !== undefined)
    entries = pageOptions.tail === 0 ? [] : entries.slice(-pageOptions.tail);
  await client.close();
  const publicPage = { ...page, entries: entries.map(publicTimelineEntry) };
  if (pageOptions.json) console.log(JSON.stringify(publicPage));
  else if (options.full) console.log(JSON.stringify(publicPage, null, 2));
  else console.log(formatAgentActivityTranscript(entries.map((entry) => entry.item)));
}

function requestsTimelinePage(options: AgentLogsOptions): boolean {
  return (
    !options.follow &&
    Boolean(options.full || options.limit !== undefined || options.before !== undefined)
  );
}

export async function runLogsCommand(
  id: string,
  options: AgentLogsOptions,
  _command: Command,
): Promise<AgentLogsResult> {
  if (!id) {
    console.error("Error: Agent ID required");
    console.error("Usage: paseo agent logs <id>");
    process.exit(1);
  }

  const sinceTimestampMs = parseSinceTimestamp(options.since);
  const pageOptions = parseTimelineOptions(options);
  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    const resolvedId = await resolveAgentTarget(client, id);

    if (options.search !== undefined) {
      const result = await client.searchAgentTimeline({
        agentId: resolvedId,
        query: options.search,
        cursor: pageOptions.searchCursor,
      });
      await client.close();
      console.log(pageOptions.json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
      return;
    }
    if (requestsTimelinePage(options)) {
      await printTimelinePage(client, resolvedId, options, pageOptions, sinceTimestampMs);
      return;
    }

    // For follow mode, we stream events continuously
    if (options.follow) {
      client.setReconnectEnabled(
        options.maxReconnects === undefined || Number(options.maxReconnects) > 0,
      );
      await runFollowMode({
        client,
        agentId: resolvedId,
        options,
        sinceTimestampMs,
      });
      return;
    }

    // Filtered output must inspect every page: timestamps can be non-monotonic,
    // and text curation can merge entries after applying a filter.
    const tailCount = parseTailCount(options.tail);
    if (tailCount === 0) {
      await client.close();
      if (usesJsonOutput(options)) {
        console.log(
          JSON.stringify({ agentId: resolvedId, entries: [], startCursor: null, endCursor: null }),
        );
      }
      return;
    }
    let fetchTailCount = tailCount;
    if (!usesJsonOutput(options) || options.filter || sinceTimestampMs !== undefined) {
      fetchTailCount = undefined;
    }
    const page = await readTimelinePages(client, resolvedId, sinceTimestampMs, fetchTailCount);
    await client.close();
    const entries = page.entries.filter((entry) => matchesFilter(entry.item, options.filter));
    if (usesJsonOutput(options)) {
      console.log(
        JSON.stringify({
          ...page,
          entries: (tailCount ? entries.slice(-tailCount) : entries).map(publicTimelineEntry),
        }),
      );
      return;
    }
    const timelineItems = entries.map((entry) => entry.item);

    // Use curateAgentActivity to format the transcript
    const transcript = formatAgentActivityTranscript(timelineItems, tailCount);
    console.log(transcript);
  } catch (err) {
    await client.close().catch(() => {});
    rethrowCommandOrDisconnectError(err);
    if (options.follow) throw err;
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: Failed to get logs: ${message}`);
    process.exit(1);
  }
}

/**
 * Follow mode: stream logs in real-time until interrupted
 */
export async function runFollowMode({
  client,
  agentId,
  options,
  sinceTimestampMs,
  signal,
}: FollowModeInput): Promise<void> {
  const tailCount = parseTailCount(options.tail) ?? 10;
  let tailLabel =
    tailCount === 0 ? "no history" : `last ${tailCount} entr${tailCount === 1 ? "y" : "ies"}`;
  if (options.allHistory) tailLabel = "all history";
  const structured = usesJsonOutput(options) || options.full === true;
  let transcript: FollowTranscriptWriter | undefined;
  const history: AgentTimelineItem[] = [];
  let ready = false;
  const since = (timestamp: string) =>
    sinceTimestampMs === undefined || Date.parse(timestamp) >= sinceTimestampMs;
  const emit = createTimelineFollowOutput({
    agentId,
    structured,
    full: options.full,
    accept: (item, timestamp) => matchesFilter(item, options.filter) && since(timestamp),
    acceptLifecycle: (type, timestamp) =>
      since(timestamp) &&
      (!options.filter || (options.filter === "permissions" && type.startsWith("permission_"))),
    printItem: (item, turnId) => {
      if (!ready) history.push(item);
      else transcript?.push(item, turnId);
    },
    printLifecycle: (event) => {
      if (
        event.type === "turn_completed" ||
        event.type === "turn_failed" ||
        event.type === "turn_canceled"
      ) {
        transcript?.end();
      }
    },
    notice: (record, message) => {
      if (record.type === "ready") {
        ready = true;
        transcript = createFollowTranscriptWriter(undefined, options.filter, {
          items: history,
          tailCount: history.length,
        });
        history.length = 0;
      } else {
        transcript?.end();
      }
      console.log(
        record.type === "ready"
          ? `\n--- Following logs (${tailLabel}; Ctrl+C to stop) ---\n`
          : message,
      );
    },
  });
  try {
    await followTimeline({
      client,
      agentId,
      signal,
      historyLimit: options.allHistory ? undefined : tailCount,
      maxReconnects:
        options.maxReconnects === undefined ? undefined : Number(options.maxReconnects),
      acceptHistory: (entry) => matchesFilter(entry.item, options.filter) && since(entry.timestamp),
      emit: (record) => {
        if (record.type !== "timeline" || structured || since(record.timestamp)) emit(record);
      },
    });
  } finally {
    transcript?.end();
  }
}

export async function runPromptsCommand(id: string, options: CommandOptions): Promise<void> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const agentId = await resolveAgentTarget(client, id);
    const result = await client.listAgentTimelinePrompts(agentId);
    const json = options.json === true || options.format === "json";
    console.log(JSON.stringify(result, null, json ? undefined : 2));
  } finally {
    await client.close();
  }
}
