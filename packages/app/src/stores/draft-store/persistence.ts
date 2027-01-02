import type { PersistStorage } from "zustand/middleware";

export const DRAFT_PERSIST_INTERVAL_MS = 200;
export interface PersistenceScheduler {
  now: () => number;
  schedule: (callback: () => void, delayMs: number) => unknown;
  cancel: (handle: unknown) => void;
}

export interface DraftPersistStorage<T> extends PersistStorage<T> {
  flush: () => Promise<void>;
  checkpoint: (name: string, value: Parameters<PersistStorage<T>["setItem"]>[1]) => Promise<void>;
}

let nextSystemTimerId = 0;
const systemTimers = new Map<number, ReturnType<typeof setTimeout>>();
const systemScheduler: PersistenceScheduler = {
  now: Date.now,
  schedule: (callback, delayMs) => {
    const id = nextSystemTimerId++;
    systemTimers.set(
      id,
      setTimeout(() => {
        systemTimers.delete(id);
        callback();
      }, delayMs),
    );
    return id;
  },
  cancel: (handle) => {
    if (typeof handle !== "number") return;
    const timer = systemTimers.get(handle);
    if (timer === undefined) return;
    clearTimeout(timer);
    systemTimers.delete(handle);
  },
};

export function createDraftPersistStorage<T>(
  storage: PersistStorage<T>,
  scheduler?: PersistenceScheduler,
): DraftPersistStorage<T>;
export function createDraftPersistStorage<T>(
  storage: PersistStorage<T> | undefined,
  scheduler?: PersistenceScheduler,
): DraftPersistStorage<T> | undefined;
export function createDraftPersistStorage<T>(
  storage: PersistStorage<T> | undefined,
  scheduler: PersistenceScheduler = systemScheduler,
): DraftPersistStorage<T> | undefined {
  if (!storage) {
    return undefined;
  }

  let pending: { name: string; value: Parameters<typeof storage.setItem>[1] } | null = null;
  let timer: unknown = null;
  let lastWriteAt = -Infinity;
  let writes: Promise<void> | null = null;

  const write = (operation: () => unknown): Promise<void> => {
    if (!writes) {
      const result = operation();
      // Preserve the synchronous adapter behavior used by local callers.
      if (!result || typeof (result as PromiseLike<unknown>).then !== "function") {
        return Promise.resolve();
      }
      return trackWrite(Promise.resolve(result));
    }
    return trackWrite(writes.then(operation));
  };

  const trackWrite = (result: Promise<unknown>) => {
    const completion = result.then(() => undefined);
    const settled = completion
      .catch(() => {})
      .finally(() => {
        if (writes === settled) writes = null;
      });
    writes = settled;
    return completion;
  };

  const cancelTimer = () => {
    if (timer !== null) {
      scheduler.cancel(timer);
      timer = null;
    }
  };
  const flush = async (): Promise<void> => {
    cancelTimer();
    const next = pending;
    pending = null;
    if (!next) {
      await writes;
      return;
    }
    lastWriteAt = scheduler.now();
    try {
      await write(() => storage.setItem(next.name, next.value));
    } catch (error) {
      console.warn("[DraftStore] Failed to persist draft checkpoint", error);
    }
  };

  return {
    getItem: (name) => storage.getItem(name),
    setItem: (name, value) => {
      pending = { name, value };
      const delay = DRAFT_PERSIST_INTERVAL_MS - (scheduler.now() - lastWriteAt);
      if (delay <= 0) {
        return flush();
      }
      timer ??= scheduler.schedule(() => {
        void flush();
      }, delay);
    },
    removeItem: (name) => {
      cancelTimer();
      pending = null;
      lastWriteAt = scheduler.now();
      return write(() => storage.removeItem(name));
    },
    flush,
    checkpoint: async (name, value) => {
      cancelTimer();
      pending = null;
      lastWriteAt = scheduler.now();
      await write(() => storage.setItem(name, value));
    },
  };
}
