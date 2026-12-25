import { Command } from "commander";
import type { CommandOptions, OutputSchema, ListResult, SingleResult } from "../../output/index.js";
import { withOutput } from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { parseDuration } from "../../utils/duration.js";
import {
  connectScheduleClient,
  toScheduleCommandError,
  toScheduleRow,
  type ScheduleRow,
} from "../schedule/shared.js";
import { scheduleSchema } from "../schedule/schema.js";

interface HeartbeatOptions extends CommandOptions {
  agent?: string;
  all?: boolean;
  cron?: string;
  timezone?: string;
  name?: string;
  maxRuns?: string;
  expiresIn?: string;
  replace?: boolean;
}

interface HeartbeatDeleteRow {
  id: string;
  status: "deleted";
}

const heartbeatDeleteSchema: OutputSchema<HeartbeatDeleteRow> = {
  idField: "id",
  columns: [
    { header: "ID", field: "id" },
    { header: "STATUS", field: "status" },
  ],
};

async function resolveTargetAgent(
  client: Awaited<ReturnType<typeof connectScheduleClient>>["client"],
  requested: string | undefined,
): Promise<{ id: string; archivedAt?: string | null }> {
  const agentId = (requested ?? process.env.PASEO_AGENT_ID)?.trim();
  if (!agentId) {
    throw new Error(
      requested === undefined
        ? "Pass --agent <id>, or run this command inside a Paseo agent"
        : "--agent needs an agent ID",
    );
  }
  const found = await client.fetchAgent({ agentId });
  if (!found) {
    throw new Error(`Agent ${agentId} is not available on the selected daemon`);
  }
  return found.agent;
}

async function requireHeartbeat(
  client: Awaited<ReturnType<typeof connectScheduleClient>>["client"],
  id: string,
): Promise<void> {
  const payload = await client.scheduleInspect({ id });
  if (payload.error || !payload.schedule) {
    throw new Error(payload.error ?? `Heartbeat not found: ${id}`);
  }
  if (payload.schedule.target.type !== "agent") {
    throw new Error(`Heartbeat not found: ${id}`);
  }
}

async function runCreateHeartbeat(
  prompt: string,
  options: HeartbeatOptions,
  _command: Command,
): Promise<SingleResult<ScheduleRow>> {
  const cron = options.cron?.trim();
  if (!cron) {
    throw new Error("--cron is required");
  }
  if (options.expiresIn) parseDuration(options.expiresIn);
  const { client } = await connectScheduleClient(options.daemonTarget);
  try {
    const agent = await resolveTargetAgent(client, options.agent);
    if (agent.archivedAt) throw new Error(`Agent ${agent.id} is archived`);
    const maxRuns = options.maxRuns ? Number.parseInt(options.maxRuns, 10) : undefined;
    if (maxRuns !== undefined && (!Number.isSafeInteger(maxRuns) || maxRuns <= 0)) {
      throw new Error("--max-runs must be a positive integer");
    }
    const payload = await client.scheduleCreate({
      prompt: prompt.trim(),
      cadence: {
        type: "cron",
        expression: cron,
        ...(options.timezone?.trim() ? { timezone: options.timezone.trim() } : {}),
      },
      target: { type: "agent", agentId: agent.id },
      ...(options.replace ? { replaceExisting: true } : {}),
      ...(options.name?.trim() ? { name: options.name.trim() } : {}),
      ...(maxRuns ? { maxRuns } : {}),
      ...(options.expiresIn ? { expiresIn: options.expiresIn } : {}),
    });
    if (payload.error || !payload.schedule) {
      throw new Error(payload.error ?? "Heartbeat creation failed");
    }
    return { type: "single", data: toScheduleRow(payload.schedule), schema: scheduleSchema };
  } catch (error) {
    throw toScheduleCommandError("HEARTBEAT_CREATE_FAILED", "create heartbeat", error);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function runUpdateHeartbeat(
  id: string,
  options: HeartbeatOptions,
  _command: Command,
): Promise<SingleResult<ScheduleRow>> {
  const cron = options.cron?.trim();
  if (!cron) {
    throw new Error("--cron is required");
  }
  const { client } = await connectScheduleClient(options.daemonTarget);
  try {
    await requireHeartbeat(client, id);
    const payload = await client.scheduleUpdate({
      id,
      cadence: {
        type: "cron",
        expression: cron,
        ...(options.timezone?.trim() ? { timezone: options.timezone.trim() } : {}),
      },
    });
    if (payload.error || !payload.schedule) {
      throw new Error(payload.error ?? `Heartbeat update failed: ${id}`);
    }
    return { type: "single", data: toScheduleRow(payload.schedule), schema: scheduleSchema };
  } catch (error) {
    throw toScheduleCommandError("HEARTBEAT_UPDATE_FAILED", "update heartbeat", error);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function runDeleteHeartbeat(
  id: string,
  options: HeartbeatOptions,
  _command: Command,
): Promise<SingleResult<HeartbeatDeleteRow>> {
  const { client } = await connectScheduleClient(options.daemonTarget);
  try {
    await requireHeartbeat(client, id);
    const payload = await client.scheduleDelete({ id });
    if (payload.error) {
      throw new Error(payload.error);
    }
    return {
      type: "single",
      data: { id: payload.scheduleId, status: "deleted" },
      schema: heartbeatDeleteSchema,
    };
  } catch (error) {
    throw toScheduleCommandError("HEARTBEAT_DELETE_FAILED", "delete heartbeat", error);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function runListHeartbeats(
  options: HeartbeatOptions,
  _command: Command,
): Promise<ListResult<ScheduleRow>> {
  const { client } = await connectScheduleClient(options.daemonTarget);
  try {
    if (options.all && options.agent !== undefined)
      throw new Error("Use --all or --agent, not both");
    const agent = options.all ? null : await resolveTargetAgent(client, options.agent);
    const payload = await client.scheduleList();
    if (payload.error) throw new Error(payload.error);
    const schedules = payload.schedules.filter(
      ({ target }) => target.type === "agent" && (agent === null || target.agentId === agent.id),
    );
    return { type: "list", data: schedules.map(toScheduleRow), schema: scheduleSchema };
  } catch (error) {
    throw toScheduleCommandError("HEARTBEAT_LIST_FAILED", "list heartbeats", error);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function runHeartbeatState(
  id: string,
  options: HeartbeatOptions,
  operation: "pause" | "resume",
): Promise<SingleResult<ScheduleRow>> {
  const { client } = await connectScheduleClient(options.daemonTarget);
  try {
    await requireHeartbeat(client, id);
    const payload =
      operation === "pause"
        ? await client.schedulePause({ id })
        : await client.scheduleResume({ id });
    if (payload.error || !payload.schedule)
      throw new Error(payload.error ?? `Failed to ${operation} heartbeat: ${id}`);
    return { type: "single", data: toScheduleRow(payload.schedule), schema: scheduleSchema };
  } catch (error) {
    throw toScheduleCommandError("HEARTBEAT_STATE_FAILED", `${operation} heartbeat`, error);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function runHeartbeatOnce(
  id: string,
  options: HeartbeatOptions,
  _command: Command,
): Promise<SingleResult<ScheduleRow>> {
  const { client } = await connectScheduleClient(options.daemonTarget);
  try {
    await requireHeartbeat(client, id);
    const payload = await client.scheduleRunOnce({ id });
    if (payload.error || !payload.schedule) {
      throw new Error(payload.error ?? `Failed to run heartbeat: ${id}`);
    }
    const run = payload.schedule.runs.at(-1);
    if (run?.status !== "succeeded") {
      throw new Error(run?.error ?? "The heartbeat did not complete successfully.");
    }
    return { type: "single", data: toScheduleRow(payload.schedule), schema: scheduleSchema };
  } catch (error) {
    throw toScheduleCommandError("HEARTBEAT_RUN_ONCE_FAILED", "run heartbeat once", error);
  } finally {
    await client.close().catch(() => undefined);
  }
}

export function createHeartbeatCommand(): Command {
  const heartbeat = new Command("heartbeat").description("Manage agent heartbeats");
  addJsonAndDaemonHostOptions(
    heartbeat
      .command("create")
      .description("Create a recurring prompt for an agent")
      .argument("<prompt>", "Prompt to send")
      .requiredOption("--cron <expr>", "Five-field cron cadence")
      .option("--agent <id>", "Agent to prompt (default: the current agent)")
      .option("--timezone <iana>", "IANA time zone")
      .option("--name <name>", "Heartbeat name")
      .option("--max-runs <n>", "Maximum number of runs")
      .option("--expires-in <duration>", "Time to live (e.g., 30s, 5m, 1h, 7d)")
      .option("--replace", "Replace the target agent's heartbeat with the same name"),
  ).action(withOutput(runCreateHeartbeat));
  addJsonAndDaemonHostOptions(
    heartbeat
      .command("update")
      .description("Change a heartbeat cron cadence")
      .argument("<id>", "Heartbeat ID")
      .requiredOption("--cron <expr>", "Five-field cron cadence")
      .option("--timezone <iana>", "IANA time zone"),
  ).action(withOutput(runUpdateHeartbeat));
  addJsonAndDaemonHostOptions(
    heartbeat.command("delete").description("Delete a heartbeat").argument("<id>", "Heartbeat ID"),
  ).action(withOutput(runDeleteHeartbeat));
  addJsonAndDaemonHostOptions(
    heartbeat
      .command("ls")
      .description("List an agent's heartbeats")
      .option("--agent <id>", "Agent to list (default: the current agent)")
      .option("--all", "List every agent's heartbeats"),
  ).action(withOutput(runListHeartbeats));
  addJsonAndDaemonHostOptions(
    heartbeat
      .command("run-once")
      .description("Run a heartbeat immediately")
      .argument("<id>", "Heartbeat ID"),
  ).action(withOutput(runHeartbeatOnce));
  for (const operation of ["pause", "resume"] as const) {
    addJsonAndDaemonHostOptions(
      heartbeat
        .command(operation)
        .description(`${operation} a heartbeat`)
        .argument("<id>", "Heartbeat ID"),
    ).action(
      withOutput((id: string, options: HeartbeatOptions, _command: Command) =>
        runHeartbeatState(id, options, operation),
      ),
    );
  }
  return heartbeat;
}
