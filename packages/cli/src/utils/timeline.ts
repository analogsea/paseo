import type {
  DaemonClient,
  FetchAgentTimelineCursor,
  FetchAgentTimelinePayload,
} from "@getpaseo/client/internal/daemon-client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";

interface FetchProjectedTimelineItemsInput {
  client: Pick<DaemonClient, "fetchAgentTimeline">;
  agentId: string;
  timeoutMs?: number;
  sinceTimestampMs?: number;
}

export async function fetchProjectedTimelineItems(
  input: FetchProjectedTimelineItemsInput,
): Promise<AgentTimelineItem[]> {
  const timeline = await input.client.fetchAgentTimeline(input.agentId, {
    direction: "tail",
    limit: 0,
    projection: "projected",
    timeout: input.timeoutMs,
  });
  let entries = timeline.entries;
  const sinceTimestampMs = input.sinceTimestampMs;
  if (sinceTimestampMs !== undefined) {
    entries = entries.filter((entry) => Date.parse(entry.timestamp) >= sinceTimestampMs);
  }
  return entries.map((entry) => entry.item);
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

export async function readTimelinePages(
  client: Pick<DaemonClient, "fetchAgentTimeline">,
  agentId: string,
  sinceTimestampMs: number | undefined,
  tailCount: number | undefined,
  acceptEntry?: (entry: FetchAgentTimelinePayload["entries"][number]) => boolean,
) {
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
      (entry) =>
        (sinceTimestampMs === undefined || Date.parse(entry.timestamp) >= sinceTimestampMs) &&
        (!acceptEntry || acceptEntry(entry)),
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
