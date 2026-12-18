import type { Command } from "commander";
import { requireExactAgentId } from "../../utils/agent-target.js";
import {
  findAgentsByProviderSessionId,
  formatAmbiguousProviderSessionIdError,
  type ProviderSessionIdCandidate,
} from "@getpaseo/protocol/agent-provider-session-id";
import { connectToDaemon } from "../../utils/client.js";
import type {
  CommandError,
  CommandOptions,
  OutputSchema,
  SingleResult,
} from "../../output/index.js";

export interface AgentCloseResult {
  agentId: string;
  status: "closed";
}

const closeSchema: OutputSchema<AgentCloseResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId" },
    { header: "STATUS", field: "status" },
  ],
};

export function addCloseOptions(cmd: Command): Command {
  return cmd
    .description("Close an agent session while preserving its history")
    .argument("<id>", "Agent ID, unambiguous ID prefix, or full session ID")
    .option("--exact", "Require a full Paseo agent UUID and disable fallbacks");
}

export async function runCloseCommand(
  agentIdArg: string,
  options: CommandOptions & { exact?: boolean },
  _command?: Command,
): Promise<SingleResult<AgentCloseResult>> {
  const idQuery = agentIdArg.trim();
  if (!idQuery) {
    throw {
      code: "MISSING_AGENT_ID",
      message: "Agent ID is required",
      details: "Usage: paseo agent close <id-or-prefix>",
    } satisfies CommandError;
  }

  if (options.exact) await requireExactAgentId(idQuery);
  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    // COMPAT(agentClose): added in v0.11.2, remove gate after 2027-04-10 once daemon floor >= v0.11.2.
    if (client.getLastServerInfoMessage()?.features?.agentClose !== true) {
      throw {
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to close agent sessions.",
        details: "The connected daemon does not advertise agentClose support.",
      } satisfies CommandError;
    }

    let agentId = idQuery;
    if (!options.exact) {
      const agents: ProviderSessionIdCandidate[] = [];
      let cursor: string | undefined;
      do {
        const payload = await client.fetchAgentHistory({
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        agents.push(...payload.entries.map((entry) => entry.agent));
        cursor = payload.pageInfo.nextCursor ?? undefined;
      } while (cursor);
      agentId = resolveCloseAgentId(idQuery, agents);
    }
    await client.closeAgent(agentId);

    return {
      type: "single",
      data: { agentId, status: "closed" },
      schema: closeSchema,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

function resolveCloseAgentId(idArg: string, agents: ProviderSessionIdCandidate[]): string {
  const agentIds = agents.map((agent) => agent.id);
  const exactMatch = agentIds.find((agentId) => agentId === idArg);
  if (exactMatch) return exactMatch;

  const sessionMatches = findAgentsByProviderSessionId(agents, idArg);
  if (sessionMatches.length === 1 && sessionMatches[0]) return sessionMatches[0].id;
  if (sessionMatches.length > 1) {
    throw {
      code: "AMBIGUOUS_AGENT_ID",
      message: formatAmbiguousProviderSessionIdError(idArg, sessionMatches),
    } satisfies CommandError;
  }

  const prefixMatches = [
    ...new Set(agentIds.filter((agentId) => agentId.toLowerCase().startsWith(idArg.toLowerCase()))),
  ];
  if (prefixMatches.length === 1 && prefixMatches[0]) return prefixMatches[0];
  if (prefixMatches.length > 1) {
    throw {
      code: "AMBIGUOUS_AGENT_ID",
      message: `Agent ID prefix is ambiguous: ${idArg}`,
      details: `Matches: ${prefixMatches.join(", ")}`,
    } satisfies CommandError;
  }

  throw {
    code: "AGENT_NOT_FOUND",
    message: `No agent found matching: ${idArg}`,
    details: "Use `paseo ls` to list available agents.",
  } satisfies CommandError;
}
