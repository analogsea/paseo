import type { CommandOptions, SingleResult } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";

interface ReadResult {
  workspaceId: string;
  read: boolean;
}

export async function runWorkspaceReadCommand(
  workspaceId: string,
  options: CommandOptions,
  read: boolean,
): Promise<SingleResult<ReadResult>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    if (read) {
      await client.clearWorkspaceAttention(workspaceId);
    } else {
      // COMPAT(workspaceMarkUnread): added in v0.5.0, remove gate after 2027-08-20.
      if (!client.getLastServerInfoMessage()?.features?.workspaceMarkUnread) {
        throw {
          code: "DAEMON_UPDATE_REQUIRED",
          message: "Update the host to mark workspaces unread.",
        };
      }
      await client.markWorkspaceUnread(workspaceId);
    }
    return {
      type: "single",
      data: { workspaceId, read },
      schema: {
        idField: "workspaceId",
        columns: [
          { header: "WORKSPACE ID", field: "workspaceId" },
          { header: "READ", field: "read" },
        ],
      },
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

interface UndoResult {
  workspaceId: string;
  status: "restored";
}

export async function runUndoArchiveCommand(
  workspaceId: string,
  options: CommandOptions,
): Promise<SingleResult<UndoResult>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    // COMPAT(workspaceArchiveUndo): added in v0.15.3, remove gate after 2027-05-06.
    if (!client.getLastServerInfoMessage()?.features?.workspaceArchiveUndo) {
      throw {
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to undo workspace archives.",
      };
    }
    await client.undoWorkspaceArchive(workspaceId);
    return {
      type: "single",
      data: { workspaceId, status: "restored" },
      schema: {
        idField: "workspaceId",
        columns: [
          { header: "WORKSPACE ID", field: "workspaceId" },
          { header: "STATUS", field: "status" },
        ],
      },
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}
