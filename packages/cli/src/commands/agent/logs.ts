import { Command } from "commander";
import { resolveAgentTarget } from "../../utils/agent-target.js";
import { connectToDaemon } from "../../utils/client.js";
import {
  awaitSubscriptionReadyOrStop,
  createStopWatcher,
  rethrowCommandOrDisconnectError,
} from "../../utils/wait-for-stop.js";
import type { CommandError, CommandOptions } from "../../output/index.js";
import {
  fetchLiveTimelineHistory,
  fetchProjectedTimelineItems,
  LIVE_HISTORY_FETCH_TIMEOUT_MS,
} from "../../utils/timeline.js";
import type {
  DaemonClient,
  FetchAgentTimelineCursor,
  FetchAgentTimelinePayload,
} from "@getpaseo/client/internal/daemon-client";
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
    .option("--filter <type>", "Filter by event type (tools, text, errors, permissions)")
    .option("--since <time>", "Show logs since timestamp")
    .option("--json", "Output lossless timeline entries and page cursors as JSON")
    .option("--full", "Print complete timeline entries as JSON, including tool details")
    .option("--limit <n>", "Fetch at most n timeline rows (0 means all)")
    .option("--before <epoch:seq>", "Fetch rows before a page cursor (default limit 200)")
    .option("--search <query>", "Find conversation text; returns matching locations")
    .option("--cursor <seq>", "Continue search at its nextCursor");
}

export interface AgentLogsOptions extends CommandOptions {
  follow?: boolean;
  tail?: string;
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

export type FollowLogsClient = Pick<
  DaemonClient,
  "subscribeConnectionStatus" | "fetchAgentTimeline" | "subscribeAgentTimeline" | "close"
>;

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

function validateTimelinePage(
  page: FetchAgentTimelinePayload,
  cursor?: FetchAgentTimelineCursor,
): void {
  const start = page.startCursor;
  if (
    (page.hasOlder && !start) ||
    (start &&
      (start.epoch !== page.epoch ||
        !Number.isSafeInteger(start.seq) ||
        start.seq <= 0 ||
        (page.entries[0] !== undefined && start.seq > page.entries[0].seqStart) ||
        (cursor && start.seq >= cursor.seq)))
  ) {
    throw new Error("Invalid timeline cursor while reading history.");
  }
}

export async function fetchOneShotTimelineItems(
  client: Pick<DaemonClient, "fetchAgentTimeline">,
  agentId: string,
  sinceTimestampMs: number | undefined,
  tailCount: number | undefined,
): Promise<AgentTimelineItem[]> {
  const page = await readTimelinePages(client, agentId, sinceTimestampMs, tailCount);
  return page.entries.map((entry) => entry.item);
}

async function readTimelinePages(
  client: Pick<DaemonClient, "fetchAgentTimeline">,
  agentId: string,
  sinceTimestampMs: number | undefined,
  tailCount: number | undefined,
) {
  if (tailCount === 0) return { agentId, entries: [], startCursor: null, endCursor: null };
  const pages: FetchAgentTimelinePayload[] = [];
  let cursor: FetchAgentTimelineCursor | undefined;
  let epoch: string | undefined;
  let count = 0;
  let pageLimit = 200;
  for (;;) {
    const limit = Math.min(pageLimit, tailCount === undefined ? pageLimit : tailCount - count);
    let page: FetchAgentTimelinePayload;
    try {
      page = await client.fetchAgentTimeline(agentId, {
        direction: cursor ? "before" : "tail",
        ...(cursor ? { cursor } : {}),
        limit,
        projection: "projected",
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "Logical message too large") throw error;
      if (limit === 1)
        throw new Error("A timeline page exceeds the transport size limit even at limit 1.", {
          cause: error,
        });
      pageLimit = Math.max(1, Math.floor(limit / 2));
      continue;
    }
    if (
      page.reset ||
      page.staleCursor ||
      page.gap ||
      (epoch !== undefined && page.epoch !== epoch)
    ) {
      throw new Error("Timeline changed while reading history; retry the command.");
    }
    epoch = page.epoch;
    validateTimelinePage(page, cursor);
    const entries = page.entries.filter(
      (entry) => sinceTimestampMs === undefined || Date.parse(entry.timestamp) >= sinceTimestampMs,
    );
    pages.push({ ...page, entries });
    count += entries.length;
    if (!page.hasOlder || (tailCount !== undefined && count >= tailCount)) break;
    cursor = page.startCursor ?? undefined;
  }
  const newest = pages[0];
  const oldest = pages[pages.length - 1];
  pages.reverse();
  return {
    ...newest,
    startCursor: oldest.startCursor,
    hasOlder: oldest.hasOlder,
    ...(pages.some((page) => page.retirements)
      ? { retirements: pages.flatMap((page) => page.retirements ?? []) }
      : {}),
    entries: pages.flatMap((page) => page.entries),
  };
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

/** Follow mode with `--json`: one JSON timeline item per line (NDJSON). */
export function createFollowJsonWriter(
  filter?: string,
  write: (chunk: string) => void = (chunk) => void process.stdout.write(chunk),
): FollowTranscriptWriter {
  return {
    push(item) {
      if (matchesFilter(item, filter)) {
        write(`${JSON.stringify(item)}\n`);
      }
    },
    end() {},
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
  const detailed = json || options.full;
  if (options.follow && (detailed || options.limit !== undefined || cursor)) {
    throw {
      code: "INVALID_ARGUMENT",
      message: "--follow cannot combine with --json, --full, --limit or --before.",
    };
  }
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
  if (searchCursor !== undefined && options.search === undefined) {
    throw { code: "INVALID_ARGUMENT", message: "--cursor requires --search." };
  }
  return { limit: limit ?? (cursor ? 200 : 0), cursor, searchCursor, tail, json };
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
  if (pageOptions.json) console.log(JSON.stringify({ ...page, entries }));
  else if (options.full) console.log(JSON.stringify({ ...page, entries }, null, 2));
  else console.log(formatAgentActivityTranscript(entries.map((entry) => entry.item)));
}

function requestsTimelinePage(options: AgentLogsOptions): boolean {
  return Boolean(options.full || options.limit !== undefined || options.before !== undefined);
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
    let fetchTailCount = tailCount;
    if (
      tailCount !== 0 &&
      (!usesJsonOutput(options) || options.filter || sinceTimestampMs !== undefined)
    ) {
      fetchTailCount = undefined;
    }
    const page = await readTimelinePages(client, resolvedId, sinceTimestampMs, fetchTailCount);
    await client.close();
    const entries = page.entries.filter((entry) => matchesFilter(entry.item, options.filter));
    if (usesJsonOutput(options)) {
      console.log(
        JSON.stringify({ ...page, entries: tailCount ? entries.slice(-tailCount) : entries }),
      );
      return;
    }
    const timelineItems = entries.map((entry) => entry.item);

    // Use curateAgentActivity to format the transcript
    if (tailCount === 0) {
      return;
    }

    const transcript = formatAgentActivityTranscript(timelineItems, tailCount);
    console.log(transcript);
  } catch (err) {
    await client.close().catch(() => {});
    rethrowCommandOrDisconnectError(err);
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
  // Observe shutdown before history writes can encounter a closed reader.
  // Keep an early stop resolved while subscription setup is in flight.
  const stopWatcher = createStopWatcher({ signal, client });
  const { stopped } = stopWatcher;
  let unsubscribe: (() => void) | undefined;
  const json = usesJsonOutput(options);
  let finishTranscript: (() => void) | undefined;
  try {
    if (stopWatcher.isSettled()) {
      await stopped;
      return;
    }

    const DEFAULT_FOLLOW_TAIL = 10;
    const tailCount = parseTailCount(options.tail) ?? DEFAULT_FOLLOW_TAIL;

    // First, get existing timeline.
    const history = await fetchLiveTimelineHistory(
      {
        client,
        agentId,
        timeoutMs: LIVE_HISTORY_FETCH_TIMEOUT_MS,
        sinceTimestampMs,
      },
      stopped,
    );
    if (history === null) return;
    let existingItems = history;
    // Apply filter to existing items
    if (options.filter) {
      existingItems = existingItems.filter((item) => matchesFilter(item, options.filter));
    }

    const writer = json
      ? createFollowJsonWriter(options.filter)
      : createFollowTranscriptWriter(undefined, options.filter, {
          items: existingItems,
          tailCount,
        });
    finishTranscript = writer.end;

    if (json) {
      for (const item of selectTailItems(existingItems, tailCount)) {
        console.log(JSON.stringify(item));
      }
    }

    // Subscribe to new events
    const tailLabel =
      tailCount === 0 ? "no history" : `last ${tailCount} entr${tailCount === 1 ? "y" : "ies"}`;

    // Keep stdout parseable in JSON mode: one timeline item per line, notices on stderr.
    const notice = json ? console.error : console.log;

    const subscription = client.subscribeAgentTimeline(agentId, (message) => {
      if (message.type === "agent.timeline.replacement") {
        writer.end();
        notice("\n[Timeline replaced; earlier output is no longer current]");
        return;
      }
      if (message.type === "agent.timeline.rewind") {
        writer.end();
        notice("\n[Conversation rewound; output since the rewound message is no longer current]");
        return;
      }

      if (message.type === "agent.timeline.error") {
        writer.end();
        console.error(`Timeline observation stopped: ${message.payload.error}`);
        return;
      }
      if (message.type === "agent.timeline.subscription_restored") {
        writer.end();
        notice("\n[Reconnected; live output resumed. Events may have been missed.]");
        return;
      }
      if (message.payload.event.type === "timeline") {
        const matchesSince =
          sinceTimestampMs === undefined ||
          Date.parse(message.payload.timestamp) >= sinceTimestampMs;
        if (!matchesSince) {
          return;
        }
        const item = message.payload.event.item;
        writer.push(item, message.payload.event.turnId);
      } else if (
        message.payload.event.type === "turn_completed" ||
        message.payload.event.type === "turn_failed" ||
        message.payload.event.type === "turn_canceled"
      ) {
        writer.end();
      }
    });

    unsubscribe = subscription;
    const ready = await awaitSubscriptionReadyOrStop(subscription.ready, stopped);
    if (!ready) return;
    notice(`\n--- Following logs (${tailLabel}; Ctrl+C to stop) ---\n`);

    await stopped;
  } finally {
    stopWatcher.dispose();
    finishTranscript?.();
    unsubscribe?.();
    await client.close().catch(() => {});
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
