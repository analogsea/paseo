import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runGitCommand } from "../utils/run-git-command.js";
import type { PlannedWorktreeCheckout } from "../utils/worktree.js";
import { normalizeWorktreeDestinationPath } from "../utils/worktree-path.js";
import { CURSOR_SDK_PROVIDER } from "./agent/providers/cursor-sdk-auth.js";
import { expandTilde } from "../utils/path.js";
import type { ProjectRegistry } from "./workspace-registry.js";

export interface WorktreeWorkspaceSource {
  cwd?: string;
  projectId?: string;
}

export async function resolveWorktreeSourceCwd(
  source: WorktreeWorkspaceSource,
  projectRegistry: Pick<ProjectRegistry, "get">,
): Promise<string> {
  if (source.cwd) {
    return expandTilde(source.cwd);
  }
  if (!source.projectId) {
    throw new Error("cwd or projectId is required for a worktree-backed workspace");
  }

  const project = await projectRegistry.get(source.projectId);
  if (!project || project.archivedAt) {
    throw new Error(`Project not found: ${source.projectId}`);
  }
  return project.rootPath;
}

export async function canRejectModelBeforeWorktreeCheckout(
  provider: string,
  cwd: string,
  { repoRoot, path, ref }: PlannedWorktreeCheckout,
): Promise<boolean> {
  if (provider === CURSOR_SDK_PROVIDER) return true;
  if (!ref || (provider !== "claude" && provider !== "codex")) return false;
  const prefix = provider === "claude" ? ".claude" : ".codex";
  const names = provider === "claude" ? ["settings.json", "settings.local.json"] : ["config.toml"];
  const [{ stdout }, { stdout: tree }, sourceCwd] = await Promise.all([
    runGitCommand(["rev-parse", "--show-toplevel"], { cwd }),
    runGitCommand(["rev-parse", "--verify", "--end-of-options", `${ref}^{tree}`], {
      cwd: repoRoot,
    }),
    realpath(cwd),
  ]);
  const root = resolve(stdout.trim());
  const relativeCwd = relative(root, sourceCwd);
  if (isAbsolute(relativeCwd) || relativeCwd === ".." || relativeCwd.startsWith(`..${sep}`)) {
    return false;
  }
  const targetPath = await normalizeWorktreeDestinationPath(path);
  if (await hasDifferentAncestorSettings(root, targetPath, prefix, names)) return false;

  let directory = root;
  let treeId = tree.trim();
  // Follow the target tree, since a directory component can become a symlink on the target ref.
  for (const child of [...relativeCwd.split(sep).filter(Boolean), null]) {
    const contents = await readModelSettingsTree(repoRoot, treeId);
    if (!(await modelSettingsMatch(directory, contents.get(prefix), prefix, names))) return false;
    if (child === null) break;
    const next = contents.get(child.toLowerCase());
    if (!next || next.name !== child || next.mode !== "040000") return false;
    directory = join(directory, child);
    treeId = next.oid;
  }
  return true;
}

interface ModelSettingsTreeEntry {
  mode: string;
  oid: string;
  name: string;
}

async function readModelSettingsTree(
  cwd: string,
  tree: string,
): Promise<Map<string, ModelSettingsTreeEntry>> {
  const { stdout, truncated } = await runGitCommand(["ls-tree", "-z", "--full-tree", tree], {
    cwd,
  });
  if (truncated) throw new Error("Could not read worktree settings tree");
  const entries = new Map<string, ModelSettingsTreeEntry>();
  for (const line of stdout.split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t");
    const [mode, , oid] = line.slice(0, tab).split(" ");
    const name = line.slice(tab + 1);
    const key = name.toLowerCase();
    if (!mode || !oid || entries.has(key)) throw new Error("Ambiguous worktree settings path");
    entries.set(key, { mode, oid, name });
  }
  return entries;
}

async function modelSettingsMatch(
  directory: string,
  target: ModelSettingsTreeEntry | undefined,
  prefix: string,
  names: string[],
): Promise<boolean> {
  if (target && (target.name !== prefix || target.mode !== "040000")) return false;
  const settings = target ? await readModelSettingsTree(directory, target.oid) : undefined;
  for (const name of names) {
    const sourcePath = join(directory, prefix, name);
    const file = settings?.get(name);
    const sourceExists = await pathExists(sourcePath);
    if (!file && !sourceExists) continue;
    if (!file || !sourceExists || file.name !== name || !/^100[0-7]{3}$/.test(file.mode))
      return false;
    // Hash the actual source file so sparse or skip-worktree index entries cannot conceal it.
    const result = await runGitCommand(["hash-object", "--no-filters", "--", sourcePath], {
      cwd: directory,
    });
    if (result.stdout.trim() !== file.oid) return false;
  }
  return true;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function ancestorDirectories(path: string): Set<string> {
  const result = new Set<string>();
  for (let directory = dirname(resolve(path)); ; directory = dirname(directory)) {
    result.add(directory);
    if (dirname(directory) === directory) return result;
  }
}

async function hasDifferentAncestorSettings(
  sourcePath: string,
  targetPath: string,
  prefix: string,
  names: string[],
): Promise<boolean> {
  const source = ancestorDirectories(sourcePath);
  const target = ancestorDirectories(targetPath);
  // Shared parents are visible to both checkouts, including the user's home directory.
  for (const directory of new Set([...source, ...target])) {
    if (source.has(directory) && target.has(directory)) continue;
    for (const name of names) {
      if (await pathExists(join(directory, prefix, name))) return true;
    }
  }
  return false;
}
