import { isAbsolute as isPosixAbsolute, normalize as normalizePosix } from "node:path/posix";
import { isAbsolute as isWindowsAbsolute, normalize as normalizeWindows } from "node:path/win32";
import type { WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import type { Command } from "commander";
import { connectToDaemon } from "../../utils/client.js";
import { resolveCallerAgentId } from "../../utils/caller-agent.js";
import { resolveCallerPath } from "../../utils/paths.js";
import type { CommandError, CommandOptions, SingleResult } from "../../output/index.js";
import { toWorkspaceRow, workspaceSchema, type WorkspaceRow } from "./shared.js";
import { warnAboutAliasedProject } from "./alias-warning.js";

export interface WorkspaceCreateOptions extends CommandOptions {
  isolation?: string;
  target?: string;
  path?: string;
  project?: string;
  title?: string;
  notifications?: "on" | "off";
  mode?: string;
  worktreeSlug?: string;
  newBranch?: string;
  base?: string;
  branch?: string;
  prNumber?: string;
  forge?: string;
  background?: boolean;
}

interface WorktreeSourceBase {
  kind: "worktree";
  cwd?: string;
  projectId?: string;
  worktreeSlug?: string;
}

function assertOptionsAbsent(values: unknown[], message: string): void {
  if (values.some((value) => value !== undefined)) {
    throw new Error(message);
  }
}

function buildLocalWorkspaceSource(options: WorkspaceCreateOptions, path: string) {
  assertOptionsAbsent(
    [
      options.mode,
      options.worktreeSlug,
      options.newBranch,
      options.base,
      options.branch,
      options.prNumber,
      options.forge,
    ],
    "Worktree options require --isolation worktree",
  );
  return {
    kind: "directory" as const,
    path,
    ...(options.project ? { projectId: options.project } : {}),
  };
}

function buildBranchOffSource(options: WorkspaceCreateOptions, source: WorktreeSourceBase) {
  assertOptionsAbsent(
    [options.branch, options.prNumber, options.forge],
    "--branch, --pr-number, and --forge require a checkout mode",
  );
  return {
    ...source,
    action: "branch-off" as const,
    ...(options.newBranch ? { branchName: options.newBranch } : {}),
    ...(options.base ? { baseBranch: options.base } : {}),
  };
}

function buildBranchCheckoutSource(options: WorkspaceCreateOptions, source: WorktreeSourceBase) {
  if (!options.branch) {
    throw new Error("--branch is required for --mode checkout-branch");
  }
  assertOptionsAbsent(
    [options.newBranch, options.base, options.prNumber, options.forge],
    "--new-branch, --base, --pr-number, and --forge are not valid for --mode checkout-branch",
  );
  return { ...source, action: "checkout" as const, refName: options.branch };
}

function buildPullRequestCheckoutSource(
  options: WorkspaceCreateOptions,
  source: WorktreeSourceBase,
) {
  if (options.prNumber === undefined || options.prNumber === "") {
    throw new Error("--pr-number is required for --mode checkout-pr");
  }
  const prNumber = Number(options.prNumber);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error("--pr-number must be a positive integer");
  }
  assertOptionsAbsent(
    [options.newBranch, options.base, options.branch],
    "--new-branch, --base, and --branch are not valid for --mode checkout-pr",
  );
  return {
    ...source,
    action: "checkout" as const,
    checkoutSource: {
      kind: "change_request" as const,
      ...(options.forge ? { forge: options.forge } : {}),
      number: prNumber,
    },
  };
}

function buildWorktreeWorkspaceSource(options: WorkspaceCreateOptions, path: string | undefined) {
  const source: WorktreeSourceBase = {
    kind: "worktree",
    ...(path ? { cwd: path } : {}),
    ...(options.project ? { projectId: options.project } : {}),
    ...(options.worktreeSlug ? { worktreeSlug: options.worktreeSlug } : {}),
  };
  switch (options.mode ?? "branch-off") {
    case "branch-off":
      return buildBranchOffSource(options, source);
    case "checkout-branch":
      return buildBranchCheckoutSource(options, source);
    case "checkout-pr":
      return buildPullRequestCheckoutSource(options, source);
    default:
      throw new Error(`Unsupported worktree mode: ${String(options.mode)}`);
  }
}

export function buildWorkspaceSource(options: WorkspaceCreateOptions) {
  if (options.target) {
    assertOptionsAbsent(
      [
        options.isolation,
        options.project,
        options.mode,
        options.worktreeSlug,
        options.newBranch,
        options.base,
        options.branch,
        options.prNumber,
        options.forge,
      ],
      "--target selects a remote workspace and cannot be combined with local or worktree options",
    );
    if (!options.path) throw new Error("--target requires --path with the absolute remote cwd");
    return { kind: "remote" as const, targetId: options.target, cwd: options.path };
  }
  const callerPath =
    options.path === undefined ? undefined : resolveCallerPath(options.path, options.daemonTarget);
  if (options.isolation === "local") {
    return buildLocalWorkspaceSource(options, callerPath ?? process.cwd());
  }
  if (options.isolation === "worktree") {
    const sourcePath = callerPath ?? (options.project ? undefined : process.cwd());
    return buildWorktreeWorkspaceSource(options, sourcePath);
  }
  if (options.isolation === undefined) throw new Error("Choose --isolation or --target");
  throw new Error(`Unsupported workspace isolation: ${String(options.isolation)}`);
}

export function assertWorkspacePlacement(
  workspace: WorkspaceDescriptorPayload,
  requested: Pick<WorkspaceCreateOptions, "isolation" | "project" | "background">,
  sourcePath?: string,
): void {
  const actual = toWorkspaceRow(workspace);
  const comparePath =
    sourcePath &&
    requested.isolation === "local" &&
    (isPosixAbsolute(sourcePath) || isWindowsAbsolute(sourcePath));
  const compareAsWindows = [sourcePath, actual.cwd].some(
    (value) => value && isWindowsAbsolute(value) && !isPosixAbsolute(value),
  );
  const normalizedPath = (value: string) =>
    compareAsWindows
      ? normalizeWindows(value).replace(/\\+$/, "").toLowerCase()
      : normalizePosix(value).replace(/\/+$/, "");
  const mismatches = [
    ["project", requested.project, workspace.projectId],
    ["background", requested.background, actual.background],
    [
      "directory",
      comparePath ? normalizedPath(sourcePath!) : undefined,
      normalizedPath(actual.cwd),
    ],
    // A local registration can point at an existing Git worktree.
    ["isolation", requested.isolation === "worktree" ? "worktree" : undefined, actual.isolation],
  ].filter(([, expected, resolved]) => expected !== undefined && expected !== resolved);
  if (!mismatches.length) return;
  throw {
    code: "WORKSPACE_PLACEMENT_MISMATCH",
    message: `Workspace ${workspace.id} did not match the request.`,
    details: mismatches
      .map(([name, expected, resolved]) => `${name}: requested ${expected}, got ${resolved}`)
      .join("; "),
  } satisfies CommandError;
}

export function guardWorktreeAction(
  client: Pick<Awaited<ReturnType<typeof connectToDaemon>>, "getLastServerInfoMessage">,
  source: ReturnType<typeof buildWorkspaceSource>,
): { verifyWorktreeAction?: true } {
  return source.kind === "worktree" &&
    client.getLastServerInfoMessage()?.features?.verifyAgentLaunchSettings
    ? { verifyWorktreeAction: true }
    : {};
}

function assertRemoteWorkspacePlacement(
  workspace: WorkspaceDescriptorPayload,
  source: Extract<ReturnType<typeof buildWorkspaceSource>, { kind: "remote" }>,
) {
  if (workspace.execution?.targetId !== source.targetId || workspace.execution.cwd !== source.cwd) {
    throw new Error("The daemon did not create the requested remote workspace.");
  }
}

export async function runCreateCommand(
  options: WorkspaceCreateOptions,
  _command: Command,
): Promise<SingleResult<WorkspaceRow>> {
  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    const callerAgentId = await resolveCallerAgentId(client);
    const source = buildWorkspaceSource(options);
    const payload = await client.createWorkspace({
      source,
      ...guardWorktreeAction(client, source),
      ...(options.title ? { title: options.title } : {}),
      ...(options.background !== undefined ? { background: options.background } : {}),
      ...(callerAgentId ? { callerAgentId } : {}),
      ...(callerAgentId && source.kind !== "remote"
        ? {
            callerContext: {
              agentId: callerAgentId,
              ...(options.path !== undefined ? { requestedCwd: options.path } : {}),
            },
          }
        : {}),
      ...(options.notifications ? { notifications: options.notifications } : {}),
    });
    if (!payload.workspace) {
      throw new Error(payload.error ?? "Workspace creation failed");
    }
    assertWorkspacePlacement(
      payload.workspace,
      options,
      options.path && source.kind === "directory" ? source.path : undefined,
    );
    // An explicit --project is a deliberate choice; only a path-derived project can be a stray.
    if (source.kind === "remote") {
      assertRemoteWorkspacePlacement(payload.workspace, source);
    } else if (!options.project) {
      await warnAboutAliasedProject({
        client,
        daemonTarget: options.daemonTarget,
        workspaceId: payload.workspace.id,
        projectId: payload.workspace.projectId,
      });
    }
    return { type: "single", data: toWorkspaceRow(payload.workspace), schema: workspaceSchema };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw { code: "WORKSPACE_CREATE_FAILED", message } satisfies CommandError;
  } finally {
    await client.close().catch(() => undefined);
  }
}
