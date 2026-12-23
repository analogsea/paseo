import {
  hasHeldMessages,
  holdMessage,
  type HeldDispatchResult,
  type HeldMessageOutcome,
} from "./held-messages.js";
import {
  prepareAgentMessage,
  type AgentMessageDelivery,
  type AgentPromptSource,
} from "./agent-messages/index.js";
import type { DirectSendResult } from "./agent-messages/delivery.js";
import type { Logger } from "pino";

import type { UploadedImage } from "@getpaseo/protocol/agent-types";
import type { ActiveTurnBehavior, AgentAttachment } from "@getpaseo/protocol/messages";
import type { AgentPromptInput, AgentRunOptions } from "./agent-sdk-types.js";
import type { AgentManager, AgentPromptSubmissionOptions, ManagedAgent } from "./agent-manager.js";
import {
  MessageWorkspaceMismatchError,
  type MessageWorkspaceBinding,
} from "./message-workspace-binding.js";
import { ForegroundPromptStart } from "./agent-run-state.js";
import type { AgentStorage } from "./agent-storage.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import { isStaleProviderSessionError } from "./stale-provider-session-error.js";

export type AgentUnarchiveController = Pick<AgentManager, "notifyAgentState" | "unarchiveSnapshot">;

export type AgentRunController = Pick<
  AgentManager,
  | "getAgent"
  | "tryRunOutOfBand"
  | "hasInFlightRun"
  | "reloadStalePluginSession"
  | "replaceAgentRun"
  | "steerOrDeferBehindActiveTurn"
  | "streamAgent"
  | "subscribe"
  | "waitForAgentRunStart"
> & {
  reloadAgentSession(agentId: string): Promise<unknown>;
};

export class AgentTurnBusyError extends Error {
  constructor(
    message: string,
    readonly turnId?: string,
  ) {
    super(message);
  }
}

/** The turn a steer targeted ended or changed before the provider took the steer. */
export class AgentTurnChangedError extends Error {}

/** The provider took a queued prompt and then refused to start a turn with it. */
export class AgentTurnStartRejectedError extends Error {}

export interface StartAgentRunOptions {
  beforeCursorSteer?: () => Promise<void>;
  workspaceBinding?: MessageWorkspaceBinding;
  idleOnly?: boolean;
  /** Skip plugin-reload lifecycle checks when caller already holds the agent lifecycle lock. */
  skipPluginReload?: boolean;
  holdIfBusy?: boolean;
  admit?: () => boolean;
  /** Called after selecting the run, before consuming its events. */
  onDispatch?: (
    disposition: PromptDispatchDisposition | "queued" | "deferred",
    held?: Promise<HeldMessageOutcome>,
  ) => void;
  replaceRunning?: boolean;
  activeTurnBehavior?: import("@getpaseo/protocol/messages").AgentSendBehavior;
  runOptions?: AgentRunOptions;
  /** Daemon timeline metadata for uploaded image attachments; never forwarded to providers. */
  uploadedImages?: readonly UploadedImage[];
  /** Per-message uploaded images for multi-row queued batches so images never leak across rows. */
  uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>;
  /** Publish canonical prompt before turn_started and gate start settlement on prompt publication. */
  publishPromptBeforeTurnStart?: boolean;
  /** Ask the provider to deny permissions blocking this steer. */
  clearPendingPermissions?: boolean;
  /** Exclusive switch reservation token handed off from `switchAgentProvider` into `streamAgent`. */
  switchReservationToken?: string;
}

function toSubmissionOptions(
  runOptions: AgentRunOptions | undefined,
  uploadedImages: readonly UploadedImage[] | undefined,
  uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>,
  publishPromptBeforeTurnStart?: boolean,
  workspaceBinding?: MessageWorkspaceBinding,
): AgentPromptSubmissionOptions | undefined {
  const hasImages = Boolean(uploadedImages && uploadedImages.length > 0);
  const hasPerMessageImages = Boolean(
    uploadedImagesByMessageId && uploadedImagesByMessageId.size > 0,
  );
  if (!hasImages && !hasPerMessageImages && !publishPromptBeforeTurnStart && !workspaceBinding) {
    return runOptions;
  }
  return {
    ...runOptions,
    ...(workspaceBinding ? { workspaceBinding } : {}),
    ...(hasImages ? { uploadedImages } : {}),
    ...(hasPerMessageImages ? { uploadedImagesByMessageId } : {}),
    ...(publishPromptBeforeTurnStart ? { publishPromptBeforeTurnStart: true } : {}),
  };
}

export type PromptDispatchDisposition = "out_of_band" | "steered" | "turn_started";

/** A dispatched prompt. A started turn carries its sender's start outcome. */
export type PromptDispatchResult =
  | { disposition: "turn_started"; started: Promise<void> }
  | { disposition: Exclude<PromptDispatchDisposition, "turn_started"> };

type RunResult =
  | PromptDispatchResult
  | {
      disposition: "deferred" | "queued";
      held: Promise<HeldMessageOutcome>;
      withdrawHeld(): boolean;
    };
type SteerDispatch =
  | { kind: "steered" }
  /** No turn to steer into, so start one. Background work alone is not a turn to interrupt. */
  | { kind: "start" }
  | { kind: "defer"; turnId: string };

async function steerActiveRun(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  options: StartAgentRunOptions | undefined,
): Promise<SteerDispatch | null> {
  if (options?.activeTurnBehavior !== "steer") {
    return null;
  }
  const submissionOptions = toSubmissionOptions(
    options.runOptions,
    options.uploadedImages,
    options.uploadedImagesByMessageId,
    options.publishPromptBeforeTurnStart,
    options.workspaceBinding,
  );
  const steerOptions =
    submissionOptions ||
    options.beforeCursorSteer ||
    options.clearPendingPermissions ||
    options.replaceRunning === false
      ? {
          ...submissionOptions,
          ...(options.beforeCursorSteer ? { beforeCursorSteer: options.beforeCursorSteer } : {}),
          ...(options.clearPendingPermissions ? { clearPendingPermissions: true } : {}),
          ...(options.replaceRunning === false ? { allowReplace: false } : {}),
        }
      : undefined;
  const result = await agentManager.steerOrDeferBehindActiveTurn(agentId, prompt, steerOptions);
  if (result.status === "steered") {
    return { kind: "steered" };
  }
  if (result.status === "busy") {
    return { kind: "defer", turnId: result.turnId };
  }
  return { kind: "start" };
}

async function startOrReplaceRun(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  options: StartAgentRunOptions | undefined,
  promptStart: ForegroundPromptStart,
): Promise<{
  iterator: AsyncGenerator<import("./agent-sdk-types.js").AgentStreamEvent>;
  replaced: boolean;
}> {
  const submissionOptions = toSubmissionOptions(
    options?.runOptions,
    options?.uploadedImages,
    options?.uploadedImagesByMessageId,
    options?.publishPromptBeforeTurnStart,
    options?.workspaceBinding,
  );
  const replaced = Boolean(options?.replaceRunning && agentManager.hasInFlightRun(agentId));
  const iterator = replaced
    ? await agentManager.replaceAgentRun(agentId, prompt, submissionOptions, promptStart)
    : agentManager.streamAgent(agentId, prompt, submissionOptions, promptStart);
  return { iterator, replaced };
}

async function drainAgentRunIterator(
  iterator: AsyncGenerator<import("./agent-sdk-types.js").AgentStreamEvent>,
): Promise<void> {
  for await (const _ of iterator) {
    // Events are broadcast via AgentManager subscribers.
  }
}

async function startAgentRunWithPluginRecovery(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options: StartAgentRunOptions | undefined,
  promptStart: ForegroundPromptStart,
): Promise<RunResult> {
  if (options?.skipPluginReload) {
    return await dispatchWithStartRetry(
      agentManager,
      agentId,
      prompt,
      logger,
      options,
      promptStart,
    );
  }
  try {
    await agentManager.reloadStalePluginSession(agentId);
    return await dispatchWithStartRetry(
      agentManager,
      agentId,
      prompt,
      logger,
      options,
      promptStart,
    );
  } catch (error) {
    if (!isStaleProviderSessionError(error)) throw error;
    logger.info({ agentId, err: error }, "Provider session went stale; reopening from persistence");
    // The live session belongs to a retired plugin runtime. Reload swaps in a
    // fresh session on the current runtime while preserving history and labels.
    await agentManager.reloadAgentSession(agentId);
    return await dispatchWithStartRetry(
      agentManager,
      agentId,
      prompt,
      logger,
      options,
      promptStart,
    );
  }
}

export function startAgentRun(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options: StartAgentRunOptions & { idleOnly: true; activeTurnBehavior?: never },
): Promise<PromptDispatchResult>;
export function startAgentRun(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options?: StartAgentRunOptions,
): Promise<RunResult>;
export async function startAgentRun(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options?: StartAgentRunOptions,
): Promise<RunResult> {
  const snapshot = agentManager.getAgent(agentId);
  logger.trace(
    {
      agentId,
      provider: snapshot?.provider,
      providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
      turnId: snapshot?.activeForegroundTurnId ?? undefined,
      promptType: typeof prompt === "string" ? "string" : "structured",
      hasRunOptions: Boolean(options?.runOptions),
      replaceRunning: Boolean(options?.replaceRunning),
    },
    "agent.session.start_stream.request",
  );
  // Out-of-band commands (e.g. /goal pause) must run WITHOUT canceling an
  // in-flight turn — replaceAgentRun would interrupt the running turn. The
  // intercept lives at this layer so it covers every prompt entrypoint.
  const admit = options?.admit;
  const admitCommand = admit
    ? () => {
        if (!admit()) throw new Error("Queued agent message was withdrawn");
      }
    : undefined;
  if (
    await agentManager.tryRunOutOfBand(
      agentId,
      prompt,
      toSubmissionOptions(
        options?.runOptions,
        options?.uploadedImages,
        undefined,
        undefined,
        options?.workspaceBinding,
      ),
      admitCommand,
    )
  ) {
    options?.onDispatch?.("out_of_band");
    return { disposition: "out_of_band" };
  }
  const promptStart = new ForegroundPromptStart(agentId, admit, options?.switchReservationToken);
  try {
    return await startAgentRunWithPluginRecovery(
      agentManager,
      agentId,
      prompt,
      logger,
      options,
      promptStart,
    );
  } catch (error) {
    promptStart.end();
    throw error;
  }
}

async function dispatchWithStartRetry(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options: StartAgentRunOptions | undefined,
  promptStart: ForegroundPromptStart,
): Promise<RunResult> {
  try {
    return await startAgentRunInner(agentManager, agentId, prompt, logger, options, promptStart);
  } catch (error) {
    const waitForActiveTurn =
      (options?.activeTurnBehavior === "steer" || options?.activeTurnBehavior === "queue") &&
      !options.idleOnly;
    if (!waitForActiveTurn || !(error instanceof AgentTurnBusyError) || error.turnId) throw error;
    return await startAgentRunInner(agentManager, agentId, prompt, logger, options, promptStart);
  }
}

async function startAgentRunInner(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options: StartAgentRunOptions = {},
  promptStart: ForegroundPromptStart,
): Promise<RunResult> {
  if (
    options.idleOnly &&
    agentManager.hasInFlightRun(agentId, {
      ignoreSwitchReservationToken: options.switchReservationToken,
    })
  ) {
    throw new AgentTurnBusyError(`Agent ${agentId} is running`);
  }
  if (options.activeTurnBehavior === "queue" && shouldQueue(agentManager, agentId)) {
    return holdBehindActiveTurn(agentManager, agentId, prompt, logger, options, "queued");
  }
  const steer = await trySteering(agentManager, agentId, prompt, options);
  if (steer?.kind === "steered") {
    options.onDispatch?.("steered");
    return { disposition: "steered" };
  }
  if (steer?.kind === "defer") {
    if (options.admit || options.holdIfBusy === false)
      throw new AgentTurnBusyError(
        `Agent ${agentId} cannot steer into the active turn`,
        steer.turnId,
      );
    return holdBehindActiveTurn(
      agentManager,
      agentId,
      prompt,
      logger,
      options,
      "deferred",
      steer.turnId,
    );
  }
  if (steer?.kind === "start" && shouldWaitForHeldMessages(agentManager, agentId, options)) {
    return holdBehindActiveTurn(agentManager, agentId, prompt, logger, options, "deferred");
  }
  const startOptions = steer ? { ...options, replaceRunning: false } : options;
  const { iterator, replaced } = await startOrReplaceRun(
    agentManager,
    agentId,
    prompt,
    startOptions,
    promptStart,
  );
  drainStartedRun({
    agentManager,
    agentId,
    prompt,
    logger,
    startOptions,
    promptStart,
    iterator,
    replaced,
  });
  return { disposition: "turn_started", started: promptStart.started };
}

function shouldWaitForHeldMessages(
  agentManager: AgentRunController,
  agentId: string,
  options: StartAgentRunOptions | undefined,
): boolean {
  // An earlier deferred prompt may be taking the newly available turn. The queue itself
  // redispatches with an admission callback and must be able to start that run.
  return !options?.admit && options?.holdIfBusy !== false && hasHeldMessages(agentManager, agentId);
}

async function trySteering(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  options: StartAgentRunOptions | undefined,
): Promise<SteerDispatch | null> {
  if (options?.idleOnly) return null;
  const steerOptions =
    options?.activeTurnBehavior === "queue"
      ? { ...options, activeTurnBehavior: "steer" as const }
      : options;
  try {
    const steer = await steerActiveRun(agentManager, agentId, prompt, steerOptions);
    if (steer?.kind !== "start" || !agentManager.hasInFlightRun(agentId)) return steer;
  } catch (error) {
    if (options?.admit || !(error instanceof AgentTurnChangedError)) throw error;
  }
  await agentManager.waitForAgentRunStart(agentId).catch(() => undefined);
  return await steerActiveRun(agentManager, agentId, prompt, steerOptions);
}

function drainStartedRun({
  agentManager,
  agentId,
  prompt,
  logger,
  startOptions,
  promptStart,
  iterator,
  replaced,
}: {
  agentManager: AgentRunController;
  agentId: string;
  prompt: AgentPromptInput;
  logger: Logger;
  startOptions: StartAgentRunOptions | undefined;
  promptStart: ForegroundPromptStart;
  iterator: AsyncGenerator<import("./agent-sdk-types.js").AgentStreamEvent>;
  replaced: boolean;
}): void {
  const snapshot = agentManager.getAgent(agentId);
  logger.trace(
    {
      agentId,
      provider: snapshot?.provider,
      providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
      shouldReplace: replaced,
    },
    "agent.session.start_stream.iterator_returned",
  );
  startOptions?.onDispatch?.("turn_started");
  void (async () => {
    try {
      try {
        await drainAgentRunIterator(iterator);
      } catch (error) {
        if (!isStaleProviderSessionError(error)) throw error;
        logger.info(
          { agentId, err: error },
          "Provider session went stale; reopening from persistence",
        );
        await agentManager.reloadAgentSession(agentId);
        const retry = await startOrReplaceRun(
          agentManager,
          agentId,
          prompt,
          startOptions,
          promptStart,
        );
        await drainAgentRunIterator(retry.iterator);
      }
      logger.trace(
        {
          agentId,
          provider: snapshot?.provider,
          providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
        },
        "agent.session.iterator.drained",
      );
    } catch (error) {
      logger.trace(
        {
          agentId,
          provider: snapshot?.provider,
          providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
          err: error,
        },
        "agent.session.iterator.error",
      );
      if (error instanceof MessageWorkspaceMismatchError) promptStart.fail(error);
      logger.error({ err: error, agentId }, "Agent stream failed");
    } finally {
      promptStart.end();
    }
  })();
}

function shouldQueue(agentManager: AgentRunController, agentId: string): boolean {
  const agent = agentManager.getAgent(agentId);
  return (
    agentManager.hasInFlightRun(agentId) ||
    Boolean(agent?.activeTurnId) ||
    (agent?.pendingPermissions.size ?? 0) > 0 ||
    hasHeldMessages(agentManager, agentId)
  );
}

function holdBehindActiveTurn(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options: StartAgentRunOptions,
  disposition: "deferred" | "queued",
  busyTurnId?: string,
): RunResult {
  const agent = agentManager.getAgent(agentId);
  const turnId = busyTurnId ?? agent?.activeForegroundTurnId ?? agent?.activeTurnId ?? null;
  const { outcome: held, withdraw: withdrawHeld } = holdMessage(
    agentManager,
    agentId,
    {
      kind: disposition,
      turnId,
      messageId: options.runOptions?.clientMessageId,
      async dispatch(): Promise<HeldDispatchResult> {
        const result = await startAgentRun(agentManager, agentId, prompt, logger, {
          ...options,
          activeTurnBehavior: "steer",
          onDispatch: undefined,
          holdIfBusy: false,
        }).catch((error) => {
          if (error instanceof AgentTurnBusyError && error.turnId) {
            return { disposition: "busy" as const, turnId: error.turnId };
          }
          throw error;
        });
        if (result.disposition === "busy") return { kind: "busy", turnId: result.turnId };
        if (result.disposition === "turn_started")
          await waitForAgentRunStartWithTimeout(agentManager, agentId, result.started);
        return { kind: "settled" };
      },
    },
    logger,
  );
  options.onDispatch?.(disposition, held);
  return { disposition, held, withdrawHeld };
}

/**
 * Clear the archived flag from a stored agent record.
 * Shared across Session (app/WS), MCP, and CLI so every surface that acts on
 * an archived agent unarchives it the same way.
 */
export async function unarchiveAgentState(
  _agentStorage: AgentStorage,
  agentManager: AgentUnarchiveController,
  agentId: string,
  updates?: { workspaceId?: string; labels?: Record<string, string | null> },
): Promise<boolean> {
  const unarchived = await agentManager.unarchiveSnapshot(agentId, updates);
  if (!unarchived) return false;
  agentManager.notifyAgentState(agentId);
  return true;
}

export interface SendPromptToAgentParams {
  beforeCursorSteer?: () => Promise<void>;
  expectedWorkspaceId?: string;
  idleOnly?: boolean;
  admit?: StartAgentRunOptions["admit"];
  /** Awaited after the agent is loaded and its mode is set, before the prompt is handed to a run. */
  beforeDispatch?: () => Promise<void>;
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  agentId: string;
  /** Prompt to dispatch to the provider (may include image blocks or wrapped text). */
  prompt: AgentPromptInput;
  /** Daemon timeline metadata for uploaded image attachments; never forwarded to providers. */
  uploadedImages?: readonly UploadedImage[];
  /** Per-message uploaded images for multi-row queued batches so images never leak across rows. */
  uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>;
  /** Publish canonical prompt before turn_started and gate start settlement on prompt publication. */
  publishPromptBeforeTurnStart?: boolean;
  source?: AgentPromptSource;
  messageId?: string;
  activeTurnBehavior?: ActiveTurnBehavior;
  /** Override whether an active turn that cannot steer may be interrupted/replaced. */
  replaceRunning?: boolean;
  runOptions?: AgentRunOptions;
  /** Optional mode to set on the agent before the run starts. */
  sessionMode?: string;
  /**
   * Default true. When false, archived agents are skipped instead of being
   * unarchived. Use false for system-injected prompts (chat mentions,
   * schedule fires, notify-on-finish).
   */
  unarchive?: boolean;
  /** See {@link StartAgentRunOptions.clearPendingPermissions}. */
  clearPendingPermissions?: boolean;
  logger: Logger;
}

/** A prompt that does not wait its turn. */
export interface SendDirectPromptParams extends SendPromptToAgentParams {
  agentMessages: Pick<AgentMessageDelivery, "sendDirect">;
  /** Raw message text when the caller has it, used if queueing behind a boundary. */
  text?: string;
  /** Raw message attachments when the caller has them, used if queueing behind a boundary. */
  attachments?: readonly AgentAttachment[];
  /** Lazy attachment persistence invoked only when a direct prompt is queued behind a boundary. */
  resolveAttachments?: () => Promise<AgentAttachment[]>;
  /** The sender's identity for retries of `messageId` when queued behind a boundary. */
  fingerprint?: string;
  /** Resumes a turn the daemon's restart cut off, so queued messages stay behind it. */
  resumesTurn?: boolean;
}

export type SendDirectPromptResult = DirectSendResult<PromptDispatchResult>;

export interface StartCreatedAgentInitialPromptParams {
  agentStorage: AgentStorage;
  agentManager: AgentManager;
  agentId: string;
  snapshot?: ManagedAgent;
  prompt: AgentPromptInput | null;
  uploadedImages?: readonly UploadedImage[];
  source?: AgentPromptSource;
  runOptions?: AgentRunOptions;
  logger: Logger;
}

/**
 * Outer bound on a run reaching "started" after dispatch.
 * Leave time for preparation and Codex's 90-second turn/start request.
 * DaemonClient.sendAgentMessage waits longer so it can receive this error.
 */
const AGENT_RUN_START_TIMEOUT_MS = 120_000;

export async function waitForAgentRunStartWithTimeout(
  agentManager: Pick<AgentManager, "getAgent">,
  agentId: string,
  started: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const provider = agentManager.getAgent(agentId)?.provider ?? "provider";
  const startAbort = new AbortController();
  const startTimeout = setTimeout(
    () =>
      startAbort.abort(
        new Error(
          `${provider} run did not start within ${AGENT_RUN_START_TIMEOUT_MS / 1000} seconds (phase: run start)`,
        ),
      ),
    AGENT_RUN_START_TIMEOUT_MS,
  );

  const abortSignal = signal ? AbortSignal.any([startAbort.signal, signal]) : startAbort.signal;
  let onAbort: (() => void) | null = null;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(createStartAbortError(abortSignal.reason));
    if (abortSignal.aborted) onAbort();
    else abortSignal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([started, aborted]);
  } finally {
    clearTimeout(startTimeout);
    if (onAbort) abortSignal.removeEventListener("abort", onAbort);
  }
}

/**
 * The start wait for a queued prompt. A refused start means the prompt was not delivered; a
 * timed out one stays an abort, since the provider may still run it.
 */
export async function waitForQueuedRunStart(
  agentManager: Pick<AgentManager, "getAgent">,
  agentId: string,
  started: Promise<void>,
): Promise<void> {
  try {
    await waitForAgentRunStartWithTimeout(agentManager, agentId, started);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.name === "AbortError" ||
      error instanceof MessageWorkspaceMismatchError
    )
      throw error;
    throw new AgentTurnStartRejectedError(error.message, { cause: error });
  }
}

function createStartAbortError(reason: unknown): Error {
  let message = "wait_for_agent_start aborted";
  if (typeof reason === "string") message = reason;
  else if (reason instanceof Error) message = reason.message;
  return Object.assign(new Error(message), { name: "AbortError" });
}

async function resolvePromptSource(
  source: AgentPromptSource | undefined,
  manager: Pick<AgentManager, "getAgent">,
  storage: AgentStorage,
): Promise<AgentPromptSource | undefined> {
  if (!source || source.kind === "change-request-update" || source.title) return source;
  const title = (
    manager.getAgent(source.agentId)?.config.title ?? (await storage.get(source.agentId))?.title
  )?.trim();
  return title ? { ...source, title } : source;
}

/**
 * Full send-prompt orchestration: (optional unarchive) → load → (optional
 * mode change) → start run.
 *
 * Every surface that sends a prompt to an agent (Session/WS, MCP, CLI-through-MCP,
 * chat mentions, notify-on-finish) MUST go through this so behavior can never
 * drift between them.
 *
 * The prompt does not wait in the agent's message queue and does not sweep queued messages:
 * existing queued items stay in the queue until the turn settles or are explicitly promoted.
 *
 * When `unarchive` is false and the agent is archived, the call is a silent
 * no-op (returns the normal turn-start disposition) — the agent is not run.
 */
export async function sendPromptToAgent(
  params: SendDirectPromptParams,
): Promise<SendDirectPromptResult> {
  const {
    agentMessages,
    source,
    messageId,
    text,
    attachments,
    resolveAttachments,
    fingerprint,
    resumesTurn,
    ...send
  } = params;
  return agentMessages.sendDirect(
    {
      recipientId: params.agentId,
      expectedWorkspaceId: params.expectedWorkspaceId,
      prompt: params.prompt,
      text,
      attachments,
      resolveAttachments,
      uploadedImages: params.uploadedImages,
      source: await resolvePromptSource(source, params.agentManager, params.agentStorage),
      messageId,
      sessionMode: params.sessionMode,
      activeTurnBehavior: params.activeTurnBehavior === "steer" ? "steer" : "interrupt",
      clearPendingPermissions: params.clearPendingPermissions,
      fingerprint,
      unarchive: params.unarchive,
      onDispatch: params.onDispatch,
      resumesTurn,
    },
    (joined) =>
      sendPreparedPromptToAgent({
        ...send,
        prompt: joined.prompt,
        uploadedImages: joined.uploadedImages,
        sessionMode: joined.sessionMode,
        unarchive: joined.unarchive,
        runOptions: joined.messageId
          ? { ...send.runOptions, clientMessageId: joined.messageId }
          : send.runOptions,
      }),
  );
}

async function loadPreparedPromptRecipient(
  params: Omit<SendPromptToAgentParams, "source" | "messageId">,
): Promise<boolean> {
  const unarchive = params.unarchive ?? true;

  const { agentManager, agentId, expectedWorkspaceId } = params;
  const guarded = expectedWorkspaceId !== undefined;
  if (guarded) {
    await agentManager.withMessageWorkspace(agentId, expectedWorkspaceId, async () => {});
  }
  const record = guarded ? null : await params.agentStorage.get(agentId);
  let archivedAtToRestore: string | null = null;
  if (record?.archivedAt) {
    if (!unarchive) {
      return false;
    }
    if (await unarchiveAgentState(params.agentStorage, params.agentManager, params.agentId)) {
      archivedAtToRestore = record.archivedAt;
    }
  }

  try {
    await ensureAgentLoaded(params.agentId, {
      agentManager: params.agentManager,
      agentStorage: params.agentStorage,
      logger: params.logger,
    });
  } catch (error) {
    // A send that could not load the agent leaves it where it was: still archived.
    // Concurrent sends share this load, so none of them holds a live session.
    if (archivedAtToRestore) {
      await params.agentManager.archiveSnapshot(params.agentId, archivedAtToRestore);
    }
    throw error;
  }

  return true;
}

/** Dispatch daemon-prepared context without reclassifying it as human input. */
export async function sendPreparedPromptToAgent(
  params: Omit<SendPromptToAgentParams, "source" | "messageId">,
): Promise<PromptDispatchResult> {
  if (!(await loadPreparedPromptRecipient(params))) {
    return { disposition: "turn_started", started: Promise.resolve() };
  }
  const { agentManager, agentId, expectedWorkspaceId } = params;
  const guarded = expectedWorkspaceId !== undefined;

  if (params.idleOnly && params.agentManager.hasInFlightRun(params.agentId)) {
    throw new AgentTurnBusyError(`Agent ${params.agentId} is running`);
  }
  if (params.sessionMode) {
    const mode = params.sessionMode;
    const setMode = () => agentManager.setAgentMode(agentId, mode);
    if (guarded) await agentManager.withMessageWorkspace(agentId, expectedWorkspaceId, setMode);
    else await setMode();
  }

  if (!guarded) await params.beforeDispatch?.();
  if (!params.idleOnly && params.admit?.() === false) {
    throw new Error("Queued agent message was withdrawn");
  }
  const result = await startAgentRun(
    params.agentManager,
    params.agentId,
    params.prompt,
    params.logger,
    {
      holdIfBusy: false,
      ...(guarded
        ? {
            workspaceBinding: {
              workspaceId: expectedWorkspaceId,
              beforeDispatch: params.beforeDispatch,
            },
          }
        : {}),
      replaceRunning: params.replaceRunning ?? !params.idleOnly,
      idleOnly: params.idleOnly,
      admit: params.admit,
      beforeCursorSteer: params.beforeCursorSteer,
      onDispatch: (disposition) => {
        if (disposition !== "queued" && disposition !== "deferred")
          params.onDispatch?.(disposition);
      },
      activeTurnBehavior: params.activeTurnBehavior,
      clearPendingPermissions: params.clearPendingPermissions,
      runOptions: params.runOptions,
      uploadedImages: params.uploadedImages,
      uploadedImagesByMessageId: params.uploadedImagesByMessageId,
      publishPromptBeforeTurnStart: guarded || params.publishPromptBeforeTurnStart,
    },
  );
  if ("held" in result) throw new Error("The message delivery queue owns deferred sends");
  return result;
}

export async function startCreatedAgentInitialPrompt(
  params: StartCreatedAgentInitialPromptParams,
): Promise<ManagedAgent> {
  const currentSnapshot = params.agentManager.getAgent(params.agentId) ?? params.snapshot ?? null;
  if (!currentSnapshot) {
    throw new Error(`Agent ${params.agentId} not found`);
  }

  if (params.prompt === null) {
    return currentSnapshot;
  }

  const delivery = prepareAgentMessage(
    params.prompt,
    await resolvePromptSource(params.source, params.agentManager, params.agentStorage),
    params.runOptions?.clientMessageId,
  );
  const dispatchResult = await startAgentRun(
    params.agentManager,
    params.agentId,
    delivery.prompt,
    params.logger,
    {
      runOptions: { ...params.runOptions, clientMessageId: delivery.messageId },
      uploadedImages: params.uploadedImages,
    },
  );

  if (dispatchResult.disposition === "turn_started") {
    await waitForAgentRunStartWithTimeout(
      params.agentManager,
      params.agentId,
      dispatchResult.started,
    );
  }

  const refreshedSnapshot = params.agentManager.getAgent(params.agentId) ?? params.snapshot ?? null;
  if (!refreshedSnapshot) {
    throw new Error(`Agent ${params.agentId} not found`);
  }
  return refreshedSnapshot;
}
