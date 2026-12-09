import type { Command } from "commander";
import { resolveCallerAgentId } from "../../utils/caller-agent.js";
import { connectToDaemon } from "../../utils/client.js";
import type { CommandError, OutputSchema, SingleResult } from "../../output/index.js";

interface WorkspaceArchiveResult {
  workspaceId: string;
  status: "archived";
  archivedAt: string;
  archivedAgentIds?: string[];
  removedDirectory?: boolean;
  directoryLeftBehind?: { path: string; reason: string };
}

const workspaceArchiveSchema: OutputSchema<WorkspaceArchiveResult> = {
  idField: "workspaceId",
  columns: [
    { header: "WORKSPACE ID", field: "workspaceId", width: 20 },
    { header: "STATUS", field: "status", width: 10 },
    { header: "ARCHIVED AT", field: "archivedAt", width: 26 },
    { header: "RETAINED PATH", field: (item) => item.directoryLeftBehind?.path },
    { header: "REASON", field: (item) => item.directoryLeftBehind?.reason },
  ],
};

export async function runArchiveCommand(
  workspaceId: string,
  options: {
    host?: string;
    force?: boolean;
    daemonTarget: import("../../utils/daemon-target.js").DaemonTarget;
  },
  _command: Command,
): Promise<SingleResult<WorkspaceArchiveResult>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    if (client.getLastServerInfoMessage()?.features?.guardedWorkspaceArchive !== true) {
      throw new Error("Update the daemon to archive a workspace with worktree safety checks.");
    }
    const callerAgentId = await resolveCallerAgentId(client);
    const payload = await client.archiveWorkspace(workspaceId, undefined, {
      force: options.force,
      callerAgentId,
    });
    if (payload.error) {
      throw new Error(payload.error);
    }
    if (!payload.archivedAt) {
      throw new Error("Workspace archive did not return an archive timestamp");
    }
    if (payload.directoryLeftBehind) {
      console.error(`Workspace archived. Worktree kept at ${payload.directoryLeftBehind.path}.
${payload.directoryLeftBehind.reason}`);
    }
    return {
      type: "single",
      data: {
        workspaceId,
        status: "archived",
        archivedAt: payload.archivedAt,
        ...(payload.directoryLeftBehind
          ? { directoryLeftBehind: payload.directoryLeftBehind }
          : {}),
        ...(payload.archivedAgentIds === undefined
          ? {}
          : { archivedAgentIds: payload.archivedAgentIds }),
        ...(payload.removedDirectory === undefined
          ? {}
          : { removedDirectory: payload.removedDirectory }),
        directoryLeftBehind: payload.directoryLeftBehind,
      },
      schema: workspaceArchiveSchema,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw { code: "WORKSPACE_ARCHIVE_FAILED", message } satisfies CommandError;
  } finally {
    await client.close().catch(() => undefined);
  }
}
