import { renderPromptAttachmentAsText } from "../prompt-attachments.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  AgentPromptContentBlock,
  AgentPromptInput,
  AgentTimelineItem,
} from "../agent-sdk-types.js";

const agentIdSchema = z.string().min(1);
const changeRequestSourceSchema = z.object({
  kind: z.literal("change-request-update"),
  url: z.url({ protocol: /^https?$/ }),
});
const agentMessageSourceSchema = z.object({
  kind: z.literal("agent-message"),
  agentId: agentIdSchema,
  serverId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
});
const agentNotificationSourceSchema = z.object({
  kind: z.literal("agent-notification"),
  agentId: agentIdSchema,
  serverId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  event: z.enum(["finished", "errored", "permission-required", "closed"]),
});
/** Senders a delivery names. A schedule fire is marked by the schedule module alone. */
export const agentPromptSourceSchema = z.discriminatedUnion("kind", [
  changeRequestSourceSchema,
  agentMessageSourceSchema,
  agentNotificationSourceSchema,
]);
const markedSourceSchema = z.discriminatedUnion("kind", [
  changeRequestSourceSchema,
  agentMessageSourceSchema,
  agentNotificationSourceSchema,
  z.object({ kind: z.literal("schedule") }),
]);
export type AgentPromptSource = z.infer<typeof agentPromptSourceSchema>;
type MarkedSource = z.infer<typeof markedSourceSchema>;
type AgentNotificationEvent = z.infer<typeof agentNotificationSourceSchema>["event"];

interface AgentMessage {
  id: string;
  /** Null for a person's prompt that needs a marker to keep its own row. */
  source: MarkedSource | null;
  text: string;
  verbatim?: true;
}

/** Each notification is its own tool; clients render it from the name and plain-text detail. */
const NOTIFICATION_TOOL_NAMES: Record<AgentNotificationEvent, string> = {
  finished: "agent_finished",
  errored: "agent_errored",
  "permission-required": "agent_needs_permission",
  closed: "agent_closed",
};

/**
 * A marker follows the text it describes, so the prompt's first character stays the sender's
 * (a provider reads slash commands there) and the text needs no escaping. `length` bounds the
 * text, so marker syntax inside a body can never split it.
 */
const MARKER_START = "\n\n<paseo-message ";
const MARKER_PATTERN = /^<paseo-message((?:\s+[a-z-]+="[^"<>]*")+)\/>$/;
/** A person's prompt containing this syntax gets its own marker so it replays as their text. */
const RESERVED_SYNTAX = /<paseo-(?:message|system)\b/;

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&apos;";
    }
  });
}

function unescapeXml(value: string): string | null {
  if (/[<>]|&(?!amp;|lt;|gt;|quot;|apos;)/.test(value)) return null;
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      default:
        return "'";
    }
  });
}

function markerAttributes(message: AgentMessage): Array<[string, string]> {
  const { source } = message;
  const attributes: Array<[string, string]> = [
    ["kind", source?.kind ?? "user-message"],
    ["message-id", message.id],
  ];
  if (source?.kind === "agent-message" || source?.kind === "agent-notification") {
    attributes.push(["source-agent-id", source.agentId]);
    if (source.serverId) attributes.push(["source-server-id", source.serverId]);
    if (source.title) attributes.push(["source-agent-title", source.title]);
  }
  if (source?.kind === "agent-notification") attributes.push(["event", source.event]);
  if (source?.kind === "change-request-update") attributes.push(["source-url", source.url]);
  attributes.push(["length", String(message.text.length)]);
  return attributes;
}

export function formatAgentMessage(message: AgentMessage, attachmentContext = ""): string {
  // Providers trim a user prompt when they replay history, so the body never starts with
  // whitespace; otherwise the replayed body would fall short of `length`.
  const displayText = message.verbatim ? message.text : message.text.trimStart();
  const text = [displayText, attachmentContext].filter(Boolean).join("\n\n");
  const visibleBody = message.verbatim ? text.trimStart() : text;
  const leading = text.slice(0, text.length - visibleBody.length);
  const fields = markerAttributes({ ...message, text: visibleBody });
  // Count from the first substantive character for providers that trim the user echo.
  // The encoded prefix contains whitespace only and is restored in the public row.
  if (message.verbatim) fields.push(["verbatim-prefix", Buffer.from(leading).toString("base64")]);
  if (attachmentContext)
    fields.push(["display-length", String(displayText.length - leading.length)]);
  const attributes = fields.map(([name, value]) => ` ${name}="${escapeXml(value)}"`).join("");
  return `${text}\n\n<paseo-message${attributes}/>`;
}

function parseAttributes(raw: string): Map<string, string> | null {
  const attributes = new Map<string, string>();
  for (const match of raw.matchAll(/\s+([a-z-]+)="([^"<>]*)"/g)) {
    const value = unescapeXml(match[2]);
    if (value === null || attributes.has(match[1])) return null;
    attributes.set(match[1], value);
  }
  return attributes;
}

function toMessage(attributes: Map<string, string>, text: string): AgentMessage | null {
  const id = attributes.get("message-id");
  if (!id) return null;
  if (attributes.get("kind") === "user-message") {
    if (attributes.has("source-agent-id") || attributes.has("event")) return null;
    return {
      id,
      source: null,
      text,
      ...(attributes.has("verbatim-prefix") ? { verbatim: true } : {}),
    };
  }
  const source = markedSourceSchema.safeParse({
    kind: attributes.get("kind"),
    agentId: attributes.get("source-agent-id"),
    serverId: attributes.get("source-server-id"),
    event: attributes.get("event"),
    title: attributes.get("source-agent-title"),
    url: attributes.get("source-url"),
  });
  return source.success
    ? {
        id,
        source: source.data,
        text,
        ...(attributes.has("verbatim-prefix") ? { verbatim: true } : {}),
      }
    : null;
}

/** Reads markers from the end; each one claims the `length` characters before it. */
function readVerbatimPrefix(attributes: Map<string, string>): string | null {
  const encoded = attributes.get("verbatim-prefix");
  if (encoded === undefined) return "";
  const bytes = Buffer.from(encoded, "base64");
  const prefix = bytes.toString("utf8");
  return bytes.toString("base64") === encoded && /^\s*$/u.test(prefix) ? prefix : null;
}

function readDisplayedBody(attributes: Map<string, string>, body: string): string | null {
  const length = attributes.get("display-length");
  if (length === undefined) return body;
  if (!/^\d+$/.test(length) || Number(length) > body.length) return null;
  return body.slice(0, Number(length));
}

function parseMarkedMessages(text: string): AgentMessage[] | null {
  const messages: AgentMessage[] = [];
  let rest = text.replace(/\n+$/, "");
  while (rest) {
    const markerStart = rest.lastIndexOf(MARKER_START);
    if (markerStart < 0) return null;
    const marker = MARKER_PATTERN.exec(rest.slice(markerStart + 2));
    const attributes = marker ? parseAttributes(marker[1]) : null;
    const length = attributes?.get("length");
    if (!attributes || !length || !/^\d+$/.test(length)) return null;
    const bodyStart = markerStart - Number(length);
    if (bodyStart < 0) return null;
    const body = rest.slice(bodyStart, markerStart);
    const prefix = readVerbatimPrefix(attributes);
    if (prefix === null) return null;
    const display = readDisplayedBody(attributes, body);
    if (display === null) return null;
    const message = toMessage(attributes, prefix + display);
    if (!message) return null;
    messages.unshift(message);
    rest = rest.slice(0, bodyStart);
    const hadPrefix = prefix.length > 0 && rest.endsWith(prefix);
    if (hadPrefix) rest = rest.slice(0, -prefix.length);
    // Providers replay the joined text blocks of a batch with one or two newlines between them.
    const previous = rest.replace(/\n+$/, "");
    if (previous === rest && rest && !hadPrefix) return null;
    rest = previous;
  }
  return messages.length ? messages : null;
}

// COMPAT(leadingPaseoSystemEnvelope): added in v0.18.1, remove after 2027-11-28. Provider
// transcripts written before trailing markers open with a <paseo-system> envelope.
const LEGACY_ENVELOPE = /^<paseo-system((?:\s+[a-z-]+="[^"<>]*")+)>\n([\s\S]*)\n<\/paseo-system>$/;
const LEGACY_SCHEDULE_ENVELOPE = /^<paseo-system>\n([\s\S]*)\n<\/paseo-system>$/;

function parseLegacyEnvelope(text: string): AgentMessage | null {
  const envelope = LEGACY_ENVELOPE.exec(text);
  const attributes = envelope ? parseAttributes(envelope[1]) : null;
  if (!envelope || !attributes || attributes.get("version") !== "1") return null;
  const body = unescapeXml(envelope[2]);
  if (body === null) return null;
  // #10864 sent a child's interim "ended its turn" notice with the neutral "message" event,
  // which clients showed as a message from the child.
  if (attributes.get("kind") === "agent-notification" && attributes.get("event") === "message")
    attributes.set("kind", "agent-message");
  return toMessage(attributes, body);
}

function parseLegacyEnvelopes(text: string): AgentMessage[] | null {
  const schedule = LEGACY_SCHEDULE_ENVELOPE.exec(text);
  if (schedule) {
    // Schedule bodies include the run ID, keeping identity stable across replay.
    const id = createHash("sha256").update(text).digest("hex");
    return [{ id, source: { kind: "schedule" }, text: schedule[1] }];
  }
  // Bodies are XML escaped, so a literal closing tag unambiguously ends an entry.
  const messages = text
    .split(/(?<=<\/paseo-system>)\n+(?=<paseo-system )/)
    .map(parseLegacyEnvelope);
  return messages.every((message) => message !== null) ? messages : null;
}

/** Accept only text made entirely of marked messages; prose around them stays user text. */
export function parseAgentMessages(text: string): AgentMessage[] | null {
  return parseMarkedMessages(text) ?? parseLegacyEnvelopes(text);
}

/** True when the prompt carries only finish/status notifications and no other user or agent message. */
export function isNotificationOnlyPrompt(prompt: AgentPromptInput): boolean {
  let text: string;
  if (typeof prompt === "string") {
    text = prompt;
  } else {
    if (!Array.isArray(prompt)) return false;
    const parts: string[] = [];
    for (const block of prompt) {
      if (block.type !== "text" || "mimeType" in block) return false;
      parts.push(block.text);
    }
    text = parts.join("\n");
  }
  const messages = parseAgentMessages(text);
  return (
    messages !== null &&
    messages.length > 0 &&
    messages.every((message) => message.source?.kind === "agent-notification")
  );
}

export function parseAgentMessage(text: string): AgentMessage | null {
  const messages = parseAgentMessages(text);
  return messages?.length === 1 ? messages[0]! : null;
}

function renderMessageText(block: AgentPromptContentBlock): string[] {
  if (block.type === "image" || block.type === "cursor_skill" || block.historyAttachment) return [];
  if (block.type === "text") return [block.text];
  return [renderPromptAttachmentAsText(block)];
}

export function prepareAgentMessage(
  prompt: AgentPromptInput,
  source?: AgentPromptSource,
  id?: string,
  preserveText = false,
): { prompt: AgentPromptInput; messageId?: string } {
  if (!source) {
    const submittedText =
      typeof prompt === "string"
        ? prompt
        : prompt
            .flatMap((block) =>
              block.type === "text" && !("mimeType" in block) ? [block.text] : [],
            )
            .join("\n");
    // Mark reserved syntax only when it arrived through the human send path. This provenance
    // must survive provider history, not only the accepted local row.
    if (
      !RESERVED_SYNTAX.test(submittedText) &&
      (typeof prompt === "string" ||
        !prompt.some(
          (block) =>
            block.historyAttachment ||
            (block.type === "text" && "verbatim" in block && block.verbatim),
        ))
    ) {
      return { prompt, messageId: id };
    }
  }
  return envelopeMessage(prompt, source ?? null, id, preserveText);
}

/**
 * Mark a prompt unconditionally. A person's prompt (`source` null) needs a marker only when it
 * contains marker syntax or shares a provider prompt with agent messages.
 */
export function envelopeMessage(
  prompt: AgentPromptInput,
  source: AgentPromptSource | null,
  id?: string,
  preserveText = false,
): { prompt: AgentPromptInput; messageId: string } {
  const messageId = id ?? randomUUID();
  const verbatim =
    preserveText ||
    (typeof prompt !== "string" &&
      prompt.some((block) => block.type === "text" && "verbatim" in block && block.verbatim));
  const text = typeof prompt === "string" ? prompt : prompt.flatMap(renderMessageText).join("\n\n");
  // Render textual attachments before marking, so provider replay still contains one
  // complete marked message instead of one followed by provider-rendered context.
  const marked = formatAgentMessage({
    id: messageId,
    source,
    text,
    ...(verbatim ? { verbatim: true } : {}),
  });
  return {
    messageId,
    prompt:
      typeof prompt === "string"
        ? marked
        : [
            { type: "text", text: marked, ...(verbatim ? { verbatim: true } : {}) },
            ...prompt.filter(
              (block) =>
                block.type === "image" || block.type === "cursor_skill" || block.historyAttachment,
            ),
          ],
  };
}

/** The same projection owns provider echoes, acceptance, import, and replay. */
export function projectAgentMessages(item: AgentTimelineItem): AgentTimelineItem[] {
  if (item.type !== "user_message") return [item];
  const messages = parseAgentMessages(item.text);
  if (!messages) return [item];
  return messages.map((message) => projectAgentMessage(item, message));
}

/** Associate staged blocks with the message marker that precedes them in a batch. */
export function submittedAttachments(prompt: AgentPromptInput, fallbackId: string) {
  const byMessage = new Map<string, NonNullable<AgentPromptContentBlock["historyAttachment"]>[]>();
  if (typeof prompt === "string") return byMessage;
  let messageId = fallbackId;
  for (const block of prompt) {
    if (block.type === "text") messageId = parseAgentMessage(block.text)?.id ?? messageId;
    if (!block.historyAttachment) continue;
    const attachments = byMessage.get(messageId);
    if (attachments) attachments.push(block.historyAttachment);
    else byMessage.set(messageId, [block.historyAttachment]);
  }
  return byMessage;
}

const AGENT_MESSAGE_CALL = "paseo-agent-message:";
const CHANGE_REQUEST_CALL = "paseo-change-request:";

/** The delivery ids a timeline item stands for, as the projection below names them. */
export function projectedMessageIds(item: AgentTimelineItem): string[] {
  if (item.type === "user_message")
    return [item.clientMessageId, item.messageId].filter((id) => id !== undefined);
  if (item.type !== "tool_call") return [];
  return [AGENT_MESSAGE_CALL, CHANGE_REQUEST_CALL]
    .filter((prefix) => item.callId.startsWith(prefix))
    .map((prefix) => item.callId.slice(prefix.length));
}

/**
 * The daemon decides how each delivered message reads: a person's text and peer messages are
 * messages, and everything the daemon reports is a completed plain-text tool call.
 */
function projectAgentMessage(
  item: Extract<AgentTimelineItem, { type: "user_message" }>,
  message: AgentMessage,
): AgentTimelineItem {
  const { source } = message;
  if (!source) {
    return { ...item, text: message.text, clientMessageId: message.id };
  }
  switch (source.kind) {
    case "schedule":
      return {
        type: "tool_call",
        callId: `paseo-system:${message.id}`,
        name: "heartbeat",
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: message.text, icon: "sparkles" },
      };
    case "change-request-update":
      return {
        type: "tool_call",
        callId: `${CHANGE_REQUEST_CALL}${message.id}`,
        name: "change_request_update",
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: source.url, text: message.text },
      };
    case "agent-notification":
      return {
        type: "tool_call",
        callId: `${AGENT_MESSAGE_CALL}${message.id}`,
        name: NOTIFICATION_TOOL_NAMES[source.event],
        status: "completed",
        error: null,
        detail: {
          type: "plain_text",
          label: source.title ?? source.agentId,
          text: message.text,
          icon: "bot",
        },
      };
    case "agent-message":
      return {
        type: "tool_call",
        callId: `${AGENT_MESSAGE_CALL}${message.id}`,
        // The wire has no sender on a user message, so clients render this as a "Sent by"
        // bubble. Older clients that predate the bubble expand the plain-text body.
        agentMessage: {
          event: "message",
          sender: {
            id: source.agentId,
            ...(source.serverId ? { serverId: source.serverId } : {}),
            ...(source.title ? { title: source.title } : {}),
          },
          text: message.text,
        },
        name: "agent_message",
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: message.text, icon: "bot" },
      };
  }
}

/** Mark a schedule fire so the receiving agent reads it as daemon context, not a user turn. */
export function formatSystemNotificationPrompt(body: string): string {
  return formatAgentMessage({ id: randomUUID(), source: { kind: "schedule" }, text: body });
}
