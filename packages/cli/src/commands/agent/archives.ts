import type { Command } from "commander";
import type { CommandOptions, OutputSchema, SingleResult } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";

interface AgentArchiveOptions extends CommandOptions {
  workspace?: string;
  query?: string;
  background?: boolean;
  limit?: string;
  cursor?: string;
}

interface ArchivedAgent {
  agentId: string;
  workspaceId: string | null;
  title: string | null;
  provider: string;
  archivedAt: string;
}

interface AgentArchivePage {
  serverId: string;
  agents: ArchivedAgent[];
  nextCursor: string | null;
  searchTruncated: boolean;
}

const archiveSchema: OutputSchema<AgentArchivePage> = {
  idField: ({ agents }) => agents.map(({ agentId }) => agentId).join("\n"),
  columns: [],
  renderHuman: (result, options) => {
    if (result.type !== "single") return "";
    const { serverId, agents, nextCursor, searchTruncated } = result.data;
    return [
      ...(options.noHeaders
        ? []
        : [`Host ${serverId}`, "AGENT ID  WORKSPACE ID  ARCHIVED AT  TITLE"]),
      ...agents.map(
        (row) =>
          `${row.agentId}  ${row.workspaceId ?? "-"}  ${row.archivedAt}  ${row.title ?? "-"}`,
      ),
      ...(nextCursor ? [`Next cursor: ${nextCursor}`] : []),
      ...(searchTruncated
        ? ["Search was truncated on the host. Narrow the query to see more matches."]
        : []),
    ].join("\n");
  },
};

export async function runAgentArchives(
  options: AgentArchiveOptions,
  _command: Command,
): Promise<SingleResult<AgentArchivePage>> {
  const limit = Number(options.limit ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw { code: "INVALID_ARCHIVE_LIMIT", message: "--limit must be an integer from 1 to 200." };
  }
  if (options.workspace !== undefined && !options.workspace.trim()) {
    throw { code: "INVALID_WORKSPACE_ID", message: "--workspace requires an exact workspace id." };
  }
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const info = client.getLastServerInfoMessage();
    // COMPAT(archivedAgentsFilter): added in v0.21.0, remove gate after 2027-06-08.
    if (!info?.features?.archivedAgentsFilter) {
      throw {
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to search archived agents.",
      };
    }
    const { entries, pageInfo, searchTruncated } = await client.fetchAgentHistory({
      filter: {
        workspaceId: options.workspace,
        archivedOnly: true,
        excludeSubagents: true,
        includeBackground: options.background,
      },
      search: options.query?.trim(),
      sort: [{ key: "archived_at", direction: "desc" }],
      page: { limit, cursor: options.cursor },
    });
    const agents = entries.flatMap(({ agent }) =>
      agent.archivedAt
        ? [
            {
              agentId: agent.id,
              workspaceId: agent.workspaceId ?? null,
              title: agent.title ?? null,
              provider: agent.provider,
              archivedAt: agent.archivedAt,
            },
          ]
        : [],
    );
    return {
      type: "single",
      data: {
        serverId: info.serverId,
        agents,
        nextCursor: pageInfo.nextCursor,
        searchTruncated: searchTruncated === true,
      },
      schema: archiveSchema,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

interface UnarchiveResult {
  agentId: string;
  status: "unarchived";
  timelineSize: number;
  historyDiverged: boolean;
}

export async function runAgentUnarchive(
  agentId: string,
  options: CommandOptions,
  _command: Command,
): Promise<SingleResult<UnarchiveResult>> {
  if (!agentId.trim())
    throw { code: "MISSING_AGENT_ID", message: "Supply the exact archived agent ID." };
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const result = await client.refreshAgent(agentId, undefined, { archivedOnly: true });
    return {
      type: "single",
      data: {
        agentId: result.agentId,
        status: "unarchived",
        timelineSize: result.timelineSize ?? 0,
        historyDiverged: result.historyDiverged === true,
      },
      schema: {
        idField: "agentId",
        columns: [
          { header: "AGENT ID", field: "agentId" },
          { header: "STATUS", field: "status" },
          { header: "HISTORY DIVERGED", field: "historyDiverged" },
        ],
      },
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}
