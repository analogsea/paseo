import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import type {
  LocalAgentCheckpointRef,
  LocalAgentDocument,
  LocalAgentRunDocument,
  LocalAgentStore,
} from "@cursor/sdk";
import { readCursorHistory, type HistorySdk } from "./cursor-sdk-history.js";
import type { CursorForkLinks } from "./cursor-sdk-fork-store.js";
import {
  pendingCursorSummary,
  type CursorTurnJournal,
  type CursorHistoryTurn,
} from "./cursor-sdk-turn-journal.js";

const TERMINAL_RUN = new Set(["finished", "error", "cancelled", "expired"]);

export class CursorRewindError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CursorRewindError";
  }
}

export interface CursorFork {
  agentId: string;
  journal: CursorTurnJournal;
  /** Deletes the fork before anything has used it. */
  discard: () => Promise<void>;
}

interface CursorRewindTarget {
  run: LocalAgentRunDocument;
  record?: CursorHistoryTurn;
}

function runIdsOf(record: CursorHistoryTurn): string[] {
  return [
    ...new Set(
      [record.nativeRunId, ...(record.executionRunIds ?? []), ...(record.followUpIds ?? [])].filter(
        (id): id is string => Boolean(id),
      ),
    ),
  ];
}

async function readRuns(store: LocalAgentStore, agentId: string) {
  const runs: LocalAgentRunDocument[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.runs.list({ filter: { agentIds: [agentId], cursor } });
    runs.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return runs.sort((a, b) => a.turnNumber - b.turnNumber);
}

/** Finds the turn a message started, using the same projection the chat shows. */
async function resolveTarget(params: {
  sdk: HistorySdk;
  store: LocalAgentStore;
  journal: CursorTurnJournal;
  agentId: string;
  messageId: string;
  runs: LocalAgentRunDocument[];
  records: CursorHistoryTurn[];
}): Promise<CursorRewindTarget> {
  const { messageId, runs, records } = params;
  const prompted = new Set<string>();
  let found: { turnId: string; first: boolean } | undefined;
  for await (const event of readCursorHistory(
    params.sdk,
    params.store,
    params.journal,
    params.agentId,
  )) {
    if (event.type !== "timeline" || event.item.type !== "user_message" || !event.turnId) continue;
    const first = !prompted.has(event.turnId);
    prompted.add(event.turnId);
    const { item } = event;
    if (item.messageId === messageId || item.clientMessageId === messageId) {
      found = { turnId: event.turnId, first };
      break;
    }
  }
  if (!found) {
    throw new CursorRewindError("Cursor SDK could not find this message in the saved chat.");
  }
  if (!found.first) {
    throw new CursorRewindError(
      "Cursor SDK can rewind only to a message that started a turn, not to a follow-up sent during one.",
    );
  }
  const byId = new Map(runs.map((run) => [run.runId, run]));
  const record = records.find((turn) => turn.id === found.turnId);
  // A turn's first native run carries the conversation as it stood before the prompt.
  const owned = record ? runIdsOf(record).map((id) => byId.get(id)) : [byId.get(found.turnId)];
  // A recorded run with no row would make an earlier run look like the turn's start.
  const run = owned.includes(undefined)
    ? undefined
    : owned.sort((a, b) => a!.turnNumber - b!.turnNumber)[0];
  if (!run) {
    throw new CursorRewindError(
      "Cursor SDK has no saved checkpoint for this message, so the chat was left unchanged.",
    );
  }
  return { run, record };
}

interface CursorForkPlan {
  source: LocalAgentDocument;
  checkpoint: LocalAgentCheckpointRef | null;
  kept: LocalAgentRunDocument[];
  keptRecords: CursorHistoryTurn[];
  nativeHistory: Set<string>;
}

function keepRecord(
  record: CursorHistoryTurn,
  target: CursorRewindTarget,
  runs: { all: Set<string>; kept: Set<string> },
  cutoff: string,
): boolean {
  if (record === target.record) return false;
  const kept = runs.kept;
  // History shows a turn whose runs never reached the store by its journal time.
  const ids = runIdsOf(record).filter((id) => runs.all.has(id));
  if (!ids.length) return record.createdAt < cutoff;
  const before = ids.filter((id) => kept.has(id)).length;
  if (before === 0) return false;
  if (before < ids.length) {
    throw new CursorRewindError(
      "A Cursor SDK turn overlaps this message, so the chat was left unchanged.",
    );
  }
  if (!record.joined || record.ownerStopPending) {
    throw new CursorRewindError(
      "An earlier Cursor SDK turn has not finished shutting down, so the chat was left unchanged.",
    );
  }
  return true;
}

async function planCursorFork(params: ForkCursorConversationParams): Promise<CursorForkPlan> {
  const { store, journal, agentId } = params;
  const source = await store.agents.get({ agentId });
  if (!source) throw new CursorRewindError("Cursor SDK could not find the saved local agent.");
  if (source.status === "running") {
    throw new CursorRewindError("Stop the running Cursor SDK turn before rewinding.");
  }
  const runs = await readRuns(store, agentId);
  const records = await journal.read();
  const target = await resolveTarget({ ...params, runs, records });
  const kept = runs.filter((run) => run.turnNumber < target.run.turnNumber);
  const checkpoint = target.run.startCheckpointRef ?? null;
  // The first prompt after a manual summary intentionally starts without a
  // checkpoint. Its fork reuses the durable summary on the next send.
  const previous = kept.toSorted((a, b) => b.turnNumber - a.turnNumber)[0];
  const afterSummary =
    previous && records.some((record) => pendingCursorSummary([record])?.runId === previous.runId);
  if (!checkpoint && !afterSummary && kept.some((run) => run.latestCheckpointRef)) {
    throw new CursorRewindError(
      "Cursor SDK did not record a checkpoint before this message, so the chat was left unchanged.",
    );
  }
  if (checkpoint && !(await store.checkpoints.get({ agentId, blobId: checkpoint.rootBlobId }))) {
    throw new CursorRewindError(
      "Cursor SDK's checkpoint for this message is no longer stored, so the chat was left unchanged.",
    );
  }
  const active = kept.find((run) => !TERMINAL_RUN.has(run.status));
  if (active) {
    throw new CursorRewindError(
      `Cursor SDK run ${active.runId} has not finished, so the chat was left unchanged.`,
    );
  }
  const ids = {
    all: new Set(runs.map((run) => run.runId)),
    kept: new Set(kept.map((run) => run.runId)),
  };
  const cutoff = target.record?.createdAt ?? new Date(target.run.createdAt).toISOString();
  const keptRecords = records.filter((record) => keepRecord(record, target, ids, cutoff));
  return {
    source,
    checkpoint,
    kept,
    keptRecords,
    nativeHistory: await nativeHistoryRuns(params.journal, kept, keptRecords),
  };
}

/**
 * Runs whose saved events the chat's history still reads. A finished journal
 * turn with its own items replays from the journal, so its events stay behind.
 */
async function nativeHistoryRuns(
  journal: CursorTurnJournal,
  kept: LocalAgentRunDocument[],
  records: CursorHistoryTurn[],
): Promise<Set<string>> {
  const journaled = new Set<string>();
  for (const record of records) {
    if (record.recovered) continue;
    if (!record.terminal && (await journal.readItems(record.id)).length === 0) continue;
    for (const id of runIdsOf(record)) journaled.add(id);
  }
  return new Set(kept.flatMap((run) => (journaled.has(run.runId) ? [] : [run.runId])));
}

async function copyRun(
  store: LocalAgentStore,
  run: LocalAgentRunDocument,
  agentId: string,
  runId: string,
  withEvents: boolean,
): Promise<void> {
  await store.runs.create({ run: { ...run, agentId, runId } });
  if (!withEvents) return;
  const events = await store.runEvents.list({ runId: run.runId, limit: Number.MAX_SAFE_INTEGER });
  for (const event of events.items) {
    await store.runEvents.append({
      runId,
      eventType: event.eventType,
      payload: event.payload,
      payloadRef: event.payloadRef,
      idempotencyKey: event.idempotencyKey,
    });
  }
}

interface ForkCursorConversationParams {
  sdk: HistorySdk;
  /** The store as the SDK sees it, reading forks through their links. */
  store: LocalAgentStore;
  links: CursorForkLinks;
  journal: CursorTurnJournal;
  agentId: string;
  messageId: string;
  newAgentId?: string;
}

/**
 * Copies the conversation before `messageId` into a new local SDK agent. The
 * source agent, its runs, checkpoints and journal stay unchanged.
 */
export async function forkCursorConversation(
  params: ForkCursorConversationParams,
): Promise<CursorFork> {
  const { store, journal, agentId, links } = params;
  const { source, checkpoint, kept, keptRecords, nativeHistory } = await planCursorFork(params);
  const runIds = new Map(kept.map((run) => [run.runId, `run-${randomUUID()}`]));
  const remap = (id: string) => runIds.get(id) ?? id;
  const forkId = params.newAgentId ?? `agent-${randomUUID()}`;
  const forkJournal = journal.forAgent(forkId);
  const discard = async () => {
    await discardCursorFork(store, forkJournal, forkId, [...runIds.values()]);
    // The SDK rejects a delete that matches no agent row.
    if (await store.agents.get({ agentId: forkId })) {
      await store.agents.delete({ filter: { agentIds: [forkId] } });
    }
    // Unlink last so a retried discard can still reach the fork's rows.
    await links.unlink(forkId);
  };
  try {
    // The fork reads the conversation's checkpoint blobs through this link.
    await links.link(forkId, agentId);
    for (const record of keptRecords) {
      await forkJournal.copyTurnFrom(journal, record, {
        ...record,
        nativeRunId: record.nativeRunId && remap(record.nativeRunId),
        executionRunIds: record.executionRunIds?.map(remap),
        followUpIds: record.followUpIds?.map(remap),
      });
    }
    const now = Date.now();
    // SQLite requires the parent agent before any retained runs can be copied.
    await store.agents.create({
      agent: {
        ...source,
        agentId: forkId,
        status: "idle",
        activeRunId: null,
        latestCheckpoint: checkpoint,
        createdAt: now,
        updatedAt: now,
      },
    });
    for (const run of kept) {
      await copyRun(store, run, forkId, remap(run.runId), nativeHistory.has(run.runId));
    }
    // The SDK decrypts the checkpoint chain here; a broken chain fails before the chat moves.
    await params.sdk.Agent.messages.list(forkId, { runtime: "local", cwd: source.cwd, store });
  } catch (error) {
    await discard().catch(() => {});
    if (error instanceof CursorRewindError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new CursorRewindError(
      `Cursor SDK could not recover the conversation before this message, so the chat was left unchanged. ${detail}`,
      { cause: error },
    );
  }
  return { agentId: forkId, journal: forkJournal, discard };
}

async function discardCursorFork(
  store: LocalAgentStore,
  journal: CursorTurnJournal,
  forkId: string,
  runIds: string[],
): Promise<void> {
  // Each step runs even if another fails; the SDK also rejects deletes that match nothing.
  // An empty run filter would match every row in the store.
  const steps = [
    ...(runIds.length
      ? [
          () => store.runEvents.delete({ filter: { runIds } }),
          () => store.runs.delete({ filter: { runIds } }),
        ]
      : []),
    () => store.checkpoints.delete({ filter: { agentIds: [forkId] } }),
    () => rm(journal.path, { recursive: true, force: true }),
  ];
  await Promise.allSettled(steps.map((step) => step()));
}
