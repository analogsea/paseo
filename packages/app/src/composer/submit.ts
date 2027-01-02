import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { i18n } from "@/i18n/i18next";
import { generateMessageId } from "@/types/stream";
import type { ComposerSendAttempt } from "./actions";
import type { DraftSendAttempt } from "./draft/send-attempt";
import { resolveImmediateTurnBehavior, type SendBehavior } from "./input/state";

export type AgentInputSubmitResult = "noop" | "queued" | "submitted" | "failed";

interface ComposerSendRoute {
  behavior: SendBehavior;
  preference: SendBehavior;
  isDefault: boolean;
}

export interface ComposerSendRetry {
  current: {
    key: string;
    restoredRevision: number | null;
    attempt: ComposerSendAttempt;
    route: ComposerSendRoute;
    client?: object;
  } | null;
}

interface DeliveryInput<TAttachment> {
  message: string;
  attachments: TAttachment[];
  attempt?: ComposerSendAttempt;
}

function collectManagedAttachmentIds(attachments: readonly unknown[]): string[] {
  const ids: string[] = [];
  for (const attachment of attachments) {
    if (typeof attachment !== "object" || attachment === null || !("kind" in attachment)) {
      continue;
    }
    if (
      attachment.kind === "image" &&
      "metadata" in attachment &&
      typeof attachment.metadata === "object" &&
      attachment.metadata !== null &&
      "id" in attachment.metadata &&
      typeof attachment.metadata.id === "string"
    ) {
      ids.push(attachment.metadata.id);
      continue;
    }
    if (
      attachment.kind === "browser_element" &&
      "attachment" in attachment &&
      typeof attachment.attachment === "object" &&
      attachment.attachment !== null &&
      "screenshot" in attachment.attachment &&
      typeof attachment.attachment.screenshot === "object" &&
      attachment.attachment.screenshot !== null &&
      "id" in attachment.attachment.screenshot &&
      typeof attachment.attachment.screenshot.id === "string"
    ) {
      ids.push(attachment.attachment.screenshot.id);
    }
  }
  return ids;
}

export interface AgentInputSubmitActionInput<TAttachment> {
  message: string;
  attachments: TAttachment[];
  hasExternalContent?: boolean;
  allowEmptySubmit?: boolean;
  submitBehavior?: "clear" | "preserve-and-lock";
  forceSend?: boolean;
  isAgentRunning: boolean;
  canSubmit: boolean;
  retry?: {
    slot: ComposerSendRetry;
    scope: string | null;
    preference: SendBehavior;
    defaultQueues: boolean;
    client?: object;
    expectedWorkspaceId?: string;
    supportsReceipts?: boolean;
  };
  durable?: {
    previous: DraftSendAttempt | null;
    replaceMessageId?: string;
    checkpoint: (attempt: ComposerSendAttempt) => NonNullable<ComposerSendAttempt["checkpoint"]>;
    isCurrent: () => boolean;
    isDraftCurrent: () => boolean;
    canClear: () => Promise<boolean>;
    onUnconfirmed: (attempt: DraftSendAttempt) => void;
  };
  /** Resolves once the host has the message in its queue. */
  queueMessage: (input: DeliveryInput<TAttachment>) => Promise<void>;
  submitMessage: (input: DeliveryInput<TAttachment>) => Promise<void>;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  setUserInput: (text: string) => void;
  setAttachments: (attachments: TAttachment[]) => void;
  getDraftRevision: () => number;
  setSendError: (message: string | null) => void;
  setIsProcessing: (isProcessing: boolean) => void;
  onSubmitError?: (error: unknown) => void;
  failedToSendMessage?: string;
}

function retriesOriginalRoute(
  original: ComposerSendRoute,
  next: ComposerSendRoute,
  isAgentRunning: boolean,
): boolean {
  // Changing the selected behavior creates a new intent. A default action can
  // change automatically as turns settle, begin, or wait for approval.
  return (
    original.behavior === next.behavior ||
    (original.preference === next.preference &&
      next.isDefault &&
      (original.isDefault || !isAgentRunning))
  );
}

function matchesOriginalSend<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  previous: NonNullable<ComposerSendRetry["current"]>,
  key: string,
  route: ComposerSendRoute,
): boolean {
  return (
    input.retry?.supportsReceipts !== false &&
    !input.durable?.replaceMessageId &&
    previous.key === key &&
    previous.attempt.retryable !== false &&
    previous.client === input.retry?.client &&
    previous.attempt.expectedWorkspaceId === input.retry?.expectedWorkspaceId &&
    previous.restoredRevision === input.getDraftRevision() &&
    retriesOriginalRoute(previous.route, route, input.isAgentRunning)
  );
}

function beginSendAttempt<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  message: string,
  shouldClearOnSubmit: boolean,
): {
  queued: boolean;
  attempt?: ComposerSendAttempt;
  blocked?: boolean;
  finish?: (restored: boolean) => void;
} {
  const queued = input.isAgentRunning && !input.forceSend;
  if (!input.retry) return { queued };

  const { slot, scope, preference, defaultQueues, client, expectedWorkspaceId } = input.retry;
  const previous = slot.current;
  if (!shouldClearOnSubmit || scope === null) {
    slot.current = null;
    return { queued };
  }

  const key = JSON.stringify([scope, message, input.attachments]);
  const route: ComposerSendRoute = {
    behavior: queued ? "queue" : resolveImmediateTurnBehavior(preference),
    preference,
    isDefault: queued === (input.isAgentRunning && defaultQueues),
  };
  const sameIntent = previous && matchesOriginalSend(input, previous, key, route);
  const unresolved = input.durable?.previous;
  if (
    unresolved &&
    !input.durable?.replaceMessageId &&
    (!sameIntent || previous.attempt.messageId !== unresolved.messageId)
  ) {
    input.durable?.onUnconfirmed(unresolved);
    return { queued, blocked: true };
  }
  const actualRoute = sameIntent ? previous.route.behavior : route.behavior;
  const attempt: ComposerSendAttempt = {
    ...(sameIntent ? previous.attempt : { messageId: generateMessageId() }),
    activeTurnBehavior: actualRoute,
    expectedWorkspaceId,
  };
  if (input.durable) attempt.checkpoint = input.durable.checkpoint(attempt);
  const record: NonNullable<ComposerSendRetry["current"]> = {
    key,
    restoredRevision: null,
    attempt,
    route: { ...route, behavior: actualRoute },
    client,
  };
  slot.current = record;
  return {
    queued: record.route.behavior === "queue",
    attempt: record.attempt,
    finish: (restored) => {
      if (slot.current !== record) return;
      if (restored && record.attempt.preparedImages) {
        record.restoredRevision = input.getDraftRevision();
      } else {
        slot.current = null;
      }
    },
  };
}

function reportFailedDelivery<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  error: unknown,
  message: string,
  submittedRevision: number | null,
): boolean {
  input.onSubmitError?.(error);
  const stillOwnsDraft = input.durable
    ? input.durable.isCurrent()
    : submittedRevision !== null && input.getDraftRevision() === submittedRevision;
  if (!input.durable && stillOwnsDraft) {
    input.setUserInput(message);
    input.setAttachments(input.attachments);
  }
  if (!input.durable || stillOwnsDraft) {
    input.setSendError(
      error instanceof Error
        ? error.message
        : (input.failedToSendMessage ?? i18n.t("composer.errors.failedToSend")),
    );
  }
  return stillOwnsDraft;
}

export async function submitAgentInput<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
): Promise<AgentInputSubmitResult> {
  const trimmedMessage = input.message.trim();
  const attachments = input.attachments;
  const shouldClearOnSubmit = input.submitBehavior !== "preserve-and-lock";

  if (
    !trimmedMessage &&
    attachments.length === 0 &&
    !input.hasExternalContent &&
    !input.allowEmptySubmit
  ) {
    return "noop";
  }

  if (!input.canSubmit) {
    return "noop";
  }

  const delivery = beginSendAttempt(input, trimmedMessage, shouldClearOnSubmit);
  if (delivery.blocked) return "noop";
  let restored = false;

  // Retain local attachment files before clearing the draft so scheduled GC cannot
  // delete them while delivery is in flight (especially queued sends that add no
  // timeline row) or before a failed send restores them to the composer.
  const releaseAttachments = collectManagedAttachmentIds(attachments).map((id) =>
    retainAttachmentForGarbageCollection(id),
  );

  try {
    // Clear immediately so the submitted timeline row and composer state stay in sync.
    if (shouldClearOnSubmit && !input.durable) {
      input.setUserInput("");
      input.setAttachments([]);
    }
    const submittedRevision = shouldClearOnSubmit ? input.getDraftRevision() : null;
    input.setSendError(null);
    input.setIsProcessing(true);

    try {
      const deliver = delivery.queued ? input.queueMessage : input.submitMessage;
      await deliver({
        message: trimmedMessage,
        attachments,
        ...(delivery.attempt && { attempt: delivery.attempt }),
      });
      const clear = input.durable
        ? (await input.durable.canClear()) && input.durable.isDraftCurrent()
        : !shouldClearOnSubmit || input.getDraftRevision() === submittedRevision;
      if (clear) {
        input.clearDraft("sent");
      }
      input.setIsProcessing(false);
      return delivery.queued ? "queued" : "submitted";
    } catch (error) {
      restored = reportFailedDelivery(input, error, trimmedMessage, submittedRevision);
      input.setIsProcessing(false);
      return "failed";
    }
  } finally {
    releaseAttachments.forEach((release) => release());
    delivery.finish?.(restored);
  }
}
