import { runGitCommand, type GitCommandOptions } from "./run-git-command.js";

// Every remote branch can add a fork point, so check only the most recent ones.
const MAX_FORK_POINTS = 20;

/**
 * Whether the content of HEAD's unpushed commits is already on a remote-tracking branch under
 * other commit IDs, as after a squash or rebase merge. Reads only local refs. Any case Git cannot
 * decide, including an error, is false.
 */
export async function haveUnpushedCommitsLanded(cwd: string): Promise<boolean> {
  const git = createGitReader(cwd);
  try {
    const forkPoints = (await git(["rev-list", "--boundary", "--remotes", "--not", "HEAD"]))
      .split("\n")
      .filter((line) => line.startsWith("-"))
      .map((line) => line.slice(1))
      .slice(0, MAX_FORK_POINTS);
    // The whole branch as one commit: a squash merge.
    for (const forkPoint of forkPoints) {
      if (await hasLandedAsOneCommit(git, forkPoint, "HEAD")) return true;
    }
    if (!forkPoints.length) return false;
    // Each commit on its own: a rebase merge or cherry-picks.
    const unpushed = (await git(["rev-list", "--parents", "HEAD", "--not", "--remotes"]))
      .trim()
      .split("\n");
    for (const line of unpushed) {
      const [commit, parent, ...otherParents] = line.split(" ");
      if (!commit || !parent || otherParents.length) return false;
      if (!(await hasLandedAsOneCommit(git, parent, commit))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

type GitReader = (args: string[], input?: string) => Promise<string>;

function createGitReader(cwd: string): GitReader {
  const options: GitCommandOptions = { cwd, envOverlay: { GIT_OPTIONAL_LOCKS: "0" } };
  return async (args, input) => {
    const result = await runGitCommand(args, { ...options, input });
    if (result.truncated) throw new Error("Git output was incomplete.");
    return result.stdout;
  };
}

/**
 * Applies each remote commit's own change to `base` and looks for the exact tree of `tip`. The
 * branch is not an input to that merge, so a match means its content can be rebuilt from the
 * remote. Merging the branch into the remote instead can report "nothing to add" for work that
 * never landed, such as a later commit that removes part of the squashed change.
 */
async function hasLandedAsOneCommit(git: GitReader, base: string, tip: string): Promise<boolean> {
  const diff = await git(["diff-tree", "-r", "--no-renames", "--name-only", "-z", base, tip]);
  const [changedPath] = diff.split("\0");
  // No net change leaves nothing to look for, such as an empty commit or a commit and its revert.
  if (!changedPath) return false;

  // The landing commit changed every path the branch did, so any one of them narrows the search.
  const candidates = (
    await git([
      "--literal-pathspecs",
      "rev-list",
      "--full-history",
      "--min-parents=1",
      "--max-parents=1",
      "--remotes",
      "--not",
      "HEAD",
      "--",
      changedPath,
    ])
  )
    .split("\n")
    .filter(Boolean);
  if (!candidates.length) return false;

  const tree = (await git(["rev-parse", "--verify", `${tip}^{tree}`])).trim();
  const merges = await git(
    ["merge-tree", "--write-tree", "--no-messages", "--stdin"],
    candidates.map((commit) => `${commit}^ -- ${base} ${commit}\n`).join(""),
  );
  // Each NUL-separated result starts with 1 when the merge is clean, then the merged tree.
  return `\0${merges}`.includes(["", "1", tree, ""].join("\0"));
}
