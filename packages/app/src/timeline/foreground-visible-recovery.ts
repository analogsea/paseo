import type {
  DaemonClient,
  FetchAgentTimelinePayload,
} from "@getpaseo/client/internal/daemon-client";
import { isUnreconciledLocalUserMessage, type StreamItem } from "@/types/stream";
import type { AgentTimelineCursorState } from "@/stores/session-store";
import { processTimelineResponse } from "./session-stream-reducers";

export const VISIBLE_RECOVERY_ENABLED = process.env.EXPO_PUBLIC_VISIBLE_TIMELINE_RECOVERY === "1";
// Give the ordinary freshness ACK a head start while leaving time for the local dial and read.
export const VISIBLE_RECOVERY_DELAY_MS = 240;
// This bounds logical work from foreground. The browser owns the physical close handshake.
export const VISIBLE_RECOVERY_FOREGROUND_BUDGET_MS = 460;

interface Cursor {
  epoch: string;
  seq: number;
}

export interface VisibleRecoveryProjection {
  serverId: string;
  agentId: string;
  tail: StreamItem[];
  baseTail: StreamItem[];
  baseEndSeq: number;
  endSeq: number;
}

function isLocalSubmission(row: StreamItem): boolean {
  return (
    (row.kind === "user_message" && isUnreconciledLocalUserMessage(row)) ||
    (row.kind === "provider_switch" && Boolean(row.pendingClientMessageId) && !row.timelineCursor)
  );
}

function agreesWithProjection(row: StreamItem, projected: StreamItem): boolean {
  const position = row.timelineCursor;
  const checkpoint = projected.timelineCursor;
  if (
    !position ||
    !checkpoint ||
    position.epoch !== checkpoint.epoch ||
    position.anchorSeq !== checkpoint.anchorSeq ||
    position.seq > checkpoint.seq
  )
    return false;
  if (row.kind === "user_message" && projected.kind === "user_message") {
    return (
      position.seq === checkpoint.seq &&
      row.text === projected.text &&
      row.messageId === projected.messageId
    );
  }
  if (row.kind === "assistant_message" && projected.kind === "assistant_message") {
    return (
      row.turnId === projected.turnId &&
      (position.seq === checkpoint.seq
        ? row.text === projected.text
        : projected.text.startsWith(row.text))
    );
  }
  return false;
}

/** While the ordinary prefix agrees, render the already verified suffix once, followed by drafts. */
export function readVisibleRecoveryDisplay(
  projection: VisibleRecoveryProjection,
  ordinaryTail: StreamItem[],
  ordinaryHead: StreamItem[],
): { tail: StreamItem[]; head: StreamItem[] } | undefined {
  const { baseTail, tail } = projection;
  if (
    ordinaryTail.length < baseTail.length ||
    (ordinaryTail !== baseTail && baseTail.some((row, index) => row !== ordinaryTail[index]))
  )
    return undefined;
  const suffix = tail.slice(baseTail.length);
  const tailLocal = [];
  const headLocal = [];
  for (const row of ordinaryTail.slice(baseTail.length)) {
    if (isLocalSubmission(row)) tailLocal.push(row);
    else if (!suffix.some((projected) => agreesWithProjection(row, projected))) return undefined;
  }
  for (const row of ordinaryHead) {
    if (isLocalSubmission(row)) headLocal.push(row);
    else if (!suffix.some((projected) => agreesWithProjection(row, projected))) return undefined;
  }
  return { tail: tailLocal.length ? [...tail, ...tailLocal] : tail, head: headLocal };
}

function isCompleteCompactDelta(page: FetchAgentTimelinePayload): boolean {
  return (
    page.visibleRecovery?.kind === "delta" &&
    page.visibleRecovery.status === "idle" &&
    page.direction === "after" &&
    page.projection === "projected" &&
    page.error === null &&
    !page.hasNewer &&
    !page.reset &&
    !page.staleCursor &&
    !page.gap &&
    !page.mergeWindow &&
    !page.retirements?.length &&
    page.entries.length > 0 &&
    page.entries.every(({ item }) => {
      if (item.type === "user_message") {
        return !item.images?.length && !item.attachments?.length && !item.cursorSkills?.length;
      }
      // Defer media and embedded rich content to the ordinary transcript.
      return (
        item.type === "assistant_message" &&
        !item.providerImages?.length &&
        !/!\[|<|`{3}|~{3}/.test(item.text)
      );
    })
  );
}

function coversRequestedSuffix(
  page: FetchAgentTimelinePayload,
  base: AgentTimelineCursorState,
  end: Cursor,
): boolean {
  if (
    page.epoch !== base.epoch ||
    page.startCursor?.epoch !== base.epoch ||
    page.startCursor.seq !== base.endSeq + 1 ||
    end.epoch !== base.epoch ||
    end.seq <= base.endSeq ||
    end.seq - base.endSeq > 16 ||
    page.window.maxSeq !== end.seq
  )
    return false;

  // Older codecs may omit unknown rows while preserving the bounding cursors.
  let next = base.endSeq + 1;
  for (const entry of page.entries) {
    if (entry.seqStart !== next || !entry.sourceSeqRanges.length) return false;
    for (const range of entry.sourceSeqRanges) {
      if (range.startSeq !== next || range.endSeq < next) return false;
      next = range.endSeq + 1;
    }
    if (next !== entry.seqEnd + 1) return false;
  }
  return next === end.seq + 1;
}

export function projectVisibleRecovery(
  target: {
    serverId: string;
    agentId: string;
    base: AgentTimelineCursorState;
    tail: StreamItem[];
  },
  page: FetchAgentTimelinePayload,
): VisibleRecoveryProjection | undefined {
  const { base } = target;
  const end = page.endCursor;
  if (
    !end ||
    page.agentId !== target.agentId ||
    !isCompleteCompactDelta(page) ||
    !coversRequestedSuffix(page, base, end)
  )
    return undefined;
  const result = processTimelineResponse({
    payload: page,
    currentTail: target.tail,
    currentHead: [],
    currentCursor: base,
    isInitializing: false,
    hasActiveInitDeferred: false,
    initRequestDirection: "tail",
    sendingClientMessageIds: [],
  });
  if (
    result.commit !== "apply" ||
    result.replaced ||
    result.head.length > 0 ||
    result.tail.length <= target.tail.length ||
    target.tail.some((row, index) => row !== result.tail[index]) ||
    result.sideEffects.some(({ type }) => type === "catch_up") ||
    result.cursor?.epoch !== base.epoch ||
    result.cursor.endSeq !== end.seq
  ) {
    return undefined;
  }
  return {
    serverId: target.serverId,
    agentId: target.agentId,
    tail: result.tail,
    baseTail: target.tail,
    baseEndSeq: base.endSeq,
    endSeq: end.seq,
  };
}

export interface VisibleRecoveryTarget {
  serverId: string;
  agentId: string;
  base: AgentTimelineCursorState;
  tail: StreamItem[];
  sourceId: string;
  isCurrent(projection: VisibleRecoveryProjection | undefined): boolean;
  ordinaryOwed(): boolean;
  canDial(): boolean;
  canRead(): boolean;
  subscribe(listener: () => void): () => void;
  flushOrdinaryStream(): void;
  open(
    timeoutMs: number,
    expiresAt: number,
  ):
    | Pick<
        DaemonClient,
        "connect" | "close" | "getLastServerInfoMessage" | "fetchVisibleAgentRecovery"
      >
    | undefined;
}

function matchesReadOnlyPeer(
  peer: ReturnType<DaemonClient["getLastServerInfoMessage"]>,
  target: VisibleRecoveryTarget,
): boolean {
  return (
    peer?.serverId === target.serverId &&
    peer.sourceId === target.sourceId &&
    peer.desktopManaged === false &&
    peer.passwordConfigured === false &&
    peer.localCredentialAuth === false &&
    peer.features?.visibleTimelineRecovery === true &&
    peer.permissions?.length === 1 &&
    peer.permissions[0] === "workspace.read"
  );
}

export class ForegroundVisibleRecovery {
  private visible: boolean | undefined;
  private cancel: (() => void) | undefined;
  private projection: VisibleRecoveryProjection | undefined;
  private readonly listeners = new Set<() => void>();

  readonly getSnapshot = () => this.projection;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  cancelForPaneChange(): void {
    this.cancel?.();
  }

  setVisible(
    visible: boolean,
    selectTarget: () => VisibleRecoveryTarget | undefined,
    foregroundAt = performance.now(),
  ): void {
    if (this.visible === visible) return;
    const wasHidden = this.visible === false;
    this.visible = visible;
    this.cancel?.();
    if (!visible || !wasHidden) return;
    const target = selectTarget();
    if (target) this.begin(target, foregroundAt);
  }

  private publish(projection: VisibleRecoveryProjection | undefined): void {
    if (this.projection === projection) return;
    this.projection = projection;
    for (const listener of this.listeners) listener();
  }

  private begin(target: VisibleRecoveryTarget, foregroundAt: number): void {
    const expires = foregroundAt + VISIBLE_RECOVERY_FOREGROUND_BUDGET_MS;
    let active = true;
    let started = false;
    let sawOwed = false;
    let client: ReturnType<VisibleRecoveryTarget["open"]>;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let dial: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;

    const closeRead = () => {
      clearTimeout(deadline);
      const closing = client;
      client = undefined;
      void closing?.close().catch(() => {});
    };
    const stop = () => {
      if (!active) return;
      active = false;
      this.cancel = undefined;
      clearTimeout(dial);
      closeRead();
      unsubscribe?.();
      this.publish(undefined);
    };
    const check = () => {
      const owed = target.ordinaryOwed();
      sawOwed ||= owed;
      if (
        !target.isCurrent(this.projection) ||
        (client && !target.canRead()) ||
        (!owed && (started || sawOwed))
      )
        stop();
    };
    const run = async (cursor: Cursor) => {
      started = true;
      target.flushOrdinaryStream();
      check();
      if (!active || !target.canDial() || !target.canRead()) {
        stop();
        return;
      }
      const remaining = expires - performance.now();
      if (remaining <= 0) {
        stop();
        return;
      }
      const attempt = target.open(Math.ceil(remaining), expires);
      if (!attempt) {
        stop();
        return;
      }
      client = attempt;
      deadline = setTimeout(stop, Math.max(0, expires - performance.now()));
      try {
        await attempt.connect();
        check();
        if (!active || !target.canRead() || performance.now() >= expires) return;
        if (!matchesReadOnlyPeer(attempt.getLastServerInfoMessage(), target)) return;
        const page = await attempt.fetchVisibleAgentRecovery(
          target.agentId,
          cursor,
          Math.max(1, expires - performance.now()),
        );
        target.flushOrdinaryStream();
        check();
        if (
          !active ||
          !target.canRead() ||
          !page ||
          performance.now() >= expires ||
          !matchesReadOnlyPeer(attempt.getLastServerInfoMessage(), target)
        )
          return;
        // The panel can paint this suffix while the primary keeps its own cursor and readiness.
        const projection = projectVisibleRecovery(target, page);
        if (projection && performance.now() < expires) this.publish(projection);
      } finally {
        if (active && this.projection) closeRead();
        else stop();
      }
    };

    this.cancel = stop;
    unsubscribe = target.subscribe(check);
    dial = setTimeout(
      () => {
        void run({ epoch: target.base.epoch, seq: target.base.endSeq }).catch(stop);
      },
      Math.max(0, foregroundAt + VISIBLE_RECOVERY_DELAY_MS - performance.now()),
    );
  }
}
