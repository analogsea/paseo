import { Command } from "commander";
import { connectToDaemon } from "../../utils/client.js";
import { isHumanOutput, withOutput, type CommandOptions } from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { describeDaemonTarget } from "../../utils/daemon-target.js";
import { parseTimeoutMs } from "./local-daemon.js";
import {
  awaitReplacementWorker,
  checkSupervisor,
  requireSupervisor,
} from "./replacement-worker.js";

export function daemonUpdateCommand(): Command {
  return addJsonAndDaemonHostOptions(
    new Command("update").description(
      "Install the latest daemon release on the selected host and restart its worker",
    ),
  )
    .option("--timeout <seconds>", "Replacement readiness deadline after installing (default: 600)")
    .action(withOutput(runUpdateCommand));
}

export async function runUpdateCommand(options: CommandOptions, _command: Command) {
  const target = options.daemonTarget;
  const timeout = parseTimeoutMs(options.timeout);
  const instance = await requireSupervisor(target);
  const client = await connectToDaemon({ target, instance: instance ?? undefined });
  const info = client.getLastServerInfoMessage();
  let workerPid: number;
  let installed: Awaited<ReturnType<typeof client.updateDaemon>>;
  try {
    if (info?.desktopManaged)
      throw {
        code: "DESKTOP_MANAGED",
        message: "Paseo Desktop manages this daemon. Update Paseo Desktop on the host.",
      };
    // COMPAT(daemonSelfUpdate): added in v0.1.93, remove gate after 2026-12-13.
    if (info?.features?.daemonSelfUpdate !== true)
      throw {
        code: "DAEMON_UPDATE_REQUIRED",
        message: "This host cannot update itself. Update it on the host.",
      };
    workerPid = (await client.getDaemonStatus({ includeProviders: false })).pid;
    await checkSupervisor(target, instance);
    if (isHumanOutput(options))
      client.on("daemon.update.progress", (message) => {
        process.stderr.write(`Update: ${message.payload.phase}\n`);
      });
    installed = await client.updateDaemon();
  } finally {
    await client.close();
  }
  if (!installed.success)
    throw {
      code: "DAEMON_UPDATE_FAILED",
      message: installed.error ?? "Package installation failed",
    };

  const replacement = await awaitReplacementWorker({
    target,
    instance,
    serverId: info?.serverId,
    workerPid,
    deadline: Date.now() + timeout,
  });
  if ("lastError" in replacement)
    throw {
      code: "UPDATE_NOT_CONFIRMED",
      message: `Package installed, but the replacement worker was not confirmed for ${describeDaemonTarget(
        target,
      )}. Last observation: ${String(replacement.lastError)}`,
    };
  const { version, pid } = replacement.status;
  if (!version || version !== installed.newVersion)
    throw {
      code: "UPDATE_NOT_CONFIRMED",
      message: `Expected installed version ${installed.newVersion ?? "unknown"}, but the replacement worker runs ${
        version ?? "unknown"
      }.`,
    };
  return {
    type: "single" as const,
    data: {
      action: "updated",
      target: describeDaemonTarget(target),
      previousVersion: installed.previousVersion,
      version,
      previousWorkerPid: workerPid,
      workerPid: pid,
    },
    schema: {
      idField: "action" as const,
      columns: [],
      renderHuman: () =>
        `Updated ${describeDaemonTarget(target)} from ${
          installed.previousVersion ?? "unknown"
        } to ${version}. Worker ${workerPid} → ${pid}.`,
    },
  };
}
