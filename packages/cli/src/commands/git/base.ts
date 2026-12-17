import type { CommandOptions, OutputSchema, SingleResult } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";
import { requireFeature, resolveLocalGitWorkspaceCwd } from "./run.js";

interface BaseBranchResult {
  workspaceId: string;
  baseRef: string | null;
}

const schema: OutputSchema<BaseBranchResult> = {
  idField: "workspaceId",
  columns: [
    { header: "WORKSPACE ID", field: "workspaceId", width: 20 },
    { header: "BASE REF", field: "baseRef", width: 45 },
  ],
};

export async function runBaseCommand(
  baseRef: string | undefined,
  options: CommandOptions & { workspace?: string },
  connect: typeof connectToDaemon = connectToDaemon,
): Promise<SingleResult<BaseBranchResult>> {
  const workspaceId = options.workspace?.trim() ?? process.env.PASEO_WORKSPACE_ID?.trim();
  if (!workspaceId) {
    throw { code: "MISSING_TARGET", message: "Pass --workspace or run from a workspace terminal" };
  }
  if (baseRef !== undefined && !/^refs\/(heads|remotes)\/.+/.test(baseRef)) {
    throw {
      code: "INVALID_OPTIONS",
      message: "Use an exact branch ref under refs/heads/ or refs/remotes/",
    };
  }

  const client = await connect({ target: options.daemonTarget });
  try {
    // COMPAT(workspaceBaseBranch): added after v0.11.2, remove gate after 2027-10-14.
    requireFeature(client, "workspaceBaseBranch");
    let applied: string | null;
    if (baseRef !== undefined) {
      ({ baseRef: applied } = await client.setWorkspaceBaseBranch({ workspaceId, baseRef }));
    } else {
      const cwd = await resolveLocalGitWorkspaceCwd(client, workspaceId);
      const status = await client.getCheckoutStatus(cwd);
      if (status.error) throw { code: "CHECKOUT_OPERATION_FAILED", message: status.error.message };
      if (!status.isPaseoOwnedWorktree) {
        throw { code: "NOT_PASEO_WORKTREE", message: "Workspace is not a Paseo worktree" };
      }
      applied = status.baseRefExact ?? null;
    }
    return { type: "single", data: { workspaceId, baseRef: applied }, schema };
  } finally {
    await client.close().catch(() => undefined);
  }
}
