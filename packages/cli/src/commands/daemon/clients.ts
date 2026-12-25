import { Command } from "commander";
import type { DaemonSessionSummary } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import {
  withOutput,
  type CommandOptions,
  type ListResult,
  type OutputSchema,
} from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { requireFeature } from "../git/run.js";

const schema: OutputSchema<DaemonSessionSummary> = {
  idField: "sessionId",
  columns: [
    {
      header: "NAME",
      field: (row) =>
        (row.name ?? row.deviceModel ?? row.browserName ?? "-") +
        (row.isCurrentSession ? " (this CLI)" : ""),
    },
    { header: "CLIENT", field: (row) => row.appKind ?? row.clientType },
    { header: "PLATFORM", field: (row) => row.osName ?? row.platform ?? "-" },
    { header: "VERSION", field: (row) => row.appVersion ?? "-" },
    { header: "TRANSPORT", field: "transport" },
    { header: "ADDRESS", field: (row) => row.remoteIp ?? "-" },
    { header: "SOCKETS", field: "socketCount" },
    { header: "CONNECTED", field: "connectedAt" },
  ],
};

export function daemonClientsCommand(): Command {
  return addJsonAndDaemonHostOptions(
    new Command("clients").description("List devices and sessions connected to the daemon now"),
  ).action(withOutput(runClientsCommand));
}

export async function runClientsCommand(
  options: CommandOptions,
  _command: Command,
): Promise<ListResult<DaemonSessionSummary>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    // COMPAT(connectedClients): added in v0.19.0, remove gate after 2027-06-01.
    requireFeature(client, "connectedClients");
    const { sessions } = await client.listConnectedClients();
    return { type: "list", data: sessions, schema };
  } finally {
    await client.close();
  }
}
