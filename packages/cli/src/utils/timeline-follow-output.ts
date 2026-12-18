import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { TimelineFollowRecord } from "./timeline-follow.js";

type TimelineRecord = Extract<TimelineFollowRecord, { type: "timeline" }>;
type Lifecycle = Extract<TimelineFollowRecord, { type: "lifecycle" }>["event"];
type Notice = Exclude<TimelineFollowRecord, { type: "timeline" | "lifecycle" }>;

function publicToolDetail(detail: Extract<AgentTimelineItem, { type: "tool_call" }>["detail"]) {
  if (detail.type === "unknown") return { type: detail.type };
  if (detail.type === "sub_agent") {
    const { type, subAgentType, description } = detail;
    return { type, subAgentType, description };
  }
  return detail;
}

export function publicItem(item: AgentTimelineItem, full: boolean) {
  switch (item.type) {
    case "tool_call": {
      const { type, name, callId, status, detail, agentMessage, mcp } = item;
      return {
        type,
        name,
        callId,
        status,
        detail: full ? publicToolDetail(detail) : undefined,
        agentMessage,
        mcp,
      };
    }
    case "user_message": {
      const { type, text, messageId, clientMessageId, providerMessageId, images, attachments } =
        item;
      return {
        type,
        text,
        messageId: providerMessageId ?? (messageId !== clientMessageId ? messageId : undefined),
        clientMessageId,
        attachments,
        cursorSkills: item.cursorSkills,
        images: images?.map(({ id, fileName, mimeType, size }) => ({
          id,
          fileName,
          mimeType,
          size,
        })),
      };
    }
    case "plugin": {
      const { type, id, pluginId, kind, version } = item;
      return { type, id, pluginId, kind, version };
    }
    case "provider_switch": {
      const { type, fromProvider, toProvider, fromModel, toModel } = item;
      return { type, fromProvider, toProvider, fromModel, toModel };
    }
    default:
      return item;
  }
}

function publicLifecycle(event: Lifecycle) {
  const { provider } = event;
  switch (event.type) {
    case "turn_started":
    case "turn_completed":
    case "turn_canceled":
    case "turn_failed":
      return { type: event.type, provider, turnId: event.turnId };
    case "permission_requested": {
      const { id, name, kind } = event.request;
      return { type: event.type, provider, requestId: id, name, kind };
    }
    case "permission_resolved":
      return {
        type: event.type,
        provider,
        requestId: event.requestId,
        behavior: event.resolution.behavior,
      };
    case "attention_required":
      return { type: event.type, provider, reason: event.reason };
    case "thread_started":
      return null;
  }
}

function noticeText(record: Notice): string {
  switch (record.type) {
    case "ready":
      return "";
    case "rewind":
      return "\n[Conversation rewound; output since the rewound message is no longer current]";
    case "replacement":
      return "\n[Timeline replaced; earlier output is no longer current]";
    case "reconnected":
      return "\n[Reconnected; timeline recovered. Transient events may have been missed.]";
    case "gap":
      return `\n[Timeline gap: ${record.reason}]`;
  }
}

const MAX_TEXT_PREFIX = 256 * 1024;

function isText(
  item: AgentTimelineItem,
): item is Extract<AgentTimelineItem, { type: "assistant_message" | "reasoning" }> {
  return item.type === "assistant_message" || item.type === "reasoning";
}

function isIdentifiedAssistant(item: AgentTimelineItem): boolean {
  return item.type === "assistant_message" && item.messageId !== undefined;
}

function continuesLiveText(
  previous: TimelineRecord,
  record: TimelineRecord,
  steered: boolean,
): boolean {
  if (
    record.source !== "live" ||
    previous.turnId !== record.turnId ||
    previous.cursor.epoch !== record.cursor.epoch ||
    previous.item.type !== record.item.type ||
    (steered && !isIdentifiedAssistant(record.item))
  )
    return false;
  return (
    record.item.type !== "assistant_message" ||
    record.item.messageId === undefined ||
    (previous.item.type === "assistant_message" &&
      previous.item.messageId === record.item.messageId)
  );
}

/**
 * NDJSON describes canonical row revisions and live events explicitly.
 * For terminal output, append only the unseen suffix of the active text row.
 */
export function createTimelineFollowOutput({
  agentId,
  structured,
  full = false,
  accept = () => true,
  acceptLifecycle = () => true,
  printItem,
  printLifecycle,
  notice,
}: {
  agentId: string;
  structured: boolean;
  full?: boolean;
  accept?: (item: AgentTimelineItem, timestamp: string) => boolean;
  acceptLifecycle?: (type: Lifecycle["type"], timestamp: string) => boolean;
  printItem: (item: AgentTimelineItem, turnId?: string, source?: TimelineRecord["source"]) => void;
  printLifecycle: (event: Lifecycle) => void;
  notice: (record: Notice, text: string) => void;
}): (record: TimelineFollowRecord) => void {
  let active:
    | {
        record: TimelineRecord;
        firstSeq: number;
        prefix: string | null;
        steered: boolean;
      }
    | undefined;

  if (structured) {
    return (record) => {
      if (record.type === "lifecycle") {
        const event = publicLifecycle(record.event);
        if (event && acceptLifecycle(event.type, record.timestamp)) {
          console.log(
            JSON.stringify({
              ...event,
              agentId,
              cursor: record.cursor,
              timestamp: record.timestamp,
            }),
          );
        }
      } else if (record.type !== "timeline") {
        console.log(JSON.stringify({ agentId, ...record }));
      } else if (accept(record.item, record.timestamp)) {
        console.log(JSON.stringify({ agentId, ...record, item: publicItem(record.item, full) }));
      }
    };
  }

  function printText(record: TimelineRecord) {
    const { item, source, turnId } = record;
    if (!isText(item)) {
      if (active && item.type === "user_message" && isIdentifiedAssistant(active.record.item)) {
        active.steered = true;
      } else {
        active = undefined;
      }
      printItem(item, turnId, source);
      return;
    }

    const previous = active;
    const startsAt = record.seqStart ?? record.cursor.seq;
    const continuesLive = previous && continuesLiveText(previous.record, record, previous.steered);
    const revisesActive = source === "replay" && previous?.firstSeq === startsAt;
    const previousPrefix = revisesActive ? previous?.prefix : undefined;
    const text =
      previousPrefix != null && item.text.startsWith(previousPrefix)
        ? item.text.slice(previousPrefix.length)
        : item.text;
    let prefix: string | null = item.text;
    if (continuesLive) {
      prefix = previous.prefix === null ? null : previous.prefix + item.text;
    }
    if (text) printItem({ ...item, text }, turnId, source);
    active = {
      record,
      firstSeq: continuesLive ? previous.firstSeq : startsAt,
      prefix: prefix !== null && prefix.length <= MAX_TEXT_PREFIX ? prefix : null,
      steered: false,
    };
  }

  return (record) => {
    if (record.type === "lifecycle") {
      printLifecycle(record.event);
    } else if (record.type === "timeline") {
      printText(record);
    } else {
      notice(record, noticeText(record));
      if (record.type === "rewind" || record.type === "replacement") active = undefined;
    }
  };
}
