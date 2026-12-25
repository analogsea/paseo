import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runProviderUpdateCommand } from "./update.js";

const running = { status: "running" as const, id: "op-1", startedAt: "2026-12-25T00:00:00Z" };
const installed = { status: "installed", version: "1.0.0" };
let ready = Promise.withResolvers<void>();
let connection: (status: { status: string }) => void = () => undefined;
let progress: (message: { type: string; payload: unknown }) => void = () => undefined;
const inspectProviderInstallation = vi.fn();
const checkProviderUpdates = vi.fn();
const updateProvider = vi.fn();
const close = vi.fn(async () => undefined);

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => ({
    getLastServerInfoMessage: () => ({ features: { providerInstallation: true } }),
    inspectProviderInstallation,
    checkProviderUpdates,
    updateProvider,
    observeProviderUpdates: () => ({
      subscribe: (listener: { update: typeof progress }) => {
        progress = listener.update;
        return () => undefined;
      },
      ready: ready.promise,
      // A host that never answers the subscription never settles its release either.
      release: () => new Promise<void>(() => undefined),
    }),
    subscribeConnectionStatus: (listener: typeof connection) => {
      connection = listener;
      return () => undefined;
    },
    close,
  })),
}));

const options = { daemonTarget: { kind: "endpoint" as const, host: "devbox:6767" } };
const run = (extra = {}) =>
  runProviderUpdateCommand("pi", { ...options, ...extra }, undefined as never);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  ready = Promise.withResolvers<void>();
  inspectProviderInstallation.mockResolvedValue({
    installation: { canUpdate: true, inspection: installed },
    error: null,
  });
  updateProvider.mockResolvedValue({ update: { operation: running, output: [] }, error: null });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("provider update", () => {
  it("ends at the deadline without starting an update when the host never answers", async () => {
    const result = expect(run({ timeout: "5" })).rejects.toMatchObject({
      code: "PROVIDER_UPDATE_TIMEOUT",
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await result;
    ready.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(updateProvider).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("ends when the host disconnects before observation starts", async () => {
    const result = expect(run()).rejects.toMatchObject({ code: "DAEMON_CONNECTION_LOST" });
    await vi.advanceTimersByTimeAsync(0);
    connection({ status: "disconnected" });
    await result;
    expect(updateProvider).not.toHaveBeenCalled();
  });

  it("returns its own result when another client starts the next update first", async () => {
    const report = (operation: object, text: string) =>
      progress({
        type: "provider.installation.update.progress",
        payload: { operation, output: [{ type: "stdout", text }] },
      });
    const finished = { ...running, status: "succeeded", finishedAt: "2026-12-25T00:00:01Z" };
    updateProvider.mockImplementation(async () => {
      report(finished, "first done");
      report({ ...running, id: "op-2" }, "second started");
      return { update: { operation: running, output: [] }, error: null };
    });
    ready.resolve();
    expect((await run()).data.update).toEqual({
      operation: finished,
      output: [{ type: "stdout", text: "first done" }],
    });
  });

  it("exits 1 when the provider could not check for updates", async () => {
    const updateCheck = { status: "error", message: "timed out" };
    checkProviderUpdates.mockResolvedValue({ updateCheck, error: null });
    const result = await run({ check: true });
    expect(result.data.updateCheck).toEqual(updateCheck);
    expect(result.exitCode).toBe(1);
  });

  it("keeps a completed check successful", async () => {
    checkProviderUpdates.mockResolvedValue({ updateCheck: { status: "current" }, error: null });
    expect((await run({ check: true })).exitCode).toBeUndefined();
  });
});
