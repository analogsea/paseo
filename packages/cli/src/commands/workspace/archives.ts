import type { Command } from "commander";
import { createHash } from "node:crypto";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { z } from "zod";
import type { CommandOptions, OutputSchema, SingleResult } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";
import { selectDaemonTarget, type DaemonTarget } from "../../utils/daemon-target.js";

const cursorSchema = z.object({
  serverId: z.string().min(1),
  filter: z.string(),
  before: z.object({ archivedAt: z.string().datetime(), workspaceId: z.string().min(1) }),
});

interface ArchiveOptions extends CommandOptions {
  host?: string;
  home?: string;
  alsoHost?: string[];
  query?: string;
  background?: boolean;
  limit?: string;
  cursor?: string;
}

interface HostArchivePage {
  serverId: string;
  workspaces: ArchivedWorkspacePayload[];
  hasMore: boolean;
  nextCursor: string | null;
}

interface ArchiveResult {
  hosts: HostArchivePage[];
}

const archiveSchema: OutputSchema<ArchiveResult> = {
  idField: ({ hosts }) =>
    hosts.flatMap(({ workspaces }) => workspaces.map((row) => row.workspaceId)).join("\n"),
  columns: [],
  renderHuman: (result, options) => {
    if (result.type !== "single") return "";
    return result.data.hosts
      .map(({ serverId, workspaces, hasMore, nextCursor }) => {
        const lines = [
          ...(options.noHeaders ? [] : [`Host ${serverId}`, "WORKSPACE ID  ARCHIVED AT  NAME"]),
          ...workspaces.map((row) => `${row.workspaceId}  ${row.archivedAt}  ${row.name}`),
        ];
        if (nextCursor) lines.push(`Next cursor: ${nextCursor}`);
        else if (hasMore) lines.push("Update this host to fetch older archives.");
        return lines.join("\n");
      })
      .join("\n\n");
  },
};

function parseCursor(cursor: string): z.infer<typeof cursorSchema> {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    throw { code: "INVALID_ARCHIVE_CURSOR", message: "Use a nextCursor from workspace archives." };
  }
}

export async function runWorkspaceArchives(
  options: ArchiveOptions,
  _command: Command,
): Promise<SingleResult<ArchiveResult>> {
  const limit = Number(options.limit ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw { code: "INVALID_ARCHIVE_LIMIT", message: "--limit must be an integer from 1 to 200." };
  }
  const alsoHosts = options.alsoHost ?? [];
  if (alsoHosts.length > 0 && ((!options.host && !options.home) || options.cursor !== undefined)) {
    throw {
      code: "TARGET_INVALID",
      message:
        "Use --also-host with an explicit --host or --home. Continue each host separately with --cursor.",
    };
  }
  const targets = [options.daemonTarget, ...alsoHosts.map((host) => selectDaemonTarget({ host }))];
  const query = options.query?.trim() || undefined;
  const includeBackground = options.background === true;
  const filter = createHash("sha256")
    .update(JSON.stringify([query, includeBackground]))
    .digest("base64url");
  const cursor = options.cursor === undefined ? undefined : parseCursor(options.cursor);
  if (cursor && cursor.filter !== filter) {
    throw {
      code: "INVALID_ARCHIVE_CURSOR",
      message: "Use the same query and background filter as the previous page.",
    };
  }

  const pages = await Promise.allSettled(
    targets.map((target, index) => fetchHostPage(target, index === 0)),
  );
  const hosts = pages.map((page, index) => {
    if (page.status === "fulfilled") return page.value;
    // Do not echo endpoint URLs or daemon errors, which can contain credentials.
    if (targets.length > 1) {
      throw {
        code: "ARCHIVE_HOST_FAILED",
        message: `Could not list archives on selected host ${index + 1}. Retry that host separately for details.`,
      };
    }
    throw page.reason;
  });
  if (new Set(hosts.map(({ serverId }) => serverId)).size !== hosts.length) {
    throw { code: "TARGET_AMBIGUOUS", message: "Select each daemon once." };
  }
  return { type: "single", data: { hosts }, schema: archiveSchema };

  async function fetchHostPage(
    target: DaemonTarget,
    useEnvironmentPassword: boolean,
  ): Promise<HostArchivePage> {
    const client = await connectToDaemon({ target, useEnvironmentPassword });
    try {
      const info = client.getLastServerInfoMessage();
      // COMPAT(workspaceArchiveList): added in v0.21.0, remove gate after 2027-06-07.
      if (!info?.features?.workspaceArchiveList) {
        throw {
          code: "DAEMON_UPDATE_REQUIRED",
          message: "Update the host to list archived workspaces.",
        };
      }
      if (cursor && cursor.serverId !== info.serverId) {
        throw {
          code: "INVALID_ARCHIVE_CURSOR",
          message: "Select the host that returned this cursor.",
        };
      }
      // COMPAT(archiveHeads): added in v0.21.3, remove gate after 2027-06-13.
      if (cursor && !info.features.archiveHeads) {
        throw {
          code: "DAEMON_UPDATE_REQUIRED",
          message: "Update the host to page through archived workspaces.",
        };
      }
      const { workspaces, hasMore } = await client.listArchivedWorkspaces({
        query,
        limit,
        includeBackground,
        before: cursor?.before,
      });
      const last = workspaces.at(-1);
      const next =
        hasMore && last && info.features.archiveHeads
          ? {
              serverId: info.serverId,
              filter,
              before: { archivedAt: last.archivedAt, workspaceId: last.workspaceId },
            }
          : null;
      const nextCursor = next ? Buffer.from(JSON.stringify(next)).toString("base64url") : null;
      return { serverId: info.serverId, workspaces, hasMore, nextCursor };
    } finally {
      await client.close().catch(() => undefined);
    }
  }
}
