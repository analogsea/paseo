import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import type { CodexRemoteLaunch } from "./agent/providers/codex/remote-environment.js";
import { readPersistedConfig } from "./persisted-config.js";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";

export function isRemoteWorkspacePath(paseoHome: string, path: string): boolean {
  const child = relative(join(paseoHome, "remote-workspaces"), resolve(path));
  return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
}

function readCodexExecutionTargets(paseoHome: string) {
  return (
    readPersistedConfig(paseoHome, { defaultsIfMissing: true }).daemon?.codexExecutionTargets ?? {}
  );
}

function endpointDigest(url: string) {
  return createHash("sha256").update(new URL(url).href).digest("hex");
}

function resolveTarget(paseoHome: string, targetId: string): string {
  const targets = readCodexExecutionTargets(paseoHome);
  if (!Object.hasOwn(targets, targetId)) {
    throw new Error(`Remote execution target ${targetId} is unavailable.`);
  }
  return targets[targetId]!.url;
}

export function bindRemoteExecution(
  paseoHome: string,
  targetId: string,
  cwd: string,
): NonNullable<PersistedWorkspaceRecord["remoteExecution"]> {
  if (
    !(posix.isAbsolute(cwd) || (/^[a-z]:[\\/]/i.test(cwd) && win32.isAbsolute(cwd))) ||
    cwd.includes("\0")
  ) {
    throw new Error("Enter an absolute path on the execution target.");
  }
  return {
    targetId,
    cwd,
    controllerGlobalInstructions: true,
    endpointDigest: endpointDigest(resolveTarget(paseoHome, targetId)),
  };
}

const CONTROLLER_DIRECTORY_PREFIX = "paseo-codex-controller-";

export function isRemoteControllerDirectory(cwd: unknown): boolean {
  return (
    typeof cwd === "string" &&
    posix.basename(cwd.replaceAll("\\", "/")).startsWith(CONTROLLER_DIRECTORY_PREFIX)
  );
}

function remoteThreadPath(paseoHome: string, sessionId: string) {
  const key = createHash("sha256").update(sessionId).digest("hex");
  return join(paseoHome, "remote-codex-threads", key);
}

export async function readRemoteThreadWorkspace(
  paseoHome: string,
  sessionId: string,
): Promise<string | null> {
  try {
    return await readFile(remoteThreadPath(paseoHome, sessionId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

async function recordRemoteThread(paseoHome: string, sessionId: string, workspaceId: string) {
  await mkdir(join(paseoHome, "remote-codex-threads"), { recursive: true, mode: 0o700 });
  await writeFile(remoteThreadPath(paseoHome, sessionId), workspaceId, { flag: "wx", mode: 0o600 });
}

export function resolveRemoteWorkspace(
  paseoHome: string,
): (workspace: PersistedWorkspaceRecord | null) => Promise<CodexRemoteLaunch | undefined> {
  // A private empty directory keeps controller project discovery out of the daemon's cwd.
  let controllerCwd: Promise<string> | undefined;
  return async (workspace) => {
    if (!workspace?.remoteExecution) return undefined;
    const { targetId, cwd, endpointDigest: expected } = workspace.remoteExecution;
    const approvedUrl = () => {
      const url = resolveTarget(paseoHome, targetId);
      if (endpointDigest(url) !== expected) {
        throw new Error(
          `Remote execution target ${targetId} changed. Create a new workspace to use it.`,
        );
      }
      return url;
    };
    const url = approvedUrl();
    controllerCwd ??= mkdtemp(join(tmpdir(), CONTROLLER_DIRECTORY_PREFIX)).then((directory) =>
      realpath(directory),
    );
    return {
      targetId,
      cwd,
      url,
      controllerCwd: await controllerCwd,
      paseoHome,
      checkApproval: approvedUrl,
      recordThread: (threadId) => recordRemoteThread(paseoHome, threadId, workspace.workspaceId),
    };
  };
}
