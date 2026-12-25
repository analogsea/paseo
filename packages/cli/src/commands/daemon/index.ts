import { daemonLogsCommand } from "./logs.js";
import { daemonDiagnosticsCommand } from "./diagnostics.js";
import { Command } from "commander";
import { startCommand, daemonRunCommand } from "./start.js";
import { daemonStatusCommand } from "./status.js";
import { daemonStopCommand } from "./stop.js";
import { daemonRestartCommand } from "./restart.js";
import { runSetPasswordCommand } from "./set-password.js";
import { pairCommand } from "./pair.js";
import { daemonReloadCommand } from "./reload.js";
import { daemonConfigCommand } from "./config.js";
import { daemonNotificationRulesCommand } from "./notifications-rules.js";
import { daemonUpdateCommand } from "./update.js";
import { daemonClientsCommand } from "./clients.js";
import { daemonTailscaleCommand } from "./tailscale.js";
import { withOutput } from "../../output/index.js";
import { addJsonOption, addLocalDefaultDaemonOptions } from "../../utils/command-options.js";

export function createDaemonCommand(): Command {
  const daemon = new Command("daemon").description("Manage the Paseo daemon");
  for (const command of [
    startCommand(),
    daemonRunCommand(),
    daemonStatusCommand(),
    daemonDiagnosticsCommand(),
    daemonLogsCommand(),
    daemonStopCommand(),
    daemonRestartCommand(),
    daemonReloadCommand(),
    daemonUpdateCommand(),
    daemonClientsCommand(),
    daemonTailscaleCommand(),
    pairCommand(),
    daemonConfigCommand(),
    daemonNotificationRulesCommand(),
  ])
    daemon.addCommand(command);
  addJsonOption(
    addLocalDefaultDaemonOptions(
      daemon
        .command("set-password")
        .description(
          "Set, change, or remove the daemon password (with --host, PASEO_PASSWORD is the current one)",
        )
        .option("--remove", "Remove the daemon password"),
    ),
  ).action(withOutput(runSetPasswordCommand));
  return daemon;
}
