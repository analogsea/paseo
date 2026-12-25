import { Command, Option } from "commander";
import {
  retryUnconfirmedTerminalCleanup,
  TerminalCleanupNotConfirmedError,
} from "@getpaseo/server/daemon-control";
import { connectToDaemon } from "../../utils/client.js";
import { withOutput, type CommandOptions, type SingleResult } from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { describeDaemonTarget } from "../../utils/daemon-target.js";
import { parseTimeoutMs, rejectRemovedLaunchFlags } from "./local-daemon.js";
import {
  awaitReplacementWorker,
  checkSupervisor,
  isReconnectFailure,
  requireSupervisor,
  type DaemonStatus,
} from "./replacement-worker.js";

export function daemonRestartCommand(): Command {
  return rejectRemovedLaunchFlags(
    addJsonAndDaemonHostOptions(
      new Command("restart").description(
        "Restart the selected daemon worker, retaining its supervisor launch",
      ),
    ),
  )
    .option("--timeout <seconds>", "Replacement readiness deadline (default: 600)")
    .option("--kill-terminals", "Close every terminal instead of keeping them across the restart")
    .option("--replace-supervisor", "Replace the local supervisor with this installation's daemon")
    .addOption(new Option("--expected-worker-pid <pid>").hideHelp())
    .action(withOutput(runRestartCommand));
}

export async function runRestartCommand(
  options: CommandOptions,
  _command: Command,
): Promise<SingleResult<Record<string, unknown>>> {
  if (options.replaceSupervisor === true) {
    const { replaceSupervisor } = await import("./replace-supervisor.js");
    return replaceSupervisor(options, _command);
  }
  return restartWorker(options);
}

async function restartWorker(options: CommandOptions) {
  const target = options.daemonTarget;
  const deadline = Date.now() + parseTimeoutMs(options.timeout);
  const remaining = () => Math.max(1, deadline - Date.now());
  const killTerminals = options.killTerminals === true;
  // The supervisor reaps before the respawn and the replacement retries what that left;
  // anything still named by a closing record survived both. A local caller retries once more
  // itself; a remote one has only what the replacement reports.
  const confirmTerminalsClosed = async (status: DaemonStatus) => {
    if (!killTerminals) return;
    if (target.kind === "instance") {
      await retryUnconfirmedTerminalCleanup(target.home);
      return;
    }
    // Absent on daemons without terminalsSurviveRestart, which have no terminal cleanup.
    const unconfirmed = status.terminalCleanupUnconfirmed ?? [];
    if (unconfirmed.length > 0) throw new TerminalCleanupNotConfirmedError(unconfirmed);
  };
  const instance = await requireSupervisor(target);
  const client = await connectToDaemon({
    target,
    instance: instance ?? undefined,
    timeout: remaining(),
  });
  let workerPid: number;
  const serverId = client.getLastServerInfoMessage()?.serverId;
  let acknowledged = false;
  try {
    workerPid = (await client.getDaemonStatus({ timeout: remaining() })).pid;
    await checkSupervisor(target, instance);
    try {
      await client.restartServer("cli_restart", undefined, {
        timeout: remaining(),
        killTerminals,
      });
      acknowledged = true;
    } catch (error) {
      if (!isReconnectFailure(error)) throw error;
    }
  } finally {
    await client.close();
  }
  const replacement = await awaitReplacementWorker({
    target,
    instance,
    serverId,
    workerPid,
    deadline,
    verify: confirmTerminalsClosed,
  });
  if ("lastError" in replacement)
    throw {
      code: "RESTART_NOT_CONFIRMED",
      message: `Replacement was not confirmed for ${describeDaemonTarget(
        target,
      )}. Restart acknowledged: ${acknowledged}. Last observation: ${String(replacement.lastError)}`,
    };
  const { status } = replacement;
  return {
    type: "single" as const,
    data: {
      action: "restarted",
      target: describeDaemonTarget(target),
      supervisorPid: instance?.pid ?? null,
      previousWorkerPid: workerPid,
      workerPid: status.pid,
      acknowledged,
    },
    schema: {
      idField: "action" as const,
      columns: [],
      renderHuman: () =>
        `Restarted worker ${workerPid} → ${status.pid} at ${describeDaemonTarget(
          target,
        )}. Supervisor launch retained.`,
    },
  };
}
