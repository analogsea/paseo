import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import type { DraftRecord } from "@/stores/draft-store/state";
import { checkpointDraft, useDraftStore } from "@/stores/draft-store";
import type { ComposerSendAttempt } from "../actions";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";

const DraftSendAttemptSchema = z.strictObject({
  draftVersion: z.number().nullable(),
  draftUpdatedAt: z.number().nullable(),
  workspaceId: z.string().nullable(),
  expectedWorkspaceId: z.string().nullable(),
  messageId: z.string(),
  behavior: z.enum(["interrupt", "steer", "queue"]),
  uploadIds: z.array(z.string()),
});

export type DraftSendAttempt = z.infer<typeof DraftSendAttemptSchema>;

// Keep the marker separate from the existing draft envelope so older app
// builds can still read the user's drafts. There is at most one marker per key.
const storageKey = (draftKey: string) => `paseo-draft-send:${draftKey}`;
const activeSends = new Set<string>();
const unreadableMessageId = "unreadable";
const uploadIdPattern = /^(?:upload_)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const daemonBoots = new WeakMap<
  DaemonClient,
  { epoch: number; result: Promise<string | undefined>; confirmed?: string }
>();

/** Reuse this background status read for all drafts on the same live connection. */
export function readDaemonBoot(client: DaemonClient, serverId: string, epoch: number) {
  const previous = daemonBoots.get(client);
  if (previous?.epoch === epoch) return previous.result;
  const result = client
    .getDaemonStatus({ includeProviders: false, timeout: 1000 })
    .then((status) => {
      const snapshot = daemonBoots.get(client);
      if (snapshot?.epoch !== epoch || status.serverId !== serverId || !status.startedAt) return;
      const confirmed = JSON.stringify([status.pid, status.startedAt]);
      snapshot.confirmed = confirmed;
      return confirmed;
    })
    .catch(() => undefined);
  daemonBoots.set(client, { epoch, result });
  return result;
}

export function getDaemonBoot(client: DaemonClient, epoch: number | undefined) {
  const witness = daemonBoots.get(client);
  return witness?.epoch === epoch ? witness?.confirmed : undefined;
}

/** One outstanding dispatch per draft, including between tabs where Web Locks are available. */
export async function withDraftSendLock(
  draftKey: string,
  send: () => Promise<void>,
): Promise<void> {
  if (activeSends.has(draftKey)) return;
  activeSends.add(draftKey);
  try {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (locks) {
      await locks.request(storageKey(draftKey), { ifAvailable: true }, async (lock) => {
        if (lock) await send();
      });
    } else {
      await send();
    }
  } finally {
    activeSends.delete(draftKey);
  }
}

export function captureDraftForSend(
  draftKey: string | null,
  text: string,
  attachmentCount: number,
): DraftRecord | undefined {
  if (!draftKey) return;
  const store = useDraftStore.getState();
  store.flushDraftText(draftKey);
  const draft = useDraftStore.getState().drafts[draftKey];
  if (draft?.lifecycle === "active" || text.trim() || attachmentCount === 0) return draft;

  // Workspace context can be the entire prompt without a saved text or image draft.
  store.saveDraftInput({ draftKey, draft: { text: "", attachments: [] } });
  return useDraftStore.getState().drafts[draftKey];
}

export function draftSendAttemptMatches(
  attempt: DraftSendAttempt,
  record: DraftRecord | undefined,
): boolean {
  if (!record) return attempt.draftVersion === null;
  if (record.lifecycle !== "active" && attempt.draftVersion !== record.version) return false;
  if (attempt.draftUpdatedAt === null || attempt.draftVersion === null) return false;
  // A lagging document can still hold the predecessor of the submitted draft.
  // Require a newer edit before it is safe to treat the draft as a fresh intent.
  return (
    record.updatedAt < attempt.draftUpdatedAt ||
    (record.updatedAt === attempt.draftUpdatedAt && record.version <= attempt.draftVersion)
  );
}

export async function readDraftSendAttempt(
  draftKey: string,
  record: DraftRecord | undefined,
): Promise<DraftSendAttempt | null> {
  const raw = await AsyncStorage.getItem(storageKey(draftKey));
  if (raw === null) return null;
  try {
    const attempt = DraftSendAttemptSchema.parse(JSON.parse(raw));
    return draftSendAttemptMatches(attempt, record) ? attempt : null;
  } catch {
    return {
      draftVersion: record?.version ?? null,
      draftUpdatedAt: record?.updatedAt ?? null,
      workspaceId: null,
      expectedWorkspaceId: null,
      messageId: unreadableMessageId,
      behavior: "steer",
      uploadIds: [],
    };
  }
}

export async function discardDraftSendAttempt(draftKey: string): Promise<void> {
  await AsyncStorage.removeItem(storageKey(draftKey));
}

export async function writeDraftSendAttempt(
  draftKey: string,
  attempt: DraftSendAttempt,
): Promise<boolean> {
  const encoded = JSON.stringify(attempt);
  const key = storageKey(draftKey);
  await AsyncStorage.setItem(key, encoded);
  return (await AsyncStorage.getItem(key)) === encoded;
}

interface DraftSendCheckpointInput {
  draftKey: string;
  record: DraftRecord | undefined;
  agentId: string;
  workspaceId?: string | null;
  attempt: ComposerSendAttempt;
  previous: DraftSendAttempt | null;
  supportsReceipts: boolean;
  initialEpoch: number | undefined;
  currentEpoch: () => number | undefined;
  currentDaemonBoot: () => string | undefined;
  readDaemonBoot: () => Promise<string | undefined>;
  isCurrent: () => boolean;
  storageError: () => Error;
  changedError: () => Error;
  unconfirmedError: (attempt: DraftSendAttempt) => Error;
  beforeSend: () => void;
}

export function createDraftSendCheckpoint(
  input: DraftSendCheckpointInput,
): NonNullable<ComposerSendAttempt["checkpoint"]> {
  const dispatchEpoch = input.initialEpoch;
  let submitted: DraftSendAttempt | undefined;
  const validate = () => {
    if (
      !input.isCurrent() ||
      dispatchEpoch === undefined ||
      input.currentEpoch() !== dispatchEpoch
    ) {
      throw input.changedError();
    }
  };
  return {
    validate,
    beforeSend: input.beforeSend,
    write: async (behavior, uploadIds) => {
      const { attempt, previous } = input;
      validate();
      const next: DraftSendAttempt = {
        draftVersion: input.record?.version ?? null,
        draftUpdatedAt: input.record?.updatedAt ?? null,
        workspaceId: input.workspaceId ?? null,
        expectedWorkspaceId: attempt.expectedWorkspaceId ?? null,
        messageId: attempt.messageId,
        behavior,
        uploadIds: uploadIds.filter((id) => uploadIdPattern.test(id)),
      };
      const retry = previous?.messageId === attempt.messageId;
      if (retry && JSON.stringify(previous) !== JSON.stringify(next)) {
        attempt.retryable = false;
        throw input.unconfirmedError(previous);
      }
      const needsBoot = retry && attempt.connectionEpoch !== dispatchEpoch;
      const boot = needsBoot && attempt.daemonBoot ? input.readDaemonBoot() : undefined;
      const saved = retry
        ? Promise.resolve(true)
        : checkpointDraft(input.draftKey, input.record).catch(() => false);
      const [refreshedBoot, draftSaved] = await Promise.all([boot, saved]);
      validate();
      if (!draftSaved) throw input.storageError();
      if (needsBoot && (!refreshedBoot || refreshedBoot !== attempt.daemonBoot)) {
        attempt.retryable = false;
        throw input.unconfirmedError(previous);
      }
      if (!retry && !(await writeDraftSendAttempt(input.draftKey, next).catch(() => false))) {
        throw input.storageError();
      }
      validate();
      attempt.connectionEpoch = dispatchEpoch;
      attempt.daemonBoot = input.currentDaemonBoot();
      submitted = next;
    },
    confirm: (result) => {
      if (!input.supportsReceipts || !submitted) return;
      if (
        !result ||
        typeof result !== "object" ||
        !("agentId" in result) ||
        result.agentId !== input.agentId ||
        !("clientMessageId" in result) ||
        result.clientMessageId !== input.attempt.messageId
      ) {
        input.attempt.retryable = false;
        throw input.unconfirmedError(submitted);
      }
    },
    fail: (error) => {
      if (!submitted) return;
      const unusableReceipt =
        error instanceof Error &&
        [
          "agent_request_key_conflict",
          "agent_request_outcome_unknown",
          "agent_request_withdrawn",
        ].includes(error.message);
      if (unusableReceipt) input.attempt.retryable = false;
      const replaced = input.previous && input.previous.messageId !== submitted.messageId;
      if (unusableReceipt || replaced || error instanceof DaemonConnectionError) {
        input.unconfirmedError(submitted);
      }
    },
  };
}
