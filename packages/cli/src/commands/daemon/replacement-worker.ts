import { setTimeout as delay } from "node:timers/promises";
import {
  readDaemonInstance,
  isSameDaemonInstance,
  DaemonInstanceError,
} from "@getpaseo/server/daemon-control";
import type { DaemonGetStatusResponse } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import type { DaemonTarget } from "../../utils/daemon-target.js";

export type DaemonStatus = DaemonGetStatusResponse["payload"];
type Instance = Awaited<ReturnType<typeof readDaemonInstance>>;

/** The local supervisor behind the target, or null for a remote endpoint. */
export async function requireSupervisor(target: DaemonTarget): Promise<Instance> {
  if (target.kind !== "instance") return null;
  const instance = await readDaemonInstance(target.home);
  if (!instance)
    throw new DaemonInstanceError(
      "DAEMON_NOT_RUNNING",
      `Daemon is not running for ${target.home}.`,
    );
  return instance;
}

export async function checkSupervisor(target: DaemonTarget, instance: Instance): Promise<void> {
  if (target.kind !== "instance") return;
  const current = await readDaemonInstance(target.home);
  if (!current || !instance || !isSameDaemonInstance(instance, current))
    throw new DaemonInstanceError(
      "DAEMON_REPLACED",
      `Supervisor exited or was replaced for ${target.home}.`,
    );
}

/**
 * Reconnects until the same daemon answers from a different worker. Returns the last failure
 * instead when the deadline passes or the supervisor goes away.
 */
export async function awaitReplacementWorker(options: {
  target: DaemonTarget;
  instance: Instance;
  serverId: string | undefined;
  workerPid: number;
  deadline: number;
  verify?: (status: DaemonStatus) => Promise<void>;
}): Promise<{ status: DaemonStatus } | { lastError: unknown }> {
  const { target, instance, deadline } = options;
  const remaining = () => Math.max(1, deadline - Date.now());
  let lastError: unknown = "No replacement worker observed";
  while (Date.now() < deadline) {
    try {
      const replacement = await connectToDaemon({
        target,
        instance: instance ?? undefined,
        timeout: Math.min(1_000, remaining()),
      });
      try {
        if (replacement.getLastServerInfoMessage()?.serverId !== options.serverId)
          throw new Error("Connected peer identity changed");
        // Status probes every provider, so it can take seconds on a healthy worker.
        const status = await replacement.getDaemonStatus({ timeout: remaining() });
        if (status.pid !== options.workerPid) {
          await checkSupervisor(target, instance);
          await options.verify?.(status);
          return { status };
        }
      } finally {
        await replacement.close();
      }
    } catch (error) {
      lastError = error;
      const code = (error as { code?: string } | null)?.code;
      if (code === "DAEMON_REPLACED" || code === "DAEMON_NOT_RUNNING") break;
      if (!isReconnectFailure(error)) throw error;
    }
    await delay(Math.min(100, remaining()));
  }
  return { lastError };
}

export function isReconnectFailure(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    [
      "DAEMON_CONNECTION_LOST",
      "DAEMON_REQUEST_TIMEOUT",
      "DAEMON_UNREACHABLE",
      "DAEMON_NOT_READY",
    ].includes(String(error.code)),
  );
}
