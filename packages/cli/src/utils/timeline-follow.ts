import type { AssistantSourceFragment } from "@getpaseo/protocol/agent-types";
import type {
  DaemonClient,
  FetchAgentTimelineCursor,
  FetchAgentTimelinePayload,
} from "@getpaseo/client/internal/daemon-client";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import {
  awaitSubscriptionReadyOrStop,
  createStopWatcher,
  isDaemonConnectionLostError,
} from "./wait-for-stop.js";
import { readTimelinePages } from "./timeline.js";

export type TimelineFollowClient = Pick<
  DaemonClient,
  "subscribeConnectionStatus" | "fetchAgentTimeline" | "subscribeAgentTimeline" | "close"
> &
  Partial<Pick<DaemonClient, "setReconnectEnabled">>;

type Cursor = Pick<FetchAgentTimelineCursor, "epoch" | "seq">;
type SubscriptionMessage = Parameters<Parameters<DaemonClient["subscribeAgentTimeline"]>[1]>[0];
type Entry = FetchAgentTimelinePayload["entries"][number];
type TimelineItem = Entry["item"];
type LifecycleEvent = Exclude<AgentStreamEventPayload, { type: "timeline" }>;

type PositionedUpdate =
  | { type: "rewind"; cursor: Cursor; retireFromSeq: number }
  | {
      type: "timeline";
      source: "live";
      cursor: Cursor;
      timestamp: string;
      turnId?: string;
      item: TimelineItem;
      sourceFragments?: AssistantSourceFragment[] | null;
    };

function updateEpoch(message: SubscriptionMessage): string | undefined {
  switch (message.type) {
    case "agent.timeline.rewind":
    case "agent.timeline.replacement":
      return message.payload.epoch;
    case "agent_stream":
      return message.payload.event.type === "timeline" ? message.payload.epoch : undefined;
    default:
      return undefined;
  }
}

// A projected row can cover disjoint positions across live updates to other rows.
function positionedUpdate(message: SubscriptionMessage): PositionedUpdate | undefined {
  if (message.type === "agent.timeline.rewind") {
    const { epoch, seq, retireFromSeq } = message.payload;
    return { type: "rewind", cursor: { epoch, seq }, retireFromSeq };
  }
  if (message.type !== "agent_stream") return;
  const { epoch, seq, timestamp, event } = message.payload;
  if (event.type !== "timeline" || epoch === undefined || seq === undefined) return;
  return {
    type: "timeline",
    source: "live",
    cursor: { epoch, seq },
    timestamp,
    turnId: event.turnId,
    item: event.item,
    ...(event.sourceFragments !== undefined ? { sourceFragments: event.sourceFragments } : {}),
  };
}

function mergeBootstrapRows(
  entries: Entry[],
  updates: PositionedUpdate[],
  epoch: string,
  emitEntry: (epoch: string, entry: Entry, source: "history") => void,
  emit: (record: PositionedUpdate) => void,
) {
  const ranges = entries.flatMap((entry) => entry.sourceSeqRanges);
  ranges.sort((left, right) => left.startSeq - right.startSeq);
  const actions = entries.map((entry) => ({
    seq: entry.seqStart,
    apply: () => emitEntry(epoch, entry, "history"),
  }));
  let rangeIndex = 0;
  let previousSeq = 0;
  for (const update of updates) {
    const { seq } = update.cursor;
    if (seq <= previousSeq) continue;
    previousSeq = seq;
    while (ranges[rangeIndex] && ranges[rangeIndex].endSeq < seq) rangeIndex++;
    if (ranges[rangeIndex]?.startSeq <= seq) continue;
    actions.push({ seq, apply: () => emit(update) });
  }
  actions.sort((left, right) => left.seq - right.seq);
  for (const action of actions) action.apply();
}

/**
 * CLI follow records are emitted as NDJSON in structured mode. History rows
 * carry a display anchor, live events carry a daemon position, and replay rows
 * upsert by (epoch, seqStart) at seqEnd. Rewind retires an interval and
 * replacement invalidates the preceding epoch. A gap terminates the stream.
 */
export type TimelineFollowRecord =
  | {
      type: "timeline";
      source: "history" | "replay" | "live";
      cursor: Cursor;
      timestamp: string;
      turnId?: string;
      item: TimelineItem;
      sourceFragments?: AssistantSourceFragment[] | null;
      seqStart?: number;
      seqEnd?: number;
      sourceSeqRanges?: Entry["sourceSeqRanges"];
    }
  | { type: "rewind"; cursor: Cursor; retireFromSeq: number }
  | { type: "replacement"; cursor: Cursor }
  | { type: "ready"; cursor: Cursor }
  | { type: "reconnected"; cursor: Cursor; replay: "projected" }
  | { type: "gap"; cursor: Cursor | null; reason: string }
  | { type: "lifecycle"; cursor: Cursor; timestamp: string; event: LifecycleEvent };

export async function followTimeline({
  client,
  agentId,
  signal,
  historyLimit,
  maxReconnects,
  acceptHistory,
  emit,
}: {
  client: TimelineFollowClient;
  agentId: string;
  signal?: AbortSignal;
  historyLimit?: number;
  maxReconnects?: number;
  acceptHistory?: (entry: Entry) => boolean;
  emit: (record: TimelineFollowRecord) => void;
}): Promise<void> {
  const watcher = createStopWatcher({ client, signal });
  let unsubscribe: (() => void) | undefined;
  let unsubscribeConnection: (() => void) | undefined;
  let cursor: Cursor | null = null;
  let projectedAhead: Entry[] = [];
  const previousEpochs = new Set<string>();
  let generation = 0;
  let disconnected = false;
  let transportConnected = false;
  let pending: SubscriptionMessage[] = [];
  let wake: (() => void) | undefined;
  let overflow = false;
  let observationFailed = false;
  let reconnects = 0;
  let endOnReconnectLimit: () => void;
  const reconnectLimitReached = new Promise<void>((resolve) => {
    endOnReconnectLimit = resolve;
  });
  let failure = "Timeline observation ended before continuity could be verified.";

  function emitEntry(epoch: string, entry: Entry, source: "history" | "replay") {
    emit({
      type: "timeline",
      source,
      cursor: { epoch, seq: source === "history" ? entry.seqStart : entry.seqEnd },
      timestamp: entry.timestamp,
      turnId: entry.turnId,
      item: entry.item,
      seqStart: entry.seqStart,
      seqEnd: entry.seqEnd,
      sourceSeqRanges: entry.sourceSeqRanges,
    });
  }

  function discardSupersededPrefix(epoch: string) {
    // A bootstrap can race across one or more replacements. The first buffered
    // position in this epoch is a boundary for earlier, superseded positions.
    const boundary = pending.findIndex((message) => updateEpoch(message) === epoch);
    if (boundary <= 0) return;
    pending = pending.filter((message, index) => {
      const oldEpoch = updateEpoch(message);
      if (index >= boundary || oldEpoch === undefined) return true;
      previousEpochs.add(oldEpoch);
      return false;
    });
  }

  async function bootstrap(source: "history" | "replay") {
    const skipHistory = source === "history" && historyLimit === 0;
    const limit = historyLimit === 0 ? 10 : historyLimit;
    const page = await readTimelinePages(
      client,
      agentId,
      undefined,
      skipHistory ? 1 : limit,
      acceptHistory,
    );
    if (watcher.isSettled()) return;
    const head = { epoch: page.epoch, seq: page.window.maxSeq };
    discardSupersededPrefix(head.epoch);
    const entries = limit === undefined ? page.entries : page.entries.slice(-limit);
    // An older page can contain a newer revision of a row anchored before the
    // snapshot's head. Remember its exact positions until delivery passes them.
    projectedAhead = skipHistory ? [] : entries.filter((entry) => entry.seqEnd > head.seq);
    const updates = pending.flatMap((message) => {
      const update = positionedUpdate(message);
      return update?.cursor.epoch === head.epoch ? [update] : [];
    });
    updates.sort((left, right) => left.cursor.seq - right.cursor.seq);

    if (source === "replay") {
      if (cursor) previousEpochs.add(cursor.epoch);
      emit({ type: "replacement", cursor: { epoch: head.epoch, seq: 0 } });
      entries.sort((left, right) => left.seqEnd - right.seqEnd);
      for (const entry of entries) emitEntry(page.epoch, entry, source);
    } else if (!skipHistory) {
      // Keep buffered positions the requested tail did not include. Positions
      // already represented by a projected row are authoritative in that row.
      mergeBootstrapRows(
        entries,
        updates.filter((update) => update.cursor.seq <= head.seq),
        head.epoch,
        emitEntry,
        emit,
      );
    }

    const firstBuffered = updates[0];
    cursor =
      skipHistory && firstBuffered
        ? { epoch: head.epoch, seq: Math.min(head.seq, firstBuffered.cursor.seq - 1) }
        : head;
  }

  function rewind(epoch: string, seq: number, retireFromSeq: number) {
    emit({ type: "rewind", cursor: { epoch, seq }, retireFromSeq });
  }

  function gap(message: string): never {
    failure = message;
    throw new Error(message);
  }

  function replayEnd(page: FetchAgentTimelinePayload, from: Cursor): number {
    const end = page.endCursor?.seq ?? from.seq;
    if (
      page.reset ||
      page.staleCursor ||
      (page.endCursor && page.endCursor.epoch !== from.epoch) ||
      end < from.seq ||
      end > page.window.maxSeq ||
      (page.hasNewer ? end === from.seq : end !== page.window.maxSeq)
    ) {
      gap("The daemon returned incomplete or invalid timeline coverage.");
    }
    return end;
  }

  async function catchUp(start: Cursor) {
    let limit = 200;
    let from = start;
    while (!watcher.isSettled()) {
      let page: FetchAgentTimelinePayload;
      try {
        page = await client.fetchAgentTimeline(agentId, {
          direction: "after",
          projection: "projected",
          cursor: from,
          limit,
        });
      } catch (error) {
        if (error instanceof Error && error.message === "Logical message too large" && limit > 1) {
          limit = Math.max(1, Math.floor(limit / 2));
          continue;
        }
        throw error;
      }

      if (watcher.isSettled()) return;
      if (page.gap) gap("The daemon no longer has the rows needed to resume this cursor.");
      if (page.epoch !== from.epoch) {
        await bootstrap("replay");
        return;
      }
      const end = replayEnd(page, from);

      // A projected row can cover disjoint source ranges extending beyond this page.
      // The page that actually covers its end will contain it again. Emit there once.
      const actions = [
        ...page.entries
          .filter(
            (entry) =>
              entry.seqEnd > from.seq &&
              entry.seqEnd <= end &&
              !projectedAhead.some(
                (prior) => prior.seqStart === entry.seqStart && prior.seqEnd >= entry.seqEnd,
              ),
          )
          .map((entry) => ({
            seq: entry.seqEnd,
            apply: () => emitEntry(page.epoch, entry, "replay"),
          })),
        ...(page.retirements ?? [])
          .filter(({ seq }) => seq > from.seq && seq <= end)
          .map(({ seq, retireFromSeq }) => ({
            seq,
            apply: () => rewind(page.epoch, seq, retireFromSeq),
          })),
      ];
      actions.sort((left, right) => left.seq - right.seq);
      for (const action of actions) action.apply();

      from = { epoch: page.epoch, seq: end };
      cursor = from;
      projectedAhead = projectedAhead.filter((entry) => entry.seqEnd > end);
      if (!page.hasNewer) return;
    }
  }

  async function applyUpdate(message: SubscriptionMessage, current: Cursor) {
    switch (message.type) {
      case "agent.timeline.error":
        return gap("The daemon stopped the timeline subscription.");
      case "agent.timeline.subscription_restored":
        await catchUp(current);
        if (!watcher.isSettled() && cursor)
          emit({ type: "reconnected", cursor, replay: "projected" });
        return;
      case "agent.timeline.replacement":
        if (message.payload.epoch !== current.epoch && !previousEpochs.has(message.payload.epoch)) {
          await catchUp(current);
        }
        return;
      case "agent_stream":
        if (message.payload.event.type !== "timeline") {
          emit({
            type: "lifecycle",
            cursor: current,
            timestamp: message.payload.timestamp,
            event: message.payload.event,
          });
          return;
        }
    }
    await applyPositionedUpdate(message, current);
  }

  async function applyPositionedUpdate(
    message: Extract<SubscriptionMessage, { type: "agent_stream" | "agent.timeline.rewind" }>,
    current: Cursor,
  ) {
    const { epoch, seq } = message.payload;
    if (epoch === undefined || seq === undefined)
      gap("The daemon sent an unpositioned timeline update.");
    if (previousEpochs.has(epoch)) return;
    if (epoch !== current.epoch || seq > current.seq + 1) await catchUp(current);
    if (watcher.isSettled() || !cursor) return;
    if (cursor.epoch !== current.epoch && epoch !== cursor.epoch) {
      previousEpochs.add(epoch);
      return;
    }
    if (previousEpochs.has(epoch) || (epoch === cursor.epoch && seq <= cursor.seq)) return;
    if (epoch !== cursor.epoch || seq !== cursor.seq + 1) {
      gap("The daemon could not reconcile a live timeline update with history.");
    }

    cursor = { epoch, seq };
    const update = positionedUpdate(message);
    if (update) emitPositionedUpdate(update);
  }

  function emitPositionedUpdate(update: PositionedUpdate) {
    const { seq } = update.cursor;
    const covered = projectedAhead.some((entry) =>
      entry.sourceSeqRanges.some((range) => range.startSeq <= seq && seq <= range.endSeq),
    );
    if (!covered || update.type === "rewind") emit(update);
    projectedAhead = projectedAhead.filter((entry) => entry.seqEnd > seq);
  }

  async function drain() {
    while (!watcher.isSettled()) {
      if (observationFailed) gap("The daemon stopped the timeline subscription.");
      if (overflow) gap("Live timeline updates arrived faster than they could be reconciled.");
      const lease = generation;
      try {
        if (!disconnected && !cursor) {
          await bootstrap("history");
          if (cursor) emit({ type: "ready", cursor });
        }
        if (watcher.isSettled()) return;
        const message = disconnected ? undefined : pending.shift();
        if (message && cursor) {
          await applyUpdate(message, cursor);
        } else if (!observationFailed && !overflow) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      } catch (error) {
        // The SDK rejects an outstanding history RPC when its transport drops.
        // Its next subscription acknowledgement drives recovery from our last cursor.
        if (isDaemonConnectionLostError(error) && generation !== lease && !watcher.isSettled())
          continue;
        throw error;
      }
    }
  }

  try {
    if (watcher.isSettled()) {
      await watcher.stopped;
      return;
    }
    unsubscribeConnection = client.subscribeConnectionStatus((state) => {
      transportConnected = state.status === "connected";
      if (state.status === "disconnected" && state.nextRetryAt) {
        if (maxReconnects !== undefined && reconnects >= maxReconnects) {
          client.setReconnectEnabled?.(false);
          endOnReconnectLimit();
          return;
        }
        reconnects++;
        generation++;
        disconnected = true;
        pending = [];
      }
    });
    const subscription = client.subscribeAgentTimeline(agentId, (message) => {
      if (message.type === "agent.timeline.subscription_restored") disconnected = false;
      if (message.type === "agent.timeline.error") {
        observationFailed = true;
      } else if (pending.length >= 4096) {
        overflow = true;
      } else {
        pending.push(message);
      }
      wake?.();
      wake = undefined;
    });
    unsubscribe = subscription;
    const stopped = Promise.race([
      watcher.stopped,
      reconnectLimitReached.then(() => gap("Timeline transport reconnect limit reached.")),
    ]);
    if (!(await awaitSubscriptionReadyOrStop(subscription.ready, stopped))) return;
    // The SDK calls the first acknowledged subscription ready even when an earlier
    // transport dropped before acknowledging it. Only subsequent acks are restores.
    if (transportConnected) disconnected = false;
    await Promise.race([drain(), stopped]);
  } catch (error) {
    emit({ type: "gap", cursor, reason: failure });
    throw error;
  } finally {
    watcher.dispose();
    wake?.();
    unsubscribeConnection?.();
    unsubscribe?.();
    await client.close().catch(() => {});
  }
}
