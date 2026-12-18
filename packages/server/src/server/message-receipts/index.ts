import type { WithdrawStoreResult } from "../agent/agent-messages/store.js";
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writeJsonFileAtomic } from "../atomic-file.js";

const ReceiptSchema = z.object({
  fingerprint: z.string(),
  state: z.enum(["pending", "completed", "withdrawn"]),
  agentId: z.string(),
});
interface SendMessageInput {
  agentId: string;
  messageId: string;
  request: unknown;
  /** Recheck admission before a cached receipt can answer a retry. */
  validateWorkspace?: () => Promise<void>;
  onReplay?: () => void;
  recoverPending?: () => Promise<boolean>;
  /**
   * Delivers the message. It awaits `beforeDispatch` immediately before the provider can receive
   * the message; a failure before that call proves nothing was submitted and leaves no receipt.
   * Returning `"queued"` hands delivery ownership to the queue, so no completed receipt is written
   * until `complete` is called on dispatch.
   */
  send: (beforeDispatch: () => Promise<void>) => Promise<"queued" | void>;
}

interface AcceptMessageInput {
  agentId: string;
  messageId: string;
  request: unknown;
  /** Recheck admission before a cached receipt can answer a retry. */
  validateWorkspace?: () => Promise<void>;
  onReplay?: () => void;
  recoverPending?: () => Promise<boolean>;
  /** Saves the message with its new owner. */
  admit: () => Promise<void>;
}

/** The identity `send` and `accept` compare a retried request against. */
export function fingerprintRequest(request: unknown): string {
  return digest(request);
}

/** Owns message delivery receipts; creation is owned by CreationService. */
export class MessageReceipts {
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(private readonly directory: string) {}

  send(input: SendMessageInput): Promise<void> {
    const key = receiptKey(input);
    return this.exclusive(key, () => this.sendOnce(key, input));
  }

  /**
   * Hands a message to an owner that delivers it later. A delivered message is not handed over
   * again, and no receipt is written until that owner calls `complete`.
   */
  accept(input: AcceptMessageInput): Promise<void> {
    const key = receiptKey(input);
    return this.exclusive(key, async () => {
      if (input.validateWorkspace) await input.validateWorkspace();
      if (await this.isDelivered(key, digest(input.request), input.recoverPending))
        input.onReplay?.();
      else await input.admit();
    });
  }

  /** Fence retries before removing the queue's durable copy of the submitted message. */
  withdrawQueued(input: {
    agentId: string;
    messageId: string;
    findFingerprint: () => Promise<string | undefined>;
    withdraw: () => Promise<WithdrawStoreResult>;
    onFinalizeError: (error: unknown) => void;
  }): Promise<WithdrawStoreResult> {
    const { agentId } = input;
    const key = receiptKey(input);
    return this.exclusive(key, async () => {
      const file = this.file(key);
      const fingerprint = await input.findFingerprint();
      if (!fingerprint) return input.withdraw();
      const previous = await readReceipt(file);
      if (previous && previous.fingerprint !== fingerprint)
        throw new Error("agent_request_key_conflict");
      if (!previous) {
        await writeJsonFileAtomic(file, { fingerprint, agentId, state: "pending" });
      }
      // A process exit or ambiguous exception leaves the marker in place.
      const result = await input.withdraw();
      if (result.status === "withdrawn") {
        await writeJsonFileAtomic(file, { fingerprint, agentId, state: "withdrawn" }).catch(
          input.onFinalizeError,
        );
      } else if (!previous) {
        await rm(file, { force: true });
      }
      return result;
    });
  }

  markUnknown(input: { agentId: string; messageId: string; fingerprint: string }): Promise<void> {
    const { agentId, fingerprint } = input;
    const key = receiptKey(input);
    return this.exclusive(key, async () => {
      if (!(await readReceipt(this.file(key)))) {
        await writeJsonFileAtomic(this.file(key), { fingerprint, agentId, state: "pending" });
      }
    });
  }

  /** Records the delivery of an accepted message, so a client's retry reads as done. */
  complete(input: { agentId: string; messageId: string; fingerprint: string }): Promise<void> {
    const { agentId, fingerprint } = input;
    const key = receiptKey(input);
    return this.exclusive(key, () =>
      writeJsonFileAtomic(this.file(key), { fingerprint, agentId, state: "completed" }),
    );
  }

  /** One operation per message at a time. */
  private exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(key);
    const result = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(action);
    this.pending.set(key, result);
    void result
      .finally(() => {
        if (this.pending.get(key) === result) this.pending.delete(key);
      })
      .catch(() => undefined);
    return result;
  }

  private file(key: string): string {
    return path.join(this.directory, `${key}.json`);
  }

  private async isDelivered(
    key: string,
    fingerprint: string,
    recoverPending?: () => Promise<boolean>,
  ): Promise<boolean> {
    const existing = await readReceipt(this.file(key));
    if (!existing) return false;
    if (existing.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
    if (existing.state === "completed") return true;
    if (existing.state === "withdrawn") throw new Error("agent_request_withdrawn");
    if (await recoverPending?.()) {
      await writeJsonFileAtomic(this.file(key), { ...existing, state: "completed" });
      return true;
    }
    // A provider may have accepted the message before its receipt was committed.
    throw new Error("agent_request_outcome_unknown");
  }

  private async sendOnce(key: string, input: SendMessageInput): Promise<void> {
    const file = this.file(key);
    const fingerprint = digest(input.request);
    if (input.validateWorkspace) await input.validateWorkspace();
    if (await this.isDelivered(key, fingerprint, input.recoverPending)) {
      input.onReplay?.();
      return;
    }
    const receipt = { fingerprint, agentId: input.agentId };
    let pending: Promise<void> | null = null;
    const outcome = await input.send(() => {
      pending ??= writeJsonFileAtomic(file, { ...receipt, state: "pending" });
      return pending;
    });
    if (outcome !== "queued") {
      await writeJsonFileAtomic(file, { ...receipt, state: "completed" });
    } else if (pending && input.validateWorkspace) {
      // A guarded steer can be explicitly declined and handed to the durable queue.
      // Its queue row now deduplicates it until completion writes the final receipt.
      await rm(file, { force: true });
    }
  }
}

// Preserve the existing on-disk identity and shape across daemon upgrades.
function receiptKey(input: { agentId: string; messageId: string }): string {
  return digest(["send", input.agentId, input.messageId]);
}

async function readReceipt(file: string): Promise<z.infer<typeof ReceiptSchema> | null> {
  try {
    return ReceiptSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

function digest(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_key, candidate: unknown) => {
        if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
          return Object.fromEntries(
            Object.entries(candidate).sort(([a], [b]) => a.localeCompare(b)),
          );
        }
        return candidate;
      }),
    )
    .digest("hex");
}
