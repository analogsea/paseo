import { afterEach, describe, expect, it, vi } from "vitest";
import { createTerminalWorkerRecordPublisher } from "./terminal-worker-record-publisher.js";
import type { TerminalWorkerRecord } from "./terminal-worker-record.js";

const record: TerminalWorkerRecord = {
  recordId: "worker",
  pid: 123,
  bootId: null,
  createdAt: "now",
  identity: { startedAt: "now", commandLine: "worker" },
  protocolVersion: 1,
  paseoVersion: "test",
  socketPath: "socket",
  secret: "secret",
  terminals: [{ id: "terminal", pid: 124, startedAt: "now" }],
};

describe("live worker record publication", () => {
  afterEach(() => vi.useRealTimers());
  it.each(["EPERM", "EBUSY", "EACCES"])(
    "publishes the latest state after %s contention clears",
    async (code) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let locked = true;
      const written: TerminalWorkerRecord[] = [];
      const publisher = createTerminalWorkerRecordPublisher((state) => {
        if (locked) throw Object.assign(new Error("reader holds record"), { code });
        written.push(state);
      });
      try {
        const creation = publisher.publish(record);
        const exited = { ...record, terminals: [] };
        const exit = publisher.publish(exited);
        expect(written).toEqual([]);
        locked = false;
        await vi.advanceTimersByTimeAsync(25);
        expect(written).toEqual([exited]);
        await Promise.all([creation, exit]);
      } finally {
        publisher.stop();
      }
    },
  );

  it("does not recreate a retired record when a reader releases it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let locked = true;
    const written: TerminalWorkerRecord[] = [];
    const publisher = createTerminalWorkerRecordPublisher((state) => {
      if (locked)
        throw Object.assign(new Error("reader holds record"), {
          code: "EPERM",
        });
      written.push(state);
    });
    const pending = publisher.publish(record);
    const rejected = expect(pending).rejects.toThrow("stopped");
    publisher.stop();
    locked = false;
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(written).toEqual([]);
    await expect(publisher.publish(record)).rejects.toThrow("stopped");
  });

  it("reports permanent storage failures without retrying", async () => {
    const publisher = createTerminalWorkerRecordPublisher(() => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    await expect(publisher.publish(record)).rejects.toThrow("disk full");
    publisher.stop();
  });
});
