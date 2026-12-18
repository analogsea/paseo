import { resolveAgentTarget } from "../../utils/agent-target.js";
import { Command } from "commander";
import { renderTable } from "../../output/table.js";
import { getErrorMessage } from "../../utils/errors.js";
import { connectToDaemon } from "../../utils/client.js";
import { isSameOrDescendantPath } from "../../utils/paths.js";
import type {
  CommandOptions,
  SingleResult,
  OutputSchema,
  CommandError,
} from "../../output/index.js";

/** Result type for agent stop command */
export interface StopResult {
  stoppedCount: number;
  agentIds: string[];
  success?: boolean;
  results?: StopTargetResult[];
}

export interface StopTargetResult {
  agentId: string;
  cancelled?: boolean;
  error?: string;
}

/** Schema for stop command output */
export const stopSchema: OutputSchema<StopResult> = {
  // For quiet mode, output the stopped agent IDs (one per line)
  idField: (item) => item.agentIds.join("\n"),
  columns: [{ header: "INTERRUPTED", field: "stoppedCount" }],
  renderHuman: (result, options) => {
    const errors =
      result.type === "single"
        ? (result.data.results ?? []).filter((target) => target.error !== undefined)
        : [];
    return [
      renderTable(result, options),
      ...errors.map((target) => `Failed to stop agent ${target.agentId}: ${target.error}`),
    ].join("\n");
  },
};

export function addStopOptions(cmd: Command): Command {
  return cmd
    .description("Interrupt an agent if it is running (no-op for idle agents)")
    .argument("[id]", "Agent ID, prefix, or full session ID - optional if --all or --cwd specified")
    .option("--all", "Stop all agents")
    .option("--cwd <path>", "Stop all agents in directory")
    .option("--exact", "Require one full Paseo agent UUID and disable fallbacks");
}

export interface AgentStopOptions extends CommandOptions {
  all?: boolean;
  exact?: boolean;
  cwd?: string;
}

export type AgentStopResult = SingleResult<StopResult>;

async function cancelStopTarget(
  client: Awaited<ReturnType<typeof connectToDaemon>>,
  agentId: string,
) {
  try {
    const cancelled = await client.cancelAgent(agentId);
    if (typeof cancelled !== "boolean") {
      throw new Error("Daemon did not report whether the agent run was cancelled");
    }
    return { ok: true as const, id: agentId, cancelled };
  } catch (err) {
    const message = getErrorMessage(err);
    return { ok: false as const, id: agentId, message };
  }
}

function collectStopResults(
  stopResults: Awaited<ReturnType<typeof cancelStopTarget>>[],
  singleTarget: boolean,
): StopResult {
  const agentIds: string[] = [];
  const results: StopTargetResult[] = [];
  for (const result of stopResults) {
    if (!result.ok) {
      if (singleTarget) {
        throw {
          code: "STOP_AGENT_FAILED",
          message: `Failed to stop agent ${result.id}: ${result.message}`,
        } satisfies CommandError;
      }
      process.exitCode = 1;
      results.push({ agentId: result.id, error: result.message });
      continue;
    }
    results.push({ agentId: result.id, cancelled: result.cancelled });
    if (result.cancelled) agentIds.push(result.id);
  }
  return {
    stoppedCount: agentIds.length,
    agentIds,
    ...(singleTarget && results[0]?.cancelled !== undefined
      ? { success: results[0].cancelled }
      : {}),
    ...(singleTarget ? {} : { results }),
  };
}

async function resolveStopTargets(
  client: Awaited<ReturnType<typeof connectToDaemon>>,
  options: AgentStopOptions,
  id?: string,
) {
  const { all, cwd, exact } = options;
  if (id && !all && !cwd) {
    const ids = [await resolveAgentTarget(client, id, exact)];
    return { ids, singleTarget: true };
  }
  const { entries } = await client.fetchAgents({ filter: { includeArchived: true } });
  const ids = entries
    .map(({ agent }) => agent)
    .filter((agent) => !agent.archivedAt && (all || isSameOrDescendantPath(cwd!, agent.cwd)))
    .map((agent) => agent.id);
  return { ids, singleTarget: false };
}

export async function runStopCommand(
  id: string | undefined,
  options: AgentStopOptions,
  _command: Command,
): Promise<AgentStopResult> {
  if (options.exact && (!id || options.all || options.cwd)) {
    throw { code: "INVALID_ARGUMENT", message: "--exact requires one agent ID." };
  }
  // Validate arguments - need either an id, --all, or --cwd
  if (!id && !options.all && !options.cwd) {
    const error: CommandError = {
      code: "MISSING_ARGUMENT",
      message: "Agent ID required unless --all or --cwd is specified",
      details: "Usage: paseo agent stop <id> | --all | --cwd <path>",
    };
    throw error;
  }

  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    // COMPAT(agentCancelOutcome): added in v0.11.2; remove gate after 2027-04-10.
    if (client.getLastServerInfoMessage()?.features?.agentCancelOutcome !== true) {
      throw {
        code: "UNSUPPORTED_DAEMON_FEATURE",
        message: "Agent stop requires a daemon that reports cancellation outcomes.",
        details: "Update the daemon and try again.",
      } satisfies CommandError;
    }

    const { ids, singleTarget } = await resolveStopTargets(client, options, id);
    const stopResults = await Promise.all(ids.map((agentId) => cancelStopTarget(client, agentId)));
    const data = collectStopResults(stopResults, singleTarget);

    await client.close();

    return {
      type: "single",
      data,
      schema: stopSchema,
    };
  } catch (err) {
    await client.close().catch(() => {});
    // Re-throw if it's already a CommandError
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "STOP_AGENT_FAILED",
      message: `Failed to stop agent(s): ${message}`,
    };
    throw error;
  }
}
