import { boundNotificationPreview, type NotificationPreview } from "./notification-preview.js";

const NOTIFICATION_PREVIEW_LIMIT = 220;

export type AgentAttentionReason = "finished" | "error" | "permission";

export interface AgentAttentionNotificationData {
  [key: string]: unknown;
  serverId: string;
  workspaceId?: string;
  agentId: string;
  reason: AgentAttentionReason;
  preview?: unknown;
}

export interface AgentAttentionNotificationPayload {
  title: string;
  body: string;
  data: AgentAttentionNotificationData;
}

interface BuildAgentAttentionNotificationPayloadInput {
  reason: AgentAttentionReason;
  serverId: string;
  workspaceId: string;
  agentId: string;
  agentTitle?: string | null;
  assistantMessage?: string | null;
  permissionRequest?: NotificationPermissionRequest | null;
  preview?: NotificationPreview;
}

export interface NotificationPermissionRequest {
  id: string;
  provider: string;
  name: string;
  kind: "tool" | "plan" | "question" | "mode" | "other";
  title?: string;
  description?: string;
  input?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export type AssistantTimelineItem =
  | { type: "assistant_message"; text: string }
  | { type: string; text?: string };

const normalizeNotificationText = (text: string): string => text.replace(/\s+/g, " ").trim();

const truncateNotificationText = (text: string, limit: number): string => {
  if (text.length <= limit) {
    return text;
  }
  const trimmed = text.slice(0, Math.max(0, limit - 3)).trimEnd();
  return trimmed.length > 0 ? `${trimmed}...` : text.slice(0, limit);
};

const MARKDOWN_DESTINATION = String.raw`\((?:[^()\\]|\\.)*\)`;
const LINKED_IMAGE = new RegExp(
  String.raw`\[!\[([^\]]*)\]${MARKDOWN_DESTINATION}\]${MARKDOWN_DESTINATION}`,
  "g",
);
const IMAGE = new RegExp(String.raw`!\[([^\]]*)\]${MARKDOWN_DESTINATION}`, "g");
// Private-use delimiters keep image placeholders away from the link and emphasis rules below.
const PLACEHOLDER_TOKEN = /\uE000(\d+)\uE001/g;

const stripMarkdownToText = (markdown: string): string => {
  let text = markdown.replace(/\r\n/g, "\n");

  // Strip fenced code markers but keep the code content itself.
  text = text.replace(/^\s*```[^\n]*$/gm, "");
  text = text.replace(/^\s*~~~[^\n]*$/gm, "");

  // Images, linked or not, become "[image: alt]" or "[image]"; links become their text.
  const placeholders: string[] = [];
  const toPlaceholder = (_match: string, alt: string) => {
    const label = alt.trim();
    placeholders.push(label ? `[image: ${label}]` : "[image]");
    return `\uE000${placeholders.length - 1}\uE001`;
  };
  text = text.replace(LINKED_IMAGE, toPlaceholder);
  text = text.replace(IMAGE, toPlaceholder);
  text = text.replace(/\[([^\]]+)\]\((?:[^()\\]|\\.)*\)/g, "$1");

  // Structural prefixes.
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  text = text.replace(/^\s{0,3}>+\s?/gm, "");
  text = text.replace(/^\s{0,3}(?:[*+-]|\d+\.)\s+/gm, "");
  text = text.replace(/^\s{0,3}(?:[-*_]\s*){3,}$/gm, "");

  // Inline markdown markers.
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/\*([^*\n]+)\*/g, "$1");
  // Keep underscores between word characters, even inside emphasis.
  text = text.replace(
    /(?<![\p{L}\p{N}_])_((?:[^_\n]|(?<=[\p{L}\p{N}])_+(?=[\p{L}\p{N}]))+)_(?![\p{L}\p{N}_])/gu,
    "$1",
  );
  text = text.replace(/~~([^~]+)~~/g, "$1");

  // Keep link brackets in place until emphasis inside labels has been removed.
  text = text.replace(/!\[([^\]]*)\]\((?:[^()\\]|\\.)*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\((?:[^()\\]|\\.)*\)/g, "$1");

  // Angle-bracketed URL autolinks.
  text = text.replace(/<([^>\n]+)>/g, "$1");

  return text.replace(PLACEHOLDER_TOKEN, (_match, index: string) => placeholders[Number(index)]);
};

const buildNotificationPreview = (text: string | null | undefined): string | null => {
  if (!text) {
    return null;
  }

  const normalized = normalizeNotificationText(stripMarkdownToText(text));
  if (!normalized) {
    return null;
  }

  return truncateNotificationText(normalized, NOTIFICATION_PREVIEW_LIMIT);
};

const safeStringify = (value: unknown): string | null => {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
};

// A title-less question would otherwise preview as its raw input JSON.
const findFirstQuestionText = (request: NotificationPermissionRequest): string | undefined => {
  const questions = request.kind === "question" ? request.input?.questions : undefined;
  if (!Array.isArray(questions)) {
    return undefined;
  }
  for (const item of questions) {
    const text =
      item && typeof item === "object" && "question" in item && typeof item.question === "string"
        ? item.question.trim()
        : "";
    if (text) {
      return text;
    }
  }
  return undefined;
};

const buildPermissionDetails = (
  request: NotificationPermissionRequest | null | undefined,
): string | null => {
  if (!request) {
    return null;
  }

  const title = request.title?.trim() || findFirstQuestionText(request);
  const description = request.description?.trim();
  const details: string[] = [];

  if (title) {
    details.push(title);
  } else if (description && request.input) {
    const inputPreview = safeStringify(request.input);
    if (inputPreview) {
      details.push(inputPreview);
    }
  }
  if (description && description !== title) {
    details.push(description);
  }
  if (details.length > 0) {
    return details.join(" - ");
  }

  const inputPreview = request.input ? safeStringify(request.input) : null;
  if (inputPreview) {
    return inputPreview;
  }

  const metadataPreview = request.metadata ? safeStringify(request.metadata) : null;
  if (metadataPreview) {
    return metadataPreview;
  }

  return request.name?.trim() || request.kind;
};

export function findLatestAssistantMessageFromTimeline(
  timeline: readonly AssistantTimelineItem[],
): string | null {
  // Providers may stream assistant content in consecutive chunks.
  const chunks: string[] = [];
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const item = timeline[i];
    if (item.type !== "assistant_message" || typeof item.text !== "string") {
      if (chunks.length > 0) {
        break;
      }
      continue;
    }
    chunks.push(item.text);
  }

  if (chunks.length === 0) {
    return null;
  }

  return chunks.toReversed().join("");
}

export function findLatestPermissionRequest(
  pendingPermissions: ReadonlyMap<string, NotificationPermissionRequest>,
): NotificationPermissionRequest | null {
  let latest: NotificationPermissionRequest | null = null;
  for (const request of pendingPermissions.values()) {
    latest = request;
  }
  return latest;
}

// Mirrors the app's resolveAgentLabel: placeholder titles don't identify a thread.
const resolveAgentTitle = (title: string | null | undefined): string | null => {
  const normalized = title ? normalizeNotificationText(title) : "";
  if (!normalized || normalized.toLowerCase() === "new agent") {
    return null;
  }
  return normalized;
};

// Push titles carry their reason as a prefix, because an Android push posted while the app
// isn't running reaches the app with only its title and text.
const ATTENTION_TITLE_PREFIX = { permission: "❓️ ", error: "❗️ " } as const;

export function resolveAgentAttentionTitle(
  reason: AgentAttentionReason,
  agentTitle: string | null | undefined,
): string {
  const title = resolveAgentTitle(agentTitle);
  if (reason === "permission") {
    return `${ATTENTION_TITLE_PREFIX.permission}${title ?? "Agent needs permission"}`;
  }
  if (reason === "error")
    return `${ATTENTION_TITLE_PREFIX.error}${title ?? "Agent needs attention"}`;
  return title ?? "Agent finished";
}

/** The reason a resolveAgentAttentionTitle title was written for. */
export function parseAgentAttentionTitle(title: string): AgentAttentionReason {
  if (title.startsWith(ATTENTION_TITLE_PREFIX.permission)) return "permission";
  if (title.startsWith(ATTENTION_TITLE_PREFIX.error)) return "error";
  return "finished";
}

function resolveAgentAttentionPreview(
  input: BuildAgentAttentionNotificationPayloadInput,
): string | null {
  if (input.reason === "finished") {
    return buildNotificationPreview(input.assistantMessage);
  }
  if (input.reason === "permission") {
    return buildNotificationPreview(buildPermissionDetails(input.permissionRequest));
  }
  return null;
}

function resolveAgentAttentionFallbackBody(reason: AgentAttentionReason): string {
  if (reason === "permission") return "Permission requested.";
  if (reason === "error") return "Encountered an error.";
  return "Finished working.";
}

export function buildAgentAttentionNotificationPayload(
  input: BuildAgentAttentionNotificationPayloadInput,
): AgentAttentionNotificationPayload {
  const title = resolveAgentAttentionTitle(input.reason, input.agentTitle);
  const preview = resolveAgentAttentionPreview(input);
  const body = preview ?? resolveAgentAttentionFallbackBody(input.reason);
  const snapshot: NotificationPreview | undefined =
    input.preview ??
    (input.reason === "permission" && input.permissionRequest
      ? {
          v: 1,
          kind: "permission",
          requestId: input.permissionRequest.id,
          text: body,
          truncated: true,
        }
      : undefined);

  return boundNotificationPreview(
    {
      title,
      body,
      data: {
        serverId: input.serverId,
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        reason: input.reason,
        ...(snapshot ? { preview: snapshot } : {}),
      },
    },
    3_000,
  );
}
