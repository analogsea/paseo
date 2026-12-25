import type { Command } from "commander";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import { resolveCallerAgentId } from "../../utils/caller-agent.js";
import { resolvePromptInput } from "../../utils/prompt-input.js";
import type { CommandOptions, OutputSchema, SingleResult } from "../../output/index.js";

interface ClearOptions extends CommandOptions {
  prompt?: string;
  promptFile?: string;
}
interface ClearResult {
  agentId: string;
  workspaceId: string;
  archivedAgentId: string;
  status: "running" | "idle";
}
const schema: OutputSchema<ClearResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId" },
    { header: "STATUS", field: "status" },
    { header: "ARCHIVED", field: "archivedAgentId" },
  ],
};

export function addClearOptions(command: Command): Command {
  return command
    .description("Archive an agent and start a fresh one with the same settings, like /clear")
    .argument("<id>", "Agent ID, prefix, or full session ID")
    .argument("[prompt]", "First message for the new agent (default: leave it idle)")
    .option("--prompt <text>", "Provide the first message as a flag")
    .option("--prompt-file <path>", "Read the first message from a UTF-8 text file (- for stdin)");
}

/** The runtime settings the app carries into the draft that replaces a cleared chat. */
function sameSettings(agent: AgentSnapshotPayload) {
  const runtime = agent.runtimeInfo;
  return {
    provider: agent.provider,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId,
    modeId: agent.currentModeId ?? runtime?.modeId ?? undefined,
    model: agent.model ?? runtime?.model ?? undefined,
    thinkingOptionId: agent.thinkingOptionId ?? runtime?.thinkingOptionId ?? undefined,
    providerOptions: { ...agent.options },
  };
}

export async function runClearCommand(
  id: string,
  promptArgument: string | undefined,
  options: ClearOptions,
  _command: Command,
): Promise<SingleResult<ClearResult>> {
  const hasPrompt = [promptArgument, options.prompt, options.promptFile].some(
    (value) => value !== undefined,
  );
  const initialPrompt = hasPrompt
    ? await resolvePromptInput({
        promptArgument,
        promptOption: options.prompt,
        promptFile: options.promptFile,
      })
    : undefined;
  const agentId = id.trim();
  if (!agentId) throw { code: "INVALID_ARGUMENT", message: "Name an agent to clear." };
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const agent = (await client.fetchAgent({ agentId }))?.agent;
    if (!agent) throw { code: "AGENT_NOT_FOUND", message: `No agent found matching: ${id}` };
    if (agent.archivedAt || !agent.workspaceId)
      throw { code: "AGENT_NOT_ACTIVE", message: "Choose an active agent in a workspace." };
    const workspace = await client.fetchWorkspace(agent.workspaceId);
    // A new agent starts at the workspace root unless told otherwise. Remote workspaces fix the directory.
    const nested = workspace && !workspace.execution && workspace.workspaceDirectory !== agent.cwd;
    const callerAgentId = await resolveCallerAgentId(client);
    // The new agent comes first: archiving the last agent would archive the workspace too.
    const created = await client.createAgent({
      ...sameSettings(agent),
      ...(callerAgentId ? { callerAgentId, notifyOnFinish: false } : {}),
      ...(nested ? { runtimeCwd: agent.cwd } : {}),
      relationship: "detached",
      ...(initialPrompt ? { initialPrompt } : {}),
    });
    try {
      await client.archiveAgent(agent.id);
    } catch (error) {
      throw {
        code: "ARCHIVE_FAILED",
        message: `Started ${created.id}, but ${agent.id} could not be archived.`,
        details: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      type: "single",
      data: {
        agentId: created.id,
        workspaceId: agent.workspaceId,
        archivedAgentId: agent.id,
        status: initialPrompt ? "running" : "idle",
      },
      schema,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}
