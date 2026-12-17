import type { CheckoutWorktree } from "@getpaseo/protocol/messages";
import type { Command } from "commander";
import { basename } from "node:path";
import { connectToDaemon } from "../../utils/client.js";
import { requireFeature } from "../git/run.js";
import { shortenHomePath } from "../../utils/paths.js";
import { resolveRepositoryDirectory } from "./repository-directory.js";
import type { CommandOptions, ListResult, OutputSchema, CommandError } from "../../output/index.js";

/** Worktree list item for display */
export interface WorktreeListItem {
  name: string;
  branch: string;
  cwd: string;
  agent: string;
}

/** Extract worktree name from path */
function extractWorktreeName(path: string): string {
  return basename(path);
}

/** Schema for worktree ls output */
export const worktreeLsSchema: OutputSchema<WorktreeListItem> = {
  idField: "name",
  columns: [
    { header: "NAME", field: "name", width: 20 },
    { header: "BRANCH", field: "branch", width: 25 },
    { header: "CWD", field: "cwd", width: 45 },
    { header: "AGENT", field: "agent", width: 10 },
  ],
};

const checkoutSchema: OutputSchema<CheckoutWorktree> = {
  idField: "path",
  columns: [
    { header: "PATH", field: "path", width: 52 },
    { header: "BRANCH", field: (row) => row.branchName ?? "(detached)", width: 25 },
    { header: "CURRENT", field: (row) => (row.containsCwd ? "yes" : ""), width: 8 },
  ],
};

export type WorktreeLsResult = ListResult<WorktreeListItem>;

export interface WorktreeLsOptions extends CommandOptions {
  host?: string;
  cwd?: string;
  checkout?: boolean;
}

export async function runLsCommand(
  options: WorktreeLsOptions,
  _command: Command,
): Promise<WorktreeLsResult> {
  const cwd = resolveRepositoryDirectory(options);
  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    const agentsPayload = await client.fetchAgents({ filter: { includeArchived: true } });
    const agents = agentsPayload.entries.map((entry) => entry.agent);

    // Get worktree list from daemon
    const response = await client.getPaseoWorktreeList({ cwd });

    if (response.error) {
      const error: CommandError = {
        code: "WORKTREE_LIST_FAILED",
        message: `Failed to list worktrees: ${response.error.message}`,
      };
      throw error;
    }

    // Build a map of worktree paths to agent IDs
    const worktreeAgentMap = new Map<string, string>();
    for (const agent of agents) {
      worktreeAgentMap.set(agent.cwd, agent.id.slice(0, 7));
    }

    const items: WorktreeListItem[] = response.worktrees.map((wt) => ({
      name: extractWorktreeName(wt.worktreePath),
      branch: wt.branchName ?? "-",
      cwd: shortenHomePath(wt.worktreePath),
      agent: worktreeAgentMap.get(wt.worktreePath) ?? "-",
    }));

    return {
      type: "list",
      data: items,
      schema: worktreeLsSchema,
    };
  } catch (err) {
    // Re-throw CommandError as-is
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }

    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "WORKTREE_LIST_FAILED",
      message: `Failed to list worktrees: ${message}`,
    };
    throw error;
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function runCheckoutLsCommand(
  options: WorktreeLsOptions,
  _command: Command,
): Promise<ListResult<CheckoutWorktree>> {
  if (options.daemonTarget.kind === "endpoint" && !options.cwd?.trim()) {
    throw { code: "MISSING_TARGET", message: "Pass --cwd for an explicit host" };
  }
  const cwd = resolveRepositoryDirectory(options);
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    // COMPAT(checkoutWorktreeList): added after v0.16.2, remove gate after 2027-11-19.
    requireFeature(client, "checkoutWorktreeList");
    return { type: "list", data: await client.listCheckoutWorktrees(cwd), schema: checkoutSchema };
  } finally {
    await client.close().catch(() => undefined);
  }
}
