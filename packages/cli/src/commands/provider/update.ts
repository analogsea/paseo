import type { Command } from "commander";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ProviderInstallationUpdate } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import type { CommandOptions, OutputSchema, SingleResult } from "../../output/index.js";
import { parseTimeoutMs } from "../daemon/local-daemon.js";
import { requireFeature } from "../git/run.js";

type Installation = Awaited<
  ReturnType<DaemonClient["inspectProviderInstallation"]>
>["installation"];
type UpdateCheck = Awaited<ReturnType<DaemonClient["checkProviderUpdates"]>>["updateCheck"];

interface ProviderUpdateResult {
  provider: string;
  installation: Installation;
  /** Set by --check. Null when the provider cannot check for updates. */
  updateCheck?: UpdateCheck;
  /** Set when an update ran. */
  update?: ProviderInstallationUpdate;
}

const schema: OutputSchema<ProviderUpdateResult> = {
  idField: "provider",
  columns: [],
  renderHuman: (result) => {
    const { provider, installation, updateCheck, update } = result.data as ProviderUpdateResult;
    const lines = [`${provider}: ${describeInstallation(installation)}`];
    if (updateCheck !== undefined) lines.push(`Update: ${describeCheck(updateCheck)}`);
    if (update) {
      lines.push(...update.output.map((entry) => entry.text.trimEnd()));
      lines.push(("message" in update.operation && update.operation.message) || "Updated.");
    }
    return lines.join("\n");
  },
};

function describeInstallation(installation: Installation): string {
  const inspection = installation?.inspection;
  if (!inspection) return "installation not reported";
  if (inspection.status === "installed") return `installed ${inspection.version ?? ""}`.trimEnd();
  if (inspection.status === "not_installed") return "not installed";
  return inspection.message;
}

function describeCheck(check: UpdateCheck): string {
  if (!check) return "this provider cannot check for updates";
  const detail =
    check.status === "available" ? (check.versions?.join(", ") ?? check.message) : undefined;
  const message = "message" in check ? check.message : undefined;
  return [check.status, detail ?? message].filter(Boolean).join(": ");
}

export async function runProviderUpdateCommand(
  providerArg: string,
  options: CommandOptions & { check?: boolean; timeout?: string },
  _command: Command,
): Promise<SingleResult<ProviderUpdateResult>> {
  const provider = providerArg.trim().toLowerCase();
  const timeoutMs = parseTimeoutMs(options.timeout);
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    // COMPAT(providerInstallation): added in v0.17.0, remove gate after 2027-05-13.
    requireFeature(client, "providerInstallation");
    const installation = await inspect(client, provider);
    if (options.check) {
      const checked =
        installation?.inspection?.status === "installed"
          ? await client.checkProviderUpdates(provider, { refresh: true })
          : null;
      if (checked?.error) throw new Error(checked.error);
      const data = { provider, installation, updateCheck: checked?.updateCheck ?? null };
      const failed =
        installation?.inspection?.status === "error" || data.updateCheck?.status === "error";
      return { type: "single", data, schema, ...(failed ? { exitCode: 1 as const } : {}) };
    }
    if (!installation?.canUpdate)
      throw {
        code: "PROVIDER_UPDATE_UNAVAILABLE",
        message: `${provider} cannot update itself through Paseo.${
          installation?.updateUrl ? ` See ${installation.updateUrl}` : ""
        }`,
      };
    const update = await runUpdate(client, provider, timeoutMs);
    if (update.operation.status === "failed")
      throw {
        code: "PROVIDER_UPDATE_FAILED",
        message: update.operation.message,
        details: update.output.map((entry) => entry.text).join(""),
      };
    return {
      type: "single",
      data: { provider, installation: await inspect(client, provider), update },
      schema,
    };
  } finally {
    await client.close();
  }
}

async function inspect(client: DaemonClient, provider: string): Promise<Installation> {
  const result = await client.inspectProviderInstallation(provider, { refresh: true });
  if (result.error) throw new Error(result.error);
  return result.installation;
}

/** Starts the update, or joins the one already running, and follows it until it settles. */
async function runUpdate(
  client: DaemonClient,
  provider: string,
  timeoutMs: number,
): Promise<ProviderInstallationUpdate> {
  // Keyed by operation: another client can start the next update before ours is matched.
  const seen = new Map<string, ProviderInstallationUpdate>();
  let operationId: string | undefined;
  let resolve!: (update: ProviderInstallationUpdate) => void;
  let reject!: (error: unknown) => void;
  const settled = new Promise<ProviderInstallationUpdate>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  // A rejection can arrive while the start request is still pending.
  settled.catch(() => undefined);
  const settle = () => {
    const update = operationId === undefined ? undefined : seen.get(operationId);
    if (update && update.operation.status !== "running") resolve(update);
  };
  // Observe before starting so a fast update cannot finish unseen.
  const observation = client.observeProviderUpdates(provider);
  const detach = observation.subscribe({
    snapshot: (response) => {
      if (response.update) seen.set(response.update.operation.id, response.update);
      settle();
    },
    update: (message) => {
      if (message.type !== "provider.installation.update.progress") return;
      const { operation, output } = message.payload;
      const earlier = seen.get(operation.id);
      seen.set(operation.id, {
        ...earlier,
        operation,
        output: [...(earlier?.output ?? []), ...output],
      });
      settle();
    },
    error: (error) => reject(error),
  });
  const stopWatching = client.subscribeConnectionStatus((status) => {
    if (status.status === "disconnected" || status.status === "disposed")
      reject({
        code: "DAEMON_CONNECTION_LOST",
        message: `Lost the host while updating ${provider}. The update may still be running.`,
      });
  });
  const timer = setTimeout(
    () =>
      reject({
        code: "PROVIDER_UPDATE_TIMEOUT",
        message: `${provider} did not finish updating in time. If it is still running, the same command rejoins it.`,
      }),
    timeoutMs,
  );
  let ended = false;
  const start = async () => {
    await observation.ready;
    // The deadline or a disconnect may have ended the command while this waited.
    if (ended) return settled;
    const started = await client.updateProvider(provider);
    if (started.error || !started.update)
      throw new Error(started.error ?? `The host did not start updating ${provider}.`);
    operationId = started.update.operation.id;
    if (!seen.has(operationId)) seen.set(operationId, started.update);
    settle();
    return settled;
  };
  try {
    return await Promise.race([settled, start()]);
  } finally {
    ended = true;
    clearTimeout(timer);
    stopWatching();
    detach();
    // Not awaited: it waits for a stalled subscription, and closing the client ends it anyway.
    void observation.release().catch(() => undefined);
  }
}
