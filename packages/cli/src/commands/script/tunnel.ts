import { Command, InvalidArgumentError } from "commander";
import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import type { TunnelProviderInfo, WorkspaceScriptTunnel } from "@getpaseo/protocol/tunnels";
import {
  withOutput,
  type ListResult,
  type OutputSchema,
  type SingleResult,
} from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { connectToDaemon } from "../../utils/client.js";
import {
  connectWorkspaceScriptClient,
  toWorkspaceScriptCommandError,
  type WorkspaceScriptCommandOptions,
} from "./shared.js";

interface TunnelOptions extends WorkspaceScriptCommandOptions {
  provider?: string;
  yes?: boolean;
}

interface TunnelRow {
  workspaceId: string;
  scriptName: string;
  tunnel: WorkspaceScriptTunnel | null;
}

const providerSchema: OutputSchema<TunnelProviderInfo> = {
  idField: "id",
  columns: [
    { header: "ID", field: "id" },
    { header: "LABEL", field: "label" },
    { header: "STATUS", field: (row) => row.availability.status },
    {
      header: "DETAIL",
      field: (row) =>
        row.availability.status === "available"
          ? (row.availability.detail ?? "-")
          : row.availability.reason,
    },
  ],
};

const tunnelSchema: OutputSchema<TunnelRow> = {
  idField: "scriptName",
  columns: [
    { header: "SCRIPT", field: "scriptName" },
    { header: "PROVIDER", field: (row) => row.tunnel?.providerId ?? "-" },
    { header: "STATE", field: (row) => row.tunnel?.state ?? "closed" },
    { header: "URL", field: (row) => row.tunnel?.url ?? "-" },
    { header: "ERROR", field: (row) => row.tunnel?.error ?? "-" },
  ],
};

function toTunnelRow(workspaceId: string, script: WorkspaceScriptPayload): TunnelRow {
  return { workspaceId, scriptName: script.scriptName, tunnel: script.tunnel ?? null };
}

function requireNonEmpty(value: string): string {
  if (!value.trim()) throw new InvalidArgumentError("Expected a non-empty value");
  return value;
}

async function runProviders(
  options: WorkspaceScriptCommandOptions,
  _command: Command,
): Promise<ListResult<TunnelProviderInfo>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const payload = await client.listTunnelProviders();
    return { type: "list", data: payload.providers, schema: providerSchema };
  } finally {
    await client.close().catch(() => {});
  }
}

async function runList(options: TunnelOptions, _command: Command): Promise<ListResult<TunnelRow>> {
  const workspaceId = options.workspace;
  if (!workspaceId) throw new Error("--workspace is required");
  const client = await connectWorkspaceScriptClient(options.daemonTarget);
  try {
    if (client.getLastServerInfoMessage()?.features?.workspaceScriptTunnels !== true) {
      throw {
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to list workspace service tunnels.",
      };
    }
    const payload = await client.listWorkspaceScripts(workspaceId);
    if (payload.error) throw new Error(payload.error);
    const data = (payload.scripts ?? [])
      .filter((script) => script.tunnel)
      .map((script) => toTunnelRow(workspaceId, script));
    return { type: "list", data, schema: tunnelSchema };
  } catch (error) {
    throw toWorkspaceScriptCommandError("SCRIPT_TUNNEL_LIST_FAILED", "list script tunnels", error);
  } finally {
    await client.close().catch(() => {});
  }
}

async function runChange(
  scriptName: string,
  options: TunnelOptions,
  operation: "open" | "close",
): Promise<SingleResult<TunnelRow>> {
  const workspaceId = options.workspace;
  if (!workspaceId) throw new Error("--workspace is required");
  const providerId = options.provider;
  if (operation === "open" && (!providerId || !options.yes)) {
    throw {
      code: "TUNNEL_CONFIRMATION_REQUIRED",
      message: "Pass --provider <id> and --yes to confirm exposing this service.",
    };
  }

  const client = await connectWorkspaceScriptClient(options.daemonTarget);
  try {
    const input = { workspaceId, scriptName };
    const payload =
      operation === "open" && providerId
        ? await client.openWorkspaceScriptTunnel({ ...input, providerId })
        : await client.closeWorkspaceScriptTunnel(input);
    if (payload.error || !payload.script) {
      throw new Error(payload.error ?? "The host did not return script tunnel status");
    }
    return {
      type: "single",
      data: toTunnelRow(workspaceId, payload.script),
      schema: tunnelSchema,
    };
  } catch (error) {
    throw toWorkspaceScriptCommandError(
      "SCRIPT_TUNNEL_CHANGE_FAILED",
      operation + " script tunnel",
      error,
    );
  } finally {
    await client.close().catch(() => {});
  }
}

export function createScriptTunnelCommand(): Command {
  const tunnel = new Command("tunnel").description("Manage tunnels for running workspace services");
  addJsonAndDaemonHostOptions(
    tunnel.command("providers").description("List tunnel providers and availability"),
  ).action(withOutput(runProviders));
  addJsonAndDaemonHostOptions(
    tunnel
      .command("ls")
      .description("List tunnels in a workspace")
      .requiredOption("--workspace <id>", "Exact workspace ID", requireNonEmpty),
  ).action(withOutput(runList));
  addJsonAndDaemonHostOptions(
    tunnel
      .command("open")
      .description("Expose a running service through a tunnel provider")
      .argument("<name>", "Configured service name", requireNonEmpty)
      .requiredOption("--workspace <id>", "Exact workspace ID", requireNonEmpty)
      .requiredOption("--provider <id>", "Tunnel provider ID", requireNonEmpty)
      .option("--yes", "Confirm exposing the running service"),
  ).action(
    withOutput((name: string, options: TunnelOptions, _command: Command) =>
      runChange(name, options, "open"),
    ),
  );
  addJsonAndDaemonHostOptions(
    tunnel
      .command("close")
      .description("Close the service tunnel")
      .argument("<name>", "Configured service name", requireNonEmpty)
      .requiredOption("--workspace <id>", "Exact workspace ID", requireNonEmpty),
  ).action(
    withOutput((name: string, options: TunnelOptions, _command: Command) =>
      runChange(name, options, "close"),
    ),
  );
  return tunnel;
}
