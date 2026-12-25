import { Command } from "commander";
import type { DaemonGetStatusResponse } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import {
  withOutput,
  type CommandOptions,
  type OutputSchema,
  type SingleResult,
} from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { requireFeature } from "../git/run.js";

type TailscaleStatus = NonNullable<DaemonGetStatusResponse["payload"]["tailscale"]>;
interface TailscaleResult extends Omit<TailscaleStatus, "state"> {
  /** `disconnected`: turning Tailscale off cut the connection that would have carried the answer. */
  state: TailscaleStatus["state"] | "disconnected";
}

const schema: OutputSchema<TailscaleResult> = {
  idField: "state",
  columns: [],
  renderHuman: (result) => {
    const status = result.data as TailscaleResult;
    if (status.state === "disconnected")
      return "Requested. The connection used Tailscale and closed; check the host over another address.";
    return `Tailscale: ${status.state}${status.address ? ` (${status.address})` : ""}`;
  },
};

export function daemonTailscaleCommand(): Command {
  const tailscale = new Command("tailscale").description(
    "Show or change whether the daemon accepts Tailscale connections",
  );
  addJsonAndDaemonHostOptions(
    tailscale.command("status").description("Show the Tailscale state and address"),
  ).action(withOutput(runTailscaleStatus));
  addJsonAndDaemonHostOptions(
    tailscale.command("on").description("Accept connections over Tailscale"),
  ).action(
    withOutput((options: CommandOptions, _command: Command) => runTailscaleSet(true, options)),
  );
  addJsonAndDaemonHostOptions(
    tailscale
      .command("off")
      .description("Stop accepting connections over Tailscale")
      .option("--yes", "Confirm even if it disconnects this CLI"),
  ).action(
    withOutput((options: CommandOptions, _command: Command) => runTailscaleSet(false, options)),
  );
  return tailscale;
}

export async function runTailscaleStatus(
  options: CommandOptions,
  _command: Command,
): Promise<SingleResult<TailscaleResult>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    // COMPAT(tailscale): added in v0.16.0, remove after 2027-05-25 once daemon floor >= v0.16.0.
    requireFeature(client, "tailscale");
    const { tailscale } = await client.getDaemonStatus({ includeProviders: false });
    if (!tailscale) throw new Error("Host did not report Tailscale status");
    return { type: "single", data: tailscale, schema };
  } finally {
    await client.close();
  }
}

export async function runTailscaleSet(
  enabled: boolean,
  options: CommandOptions & { yes?: boolean },
): Promise<SingleResult<TailscaleResult>> {
  const confirmed = !enabled && options.yes === true;
  const client = await connectToDaemon({ target: options.daemonTarget });
  let cutsConnection = false;
  try {
    requireFeature(client, "tailscale");
    if (confirmed) {
      const { tailscale } = await client.getDaemonStatus({ includeProviders: false });
      cutsConnection = tailscale?.disconnectsCurrentConnection === true;
    }
    const result = await client.setTailscaleEnabled(enabled, confirmed);
    if (result.confirmationRequired)
      throw {
        code: "TAILSCALE_CONFIRMATION_REQUIRED",
        message:
          "This CLI is connected over Tailscale, so turning it off disconnects it. Pass --yes to continue.",
      };
    return { type: "single", data: result.tailscale, schema };
  } catch (error) {
    if (cutsConnection && (error as { code?: string } | null)?.code === "DAEMON_CONNECTION_LOST")
      return { type: "single", data: { state: "disconnected", ip: null, address: null }, schema };
    throw error;
  } finally {
    await client.close();
  }
}
