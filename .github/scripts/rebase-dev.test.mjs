import {
  preflight,
  command,
  runPreflight as runFullPreflight,
  assertHostedRoutine,
  assertGitHubOrigin,
} from "./rebase-preflight.mjs";
import { comparePublication, verifyPublication } from "./rebase-verify.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
  assertGitVersion,
  commitIdentity,
  exportResolutions,
  importResolutions,
  parseDeletionResolutions,
  parseReleaseTags,
  publishRebase,
  rebaseDev,
  releaseBoundary,
  SIGNING_PUBLIC_KEY,
  validateRebase,
} from "./rebase-dev.mjs";

const runPreflight = (options, plan) =>
  runFullPreflight({ environmentOnly: true, ...options }, plan);
const yaml = createRequire(import.meta.url)("js-yaml");
// Detached auto-maintenance runs rerere-gc, which takes MERGE_RR.lock and races the
// fixture's own rebase picks.
const NO_AUTO_MAINTENANCE = ["-c", "maintenance.auto=false"];
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_AUTHOR_NAME = "Rebase fixture";
process.env.GIT_AUTHOR_EMAIL = "fixture@example.invalid";
process.env.GIT_COMMITTER_NAME = "Rebase fixture";
process.env.GIT_COMMITTER_EMAIL = "fixture@example.invalid";

const root = mkdtempSync(join(tmpdir(), "paseo-rebase-dev-test-"));
const cleanup = () => rmSync(root, { recursive: true, force: true });
test.after(cleanup);
const testSigningKeyPath = join(root, "fixture-signing-key");
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", testSigningKeyPath]);
const testSigningKey = readFileSync(testSigningKeyPath, "utf8");
const testSigningPublicKey = readFileSync(`${testSigningKeyPath}.pub`, "utf8").trim();
const wrongSigningKeyPath = join(root, "wrong-fixture-signing-key");
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", wrongSigningKeyPath]);
const wrongSigningKey = readFileSync(wrongSigningKeyPath, "utf8");
const signingOptions = { signingKey: testSigningKey, publicKey: testSigningPublicKey };

function git(cwd, ...args) {
  return execFileSync(
    "git",
    [
      ...NO_AUTO_MAINTENANCE,
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      "-c",
      "advice.defaultBranchName=false",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    },
  ).trimEnd();
}

function gitWithEnv(cwd, extraEnv, ...args) {
  return execFileSync(
    "git",
    [
      ...NO_AUTO_MAINTENANCE,
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      "-c",
      "advice.defaultBranchName=false",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", ...extraEnv },
    },
  ).trimEnd();
}

function commit(cwd, message, metadata = {}) {
  git(cwd, "add", "-A");
  gitWithEnv(cwd, metadata, "commit", "-m", message);
}

function devMetadata(authorName, authorEmail, authorDate, committerName, committerDate) {
  return {
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_AUTHOR_DATE: authorDate,
    GIT_COMMITTER_NAME: committerName,
    GIT_COMMITTER_EMAIL: "cman101202@gmail.com",
    GIT_COMMITTER_DATE: committerDate,
  };
}

function content({ target = "base target", far = "base far", marker = "base marker" } = {}) {
  return (
    [
      marker,
      ...Array.from({ length: 12 }, (_, index) => `context ${index}`),
      target,
      ...Array.from({ length: 12 }, (_, index) => `tail ${index}`),
      far,
    ].join("\n") + "\n"
  );
}

function initRepo(path) {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-b", "main");
  git(path, "config", "user.name", "Rebase fixture");
  git(path, "config", "user.email", "fixture@example.invalid");
  git(path, "config", "commit.gpgsign", "false");
}

// A side branch merged into dev, with committers using the signing identity and
// from GitHub's web merges.
function addMergeHistory(seed, mergeHistory) {
  if (!mergeHistory) return;
  const metadata = (committerName, committerEmail, date) => ({
    ...devMetadata("Side Author", "side@example.invalid", date, committerName, date),
    GIT_COMMITTER_EMAIL: committerEmail,
  });
  git(seed, "checkout", "-b", "side");
  writeFileSync(join(seed, "side.txt"), "side\n");
  commit(seed, "side edit", metadata("Clement Liaw", "cman101202@gmail.com", "1700000600 +0000"));
  git(seed, "checkout", "dev");
  writeFileSync(join(seed, "web.txt"), "web\n");
  commit(seed, "web merge", metadata("GitHub", "noreply@github.com", "1700000700 +0000"));
  const mergeMetadata = devMetadata(
    "Side Author",
    "side@example.invalid",
    "1700000800 +0000",
    "Clement Liaw",
    "1700000800 +0000",
  );
  gitWithEnv(seed, mergeMetadata, "merge", "--no-ff", "--no-commit", "side");
  if (mergeHistory === "hand-edited")
    writeFileSync(join(seed, "side.txt"), "edited in the merge\n");
  git(seed, "add", "-A");
  gitWithEnv(seed, mergeMetadata, "commit", "-m", "merge side");
}

// A dev edit to a file upstream deleted, and nothing else.
function commitPatchOnlyEdit(seed, enabled) {
  if (!enabled) return;
  writeFileSync(join(seed, "renamed.patch"), content({ target: "patch-only edit" }));
  commit(
    seed,
    "dev patch-only edit",
    devMetadata(
      "Patch Author",
      "patch@example.invalid",
      "1700000350 +0000",
      "Clement Liaw",
      "1700000351 +0000",
    ),
  );
}

// The patch-only edit stops on its own modify/delete conflict, which leaves it empty.
function resolvePatchOnlyEdit(recorder, enabled, recordDeletion) {
  if (!enabled) return;
  const stopped = spawnSync(
    "git",
    [...NO_AUTO_MAINTENANCE, "-c", "core.editor=true", "rebase", "--continue"],
    {
      cwd: recorder,
      encoding: "utf8",
    },
  );
  assert.notEqual(stopped.status, 0, "fixture must stop on the patch-only edit");
  recordDeletion();
  git(recorder, "commit", "--allow-empty", "-C", "REBASE_HEAD");
}

// Upstream and dev rename old.patch to different names, as when both bump a patched
// dependency. `null` seeds the base copy.
function renamePatch(seed, enabled, name) {
  if (!enabled) return;
  if (name === null) writeFileSync(join(seed, "old.patch"), content());
  else git(seed, "mv", "old.patch", name);
}

// Each name of a rename/rename conflict sits at a single stage. Keep the fork's name.
function resolveRenameRename(recorder, upstream, enabled) {
  if (!enabled) return [];
  const replayed = git(recorder, "rev-parse", "REBASE_HEAD");
  const records = [
    ["old.patch", "delete"],
    ["upstream.patch", "delete"],
    ["fork.patch", "keep"],
  ].map(([path, action]) => {
    const [mode, oid, stage] = git(recorder, "ls-files", "-u", "--", path).split(/\s+/);
    return {
      upstream,
      commit: replayed,
      path,
      action,
      stages: [{ mode, oid, stage: Number(stage) }],
    };
  });
  git(recorder, "rm", "--", "old.patch", "upstream.patch");
  git(recorder, "add", "--", "fork.patch");
  return records;
}

async function makeFixture(
  name,
  {
    unknown = false,
    adaptedContext = false,
    initiallyEmpty = false,
    newlyEmpty = false,
    deletion = false,
    deletionOnly = false,
    renameRename,
    mergeHistory,
  } = {},
) {
  const directory = join(root, name);
  const remote = join(directory, "origin.git");
  const seed = join(directory, "seed");
  const recorder = join(directory, "recorder");
  mkdirSync(directory, { recursive: true });
  git(directory, "init", "--bare", remote);

  initRepo(seed);
  writeFileSync(join(seed, "shared.txt"), content());
  writeFileSync(
    join(seed, "package.json"),
    JSON.stringify({ name: "fixture", version: "0.11.2", workspaces: [] }) + "\n",
  );
  if (deletion) writeFileSync(join(seed, "old.patch"), content());
  renamePatch(seed, renameRename, null);
  commit(seed, "base");
  const baseSha = git(seed, "rev-parse", "HEAD");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "origin", "HEAD:refs/heads/dev");
  git(remote, "symbolic-ref", "HEAD", "refs/heads/dev");

  git(seed, "checkout", "-b", "upstream/main");
  writeFileSync(join(seed, "shared.txt"), content({ target: "upstream target" }));
  if (deletion) git(seed, "rm", "old.patch");
  renamePatch(seed, renameRename, "upstream.patch");
  commit(seed, "upstream target edit");
  git(seed, "push", "origin", "HEAD:refs/heads/upstream/main");
  let upstreamSha = git(seed, "rev-parse", "HEAD");

  git(seed, "checkout", "dev");
  if (initiallyEmpty) {
    gitWithEnv(
      seed,
      devMetadata(
        "Empty Author",
        "empty@example.invalid",
        "1700000100 -0700",
        "Clement Liaw",
        "1700000101 +0545",
      ),
      "commit",
      "--allow-empty",
      "-m",
      "originally empty dev commit\n\nkept as an original empty commit\n",
    );
  }
  writeFileSync(join(seed, "shared.txt"), content({ target: "dev target" }));
  mkdirSync(join(seed, ".github"), { recursive: true });
  writeFileSync(
    join(seed, ".github/fork-release.json"),
    JSON.stringify({
      schemaVersion: 1,
      repository: "iExalt/paseo",
      lineage: "iExalt/paseo:semver-v1",
      version: "0.1.0",
      upstreamBase: baseSha,
    }) + "\n",
  );
  const forkPackage = { name: "fixture", version: "0.1.0", workspaces: [] };
  writeFileSync(join(seed, "package.json"), JSON.stringify(forkPackage) + "\n");
  writeFileSync(
    join(seed, "package-lock.json"),
    JSON.stringify({ version: "0.1.0", packages: { "": forkPackage } }) + "\n",
  );
  writeFileSync(join(seed, "CHANGELOG.fork.md"), "# Fork fixture\n");
  if (deletion) {
    git(seed, "mv", "old.patch", "renamed.patch");
    writeFileSync(join(seed, "renamed.patch"), content({ target: "updated patch" }));
  }
  renamePatch(seed, renameRename, "fork.patch");
  // Like a GitHub squash merge, the message has no final newline, which a conflicted
  // pick adds back.
  git(seed, "add", "-A");
  writeFileSync(join(directory, "message"), "dev target edit\n\nconflicting replay body");
  gitWithEnv(
    seed,
    devMetadata(
      "Zoë Author",
      "zoe@example.invalid",
      "1700000300 +0930",
      "Clement Liaw",
      "1700000301 -0330",
    ),
    "commit",
    "--cleanup=verbatim",
    "-F",
    join(directory, "message"),
  );
  commitPatchOnlyEdit(seed, deletionOnly);
  if (unknown) {
    writeFileSync(join(seed, "shared.txt"), content({ target: "dev target", far: "dev far" }));
    commit(
      seed,
      "dev unknown edit",
      devMetadata(
        "Unknown Author",
        "unknown@example.invalid",
        "1700000400 +0000",
        "Clement Liaw",
        "1700000401 +0000",
      ),
    );
  }
  addMergeHistory(seed, mergeHistory);
  git(seed, "push", "origin", "HEAD:refs/heads/dev");
  const devSha = git(seed, "rev-parse", "HEAD");

  // Record one completed rerere pair by manually resolving the original conflict.
  git(directory, "clone", "--branch", "dev", remote, recorder);
  git(recorder, "config", "user.name", "Rebase fixture");
  git(recorder, "config", "user.email", "fixture@example.invalid");
  git(recorder, "config", "commit.gpgsign", "false");
  git(
    recorder,
    "-c",
    "rerere.enabled=true",
    "-c",
    "rerere.autoupdate=true",
    "fetch",
    "origin",
    "refs/heads/upstream/main:refs/remotes/origin/upstream/main",
  );
  const initialRebase = spawnSync(
    "git",
    [
      ...NO_AUTO_MAINTENANCE,
      "-c",
      "rerere.enabled=true",
      "-c",
      "rerere.autoupdate=true",
      "rebase",
      "--merge",
      "--keep-empty",
      "--empty=stop",
      "refs/remotes/origin/upstream/main",
    ],
    {
      cwd: recorder,
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  assert.notEqual(initialRebase.status, 0, "fixture must record a real rebase conflict");
  const deletionRecords = [];
  const recordDeletion = () => {
    const stages = git(recorder, "ls-files", "-u", "--", "renamed.patch")
      .split("\n")
      .map((line) => {
        const [mode, oid, stage] = line.split(/\s+/);
        return { mode, oid, stage: Number(stage) };
      });
    const replayed = git(recorder, "rev-parse", "REBASE_HEAD");
    deletionRecords.push({
      upstream: upstreamSha,
      commit: replayed,
      path: "renamed.patch",
      stages,
    });
    git(recorder, "rm", "renamed.patch");
  };
  if (deletion) recordDeletion();
  deletionRecords.push(...resolveRenameRename(recorder, upstreamSha, renameRename));
  const resolution = content({ target: "resolved target" });
  writeFileSync(join(recorder, "shared.txt"), resolution);
  git(recorder, "add", "shared.txt");
  resolvePatchOnlyEdit(recorder, deletionOnly, recordDeletion);
  git(recorder, "-c", "core.editor=true", "rebase", "--continue");

  const cache = join(recorder, ".git", "rr-cache");
  const ids = readdirSync(cache).filter((entry) => /^[0-9a-f]{40}$/.test(entry));
  assert.equal(ids.length, 1, "fixture should record one rerere id");
  const id = ids[0];
  const resolverPath = join(directory, "resolver");
  initRepo(resolverPath);
  git(resolverPath, "checkout", "-b", "rebase-resolutions");
  writeFileSync(join(cache, id, "thisimage"), "active resolution state must not export\n");
  const activeId = "a".repeat(40);
  mkdirSync(join(cache, activeId), { recursive: true });
  writeFileSync(join(cache, activeId, "preimage"), "unfinished preimage\n");
  writeFileSync(join(cache, activeId, "thisimage"), "unfinished active state\n");
  const exportedPairs = await exportResolutions({
    repositoryPath: recorder,
    destinationPath: resolverPath,
  });
  assert.ok(exportedPairs > 0, "export helper should preserve the completed rerere pair");
  assert.equal(existsSync(join(resolverPath, "resolutions", activeId)), false);
  assert.equal(existsSync(join(resolverPath, "resolutions", id, "thisimage")), false);
  if (deletionRecords.length > 0)
    writeFileSync(join(resolverPath, "deletions.json"), JSON.stringify(deletionRecords) + "\n");
  commit(resolverPath, "seed completed rerere resolution");
  git(resolverPath, "remote", "add", "origin", remote);
  git(resolverPath, "push", "origin", "HEAD:refs/heads/rebase-resolutions");

  if (adaptedContext || unknown || newlyEmpty) {
    git(seed, "checkout", "upstream/main");
    writeFileSync(
      join(seed, "shared.txt"),
      content({ target: "upstream target", far: newlyEmpty ? "same far" : "upstream far" }),
    );
    commit(seed, "upstream changes unrelated context");
    git(seed, "push", "origin", "HEAD:refs/heads/upstream/main");
    upstreamSha = git(seed, "rev-parse", "HEAD");
  }
  if (newlyEmpty) {
    git(seed, "checkout", "dev");
    writeFileSync(join(seed, "shared.txt"), content({ target: "dev target", far: "same far" }));
    commit(
      seed,
      "dev patch now empty against upstream",
      devMetadata(
        "Emptying Author",
        "emptying@example.invalid",
        "1700000500 +0000",
        "Clement Liaw",
        "1700000501 +0000",
      ),
    );
    git(seed, "push", "origin", "HEAD:refs/heads/dev");
  }
  const [deletionRecord] = deletionRecords;
  return {
    directory,
    remote,
    devSha,
    upstreamSha,
    resolverPath,
    recorder,
    id,
    deletionRecord,
    deletionRecords,
  };
}

test("replay refuses git older than 2.55", () => {
  assert.doesNotThrow(() => assertGitVersion("git version 2.55.0\n"));
  assert.doesNotThrow(() => assertGitVersion("git version 3.0.1"));
  assert.throws(
    () => assertGitVersion("git version 2.54.0 (Apple Git-157)"),
    /cannot replay dev; use git 2\.55 or later/,
  );
});

test("exact rename/delete resolutions replay and mismatched blobs fail closed", async () => {
  const fixture = await makeFixture("deletion", { deletion: true });
  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  await rebaseDev({ repositoryPath: clone, ...signingOptions });
  assert.equal(existsSync(join(clone, "renamed.patch")), false);
  assert.equal(git(clone, "ls-files", "-u"), "");

  const record = structuredClone(fixture.deletionRecord);
  record.stages[1].oid = "a".repeat(40);
  writeFileSync(join(fixture.resolverPath, "deletions.json"), JSON.stringify([record]));
  commit(fixture.resolverPath, "chore: record mismatched deletion fixture");
  git(fixture.resolverPath, "push", "origin", "HEAD:refs/heads/rebase-resolutions");
  const rejected = join(fixture.directory, "mismatch");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, rejected);
  const beforeRefs = git(rejected, "ls-remote", "--refs", "origin");
  await assert.rejects(
    rebaseDev({ repositoryPath: rejected, ...signingOptions }),
    /index mismatch/,
  );
  assert.equal(existsSync(join(rejected, "renamed.patch")), true);
  assert.match(git(rejected, "ls-files", "-u"), /renamed.patch/);
  assert.equal(git(rejected, "ls-remote", "--refs", "origin"), beforeRefs);
});

test("rename/rename records keep the fork's name and delete the others", async () => {
  const fixture = await makeFixture("rename-rename", { renameRename: true });
  assert.deepEqual(
    fixture.deletionRecords.map(({ path, action, stages }) => [path, action, stages[0].stage]),
    [
      ["old.patch", "delete", 1],
      ["upstream.patch", "delete", 2],
      ["fork.patch", "keep", 3],
    ],
  );
  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  await rebaseDev({ repositoryPath: clone, ...signingOptions });
  const patches = git(clone, "ls-tree", "--name-only", "HEAD")
    .split("\n")
    .filter((name) => name.endsWith(".patch"));
  assert.deepEqual(patches, ["fork.patch"]);
  assert.equal(git(clone, "show", "HEAD:fork.patch"), content().trimEnd());
  assert.equal(git(clone, "status", "--porcelain"), "");
});

test("a commit left empty by deletion records replays as an empty commit", async () => {
  const fixture = await makeFixture("deletion-only", { deletion: true, deletionOnly: true });
  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  await rebaseDev({ repositoryPath: clone, ...signingOptions });
  const replayed = git(clone, "log", "--format=%H", "--grep=dev patch-only edit");
  assert.match(replayed, /^[0-9a-f]{40}$/);
  assert.equal(git(clone, "show", "--format=%an", "--name-only", replayed), "Patch Author");
});

test("deletion records reject unsafe paths, modes, duplicate keys and non-deletion stages", () => {
  const record = {
    upstream: "a".repeat(40),
    commit: "b".repeat(40),
    path: "patches/example.patch",
    stages: [
      { mode: "100644", oid: "c".repeat(40), stage: 1 },
      { mode: "100644", oid: "d".repeat(40), stage: 3 },
    ],
  };
  assert.deepEqual(parseDeletionResolutions(JSON.stringify([record])), [record]);
  for (const path of ["../file", "/file", ".git/config", "a/../file", "a\nfile", "a\\file"]) {
    assert.throws(() => parseDeletionResolutions(JSON.stringify([{ ...record, path }])), /Invalid/);
  }
  for (const stages of [
    [],
    [...record.stages, { ...record.stages[1], stage: 2 }],
    record.stages.map((stage) => ({ ...stage, mode: "120000" })),
  ]) {
    assert.throws(
      () => parseDeletionResolutions(JSON.stringify([{ ...record, stages }])),
      /Invalid/,
    );
  }
  const [base, fork] = record.stages;
  const current = { ...base, oid: "e".repeat(40), stage: 2 };
  const pick = { ...record, action: "take-pick", stages: [base, current, fork] };
  assert.deepEqual(parseDeletionResolutions(JSON.stringify([pick])), [pick]);
  for (const stages of [
    [base, fork],
    [current, fork],
    [base, fork, current],
    [base, current, { ...fork, mode: "120000" }],
    [base, current, { ...fork, stage: "3" }],
  ]) {
    assert.throws(() => parseDeletionResolutions(JSON.stringify([{ ...pick, stages }])), /Invalid/);
  }
  for (const accepted of [
    { ...record, stages: [base] },
    { ...record, stages: [fork] },
    { ...record, action: "keep", stages: [fork] },
  ]) {
    assert.deepEqual(parseDeletionResolutions(JSON.stringify([accepted])), [accepted]);
  }
  for (const rejected of [
    { ...record, action: "keep" },
    { ...record, action: "keep", stages: [base] },
    { ...record, action: "rename", stages: [fork] },
  ]) {
    assert.throws(() => parseDeletionResolutions(JSON.stringify([rejected])), /Invalid/);
  }
  assert.throws(() => parseDeletionResolutions(JSON.stringify([record, record])), /Duplicate/);
});

test("workflow is manual, actor/repository/ref guarded, and gates publication on validation", () => {
  const workflow = yaml.load(
    readFileSync(new URL("../workflows/rebase-dev.yml", import.meta.url), "utf8"),
  );
  assert.deepEqual(workflow.on, {
    workflow_dispatch: {
      inputs: {
        validate_only: {
          description: "Validate the signed rebase without publishing any refs",
          type: "boolean",
          default: false,
        },
      },
    },
  });
  assert.deepEqual(workflow.permissions, {});
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.equal(workflow.jobs.rebase["timeout-minutes"], 45);
  assert.match(workflow.jobs.rebase.if, /github\.repository == 'analogsea\/paseo'/);
  assert.match(workflow.jobs.rebase.if, /github\.ref == 'refs\/heads\/dev'/);
  assert.match(workflow.jobs.rebase.if, /github\.actor == 'iExalt'/);
  assert.deepEqual(workflow.jobs.rebase.permissions, { contents: "read" });
  const rebaseStep = workflow.jobs.rebase.steps.find((step) => step.id === "rebase");
  assert.equal(
    rebaseStep.env.PASEO_REBASE_SSH_SIGNING_KEY,
    "${{ secrets.ANALOGSEA_CI_SSH_SIGNING_KEY }}",
  );
  assert.equal("GIT_COMMITTER_NAME" in rebaseStep.env, false);
  assert.equal("GIT_COMMITTER_EMAIL" in rebaseStep.env, false);
  const captureSteps = workflow.jobs.rebase.steps;
  const bundle = captureSteps.find((step) => step.id === "bundle");
  assert.match(bundle.run, /ci-routine\.mjs --matrix/);
  assert.doesNotMatch(bundle.run, /--changed-from/);
  assert.match(bundle.run, /git bundle create/);
  assert.match(bundle.run, /refs\/codex\/snapshot\/resolutions/);
  const artifact = captureSteps.find((step) => /upload-artifact@/.test(step.uses ?? ""));
  assert.equal(artifact.with.name, "rebased-${{ github.run_attempt }}");
  assert.equal(artifact.with.path, "${{ runner.temp }}/rebased.bundle");
  assert.equal(artifact.with["if-no-files-found"], "error");
  assert.equal(workflow.jobs.routine.needs, "rebase");
  assert.equal(
    workflow.jobs.routine.strategy.matrix,
    "${{ fromJSON(needs.rebase.outputs.matrix) }}",
  );
  const lane = workflow.jobs.routine.steps.at(-1);
  assert.equal(lane.run, "node .github/scripts/rebase-dev.mjs validate");
  assert.equal(lane.env.ROUTINE_LANE, "${{ matrix.lane }}");
  assert.equal(lane.env.TESTED_SHA, "${{ needs.rebase.outputs.candidate-sha }}");
  assert.deepEqual(workflow.jobs.validate.needs, ["rebase", "routine"]);
  assert.equal(workflow.jobs.validate.if, undefined, "default success() gates every dependency");
  const steps = workflow.jobs.validate.steps;
  const publishIndex = steps.findIndex(
    (step) => step.name === "Publish backup and rebased dev atomically",
  );
  const validateIndex = steps.findIndex((step) => step.id === "validate");
  assert.ok(validateIndex < publishIndex);
  assert.equal(steps[validateIndex].run, "node .github/scripts/rebase-dev.mjs check-tree");
  assert.equal(steps[validateIndex].env.TESTED_SHA, "${{ needs.rebase.outputs.candidate-sha }}");
  assert.equal(steps[publishIndex].env.TESTED_SHA, "${{ steps.validate.outputs.tested-sha }}");
  assert.equal(steps[publishIndex].env.GH_TOKEN, "${{ steps.token.outputs.token }}");
  const tokenStep = steps[publishIndex - 1];
  assert.equal(tokenStep.id, "token");
  assert.match(tokenStep.uses, /^actions\/create-github-app-token@/);
  assert.equal(tokenStep.with["permission-workflows"], "write");
  for (const job of [workflow.jobs.routine, workflow.jobs.validate]) {
    assert.deepEqual(job.permissions, { contents: "read" });
    assert.equal(job.steps[0].with.ref, "${{ needs.rebase.outputs.dev-sha }}");
    assert.equal(job.steps[0].with["persist-credentials"], false);
    const download = job.steps.find((step) => /download-artifact@/.test(step.uses ?? ""));
    assert.equal(download.with.name, artifact.with.name);
    assert.equal(download.with.path, "${{ runner.temp }}/rebase-input");
    const restore = job.steps.find((step) => step.name === "Restore the captured candidate");
    assert.match(restore.run, /git checkout --detach/);
    assert.equal(restore.env.CANDIDATE_SHA, "${{ needs.rebase.outputs.candidate-sha }}");
  }
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps) {
      if (step !== rebaseStep) assert.equal(step.env?.PASEO_REBASE_SSH_SIGNING_KEY, undefined);
      if (step !== steps[publishIndex]) assert.equal(step.env?.GH_TOKEN, undefined);
      assert.doesNotMatch(step.run ?? "", /npm run (?:build:server|typecheck|test)/);
    }
  }
  assert.match(steps[publishIndex].run, /::add-mask::/);
  assert.match(steps[publishIndex].run, /GIT_CONFIG_COUNT=1/);
  assert.match(
    steps[publishIndex].run,
    /GIT_CONFIG_KEY_0=http\.https:\/\/github\.com\/\.extraheader/,
  );
  const diagnostics = captureSteps.at(-1);
  assert.equal(diagnostics.if, "failure()");
  assert.match(diagnostics.run, /head -c 16000/);
  assert.match(steps[publishIndex].run, /rebase-dev\.mjs publish/);
  const helper = readFileSync(new URL("./rebase-dev.mjs", import.meta.url), "utf8");
  assert.match(helper, /--reapply-cherry-picks/);
  assert.match(helper, /--empty=stop/);
});

test("validate-only skips publication and never requests a write-capable token", () => {
  const workflow = yaml.load(
    readFileSync(new URL("../workflows/rebase-dev.yml", import.meta.url), "utf8"),
  );
  const steps = workflow.jobs.validate.steps;
  const guarded = steps.filter((step) => step.if === "${{ !inputs.validate_only }}");
  assert.deepEqual(
    guarded.map((step) => step.id ?? step.name),
    ["token", "Publish backup and rebased dev atomically"],
  );
  assert.deepEqual(
    steps.filter((step) => step.if),
    [...guarded, steps.at(-1)],
  );
  const [token, publish] = guarded;
  assert.equal(token.with["permission-contents"], "write");
  assert.equal(token.with["permission-workflows"], "write");
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.jobs.validate.permissions, { contents: "read" });
  assert.deepEqual(
    steps.filter((step) => /create-github-app-token/.test(step.uses ?? "")),
    [token],
  );
  assert.deepEqual(
    steps.filter((step) => /rebase-dev\.mjs publish/.test(step.run ?? "")),
    [publish],
  );
  for (const step of steps) {
    if (step !== token) assert.equal(step.with?.["private-key"], undefined);
    if (step !== publish) assert.equal(step.env?.GH_TOKEN, undefined);
  }
});

test("resolution export and import preserve arbitrary Git blob bytes", async () => {
  const fixture = await makeFixture("binary-resolutions");
  const resolver = join(fixture.directory, "binary-resolver");
  const receiver = join(fixture.directory, "binary-receiver");
  initRepo(resolver);
  git(resolver, "checkout", "-b", "rebase-resolutions");

  const preimage = Buffer.from([0xff, 0x00, 0x80, 0xc3, 0x28]);
  const postimage = Buffer.from([0xfe, 0x00, 0x81, 0xe2, 0x82]);
  writeFileSync(join(fixture.recorder, ".git", "rr-cache", fixture.id, "preimage"), preimage);
  writeFileSync(join(fixture.recorder, ".git", "rr-cache", fixture.id, "postimage"), postimage);

  assert.equal(
    await exportResolutions({ repositoryPath: fixture.recorder, destinationPath: resolver }),
    1,
  );
  commit(resolver, "export binary resolution pair");
  initRepo(receiver);
  git(receiver, "remote", "add", "resolution", resolver);
  git(
    receiver,
    "fetch",
    "resolution",
    "refs/heads/rebase-resolutions:refs/remotes/resolution/rebase-resolutions",
  );
  const resolutionSha = git(receiver, "rev-parse", "refs/remotes/resolution/rebase-resolutions");

  assert.equal(await importResolutions(receiver, resolutionSha), 1);
  assert.deepEqual(
    readFileSync(join(receiver, ".git", "rr-cache", fixture.id, "preimage")),
    preimage,
  );
  assert.deepEqual(
    readFileSync(join(receiver, ".git", "rr-cache", fixture.id, "postimage")),
    postimage,
  );
});

test("known rerere resolution is imported and resumes while preserving adapted context", async () => {
  const fixture = await makeFixture("known", { adaptedContext: true, initiallyEmpty: true });
  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  git(fixture.remote, "tag", "paseo-v0.1.0", fixture.devSha);
  const beforeRefs = git(clone, "ls-remote", "--refs", "origin");

  await assert.rejects(
    rebaseDev({ repositoryPath: clone }),
    /PASEO_REBASE_SSH_SIGNING_KEY is required/,
  );
  await assert.rejects(
    rebaseDev({ repositoryPath: clone, ...signingOptions, signingKey: wrongSigningKey }),
    /does not match the trusted public key/,
  );
  assert.equal(git(clone, "ls-remote", "--refs", "origin"), beforeRefs);

  const snapshots = await rebaseDev({
    repositoryPath: clone,
    ...signingOptions,
    signingKey: testSigningKey.trimEnd(),
  });

  assert.equal(snapshots.dev, fixture.devSha);
  assert.equal(snapshots.upstream, fixture.upstreamSha);
  assert.equal(
    git(clone, "show", "HEAD:shared.txt"),
    content({ target: "resolved target", far: "upstream far" }).trimEnd(),
  );
  assert.equal(git(clone, "merge-base", "--is-ancestor", fixture.upstreamSha, "HEAD"), "");
  assert.match(
    git(clone, "log", "--format=%s", `${fixture.upstreamSha}..HEAD`),
    /originally empty dev commit/,
  );
  assert.match(git(clone, "status", "--porcelain"), /^$/);
  const originalCommits = git(
    clone,
    "rev-list",
    "--reverse",
    `${fixture.upstreamSha}..${fixture.devSha}`,
  ).split("\n");
  const rewrittenCommits = git(
    clone,
    "rev-list",
    "--reverse",
    `${fixture.upstreamSha}..HEAD~2`,
  ).split("\n");
  assert.equal(rewrittenCommits.length, originalCommits.length);
  assert.deepEqual(
    snapshots.commitMapping,
    originalCommits.map((original, index) => ({
      original,
      rewritten: rewrittenCommits[index],
    })),
  );
  const allowedSigners = join(fixture.directory, "allowed-signers");
  writeFileSync(
    allowedSigners,
    `cman101202@gmail.com ${testSigningPublicKey.split(/\s+/).slice(0, 2).join(" ")}\n`,
  );
  for (let index = 0; index < originalCommits.length; index += 1) {
    const original = execFileSync("git", ["cat-file", "commit", originalCommits[index]], {
      cwd: clone,
      encoding: "buffer",
    });
    const rewritten = execFileSync("git", ["cat-file", "commit", rewrittenCommits[index]], {
      cwd: clone,
      encoding: "buffer",
    });
    const separator = Buffer.from("\n\n");
    const originalSeparator = original.indexOf(separator);
    const rewrittenSeparator = rewritten.indexOf(separator);
    const originalHeaders = original.subarray(0, originalSeparator).toString("utf8").split("\n");
    const rewrittenHeaders = rewritten.subarray(0, rewrittenSeparator).toString("utf8").split("\n");
    assert.equal(
      rewrittenHeaders.find((line) => line.startsWith("author ")),
      originalHeaders.find((line) => line.startsWith("author ")),
    );
    assert.equal(
      rewrittenHeaders.find((line) => line.startsWith("committer ")),
      originalHeaders.find((line) => line.startsWith("committer ")),
    );
    assert.deepEqual(
      rewritten.subarray(rewrittenSeparator + 2),
      original.subarray(originalSeparator + 2),
    );
    assert.match(rewrittenHeaders.join("\n"), /gpgsig -----BEGIN SSH SIGNATURE-----/);
    git(
      clone,
      "-c",
      "gpg.format=ssh",
      "-c",
      `gpg.ssh.allowedSignersFile=${allowedSigners}`,
      "verify-commit",
      rewrittenCommits[index],
    );
  }
  assert.ok(snapshots.signedCommits > 0);
  assert.equal(snapshots.provenanceCommits, 1);
  assert.equal(snapshots.boundaryCommits, 1);
  assert.equal(
    JSON.parse(readFileSync(join(clone, "release-please-config.json")))["last-release-sha"],
    rewrittenCommits.at(-1),
  );
  assert.equal(
    JSON.parse(readFileSync(join(clone, ".github/fork-release.json"))).upstreamBase,
    fixture.upstreamSha,
  );
  git(
    clone,
    "-c",
    "gpg.format=ssh",
    "-c",
    `gpg.ssh.allowedSignersFile=${allowedSigners}`,
    "verify-commit",
    "HEAD",
  );
  assert.equal(
    await validateRebase({ repositoryPath: clone, runChecks: async () => {} }),
    git(clone, "rev-parse", "HEAD"),
  );
  git(
    clone,
    "push",
    `--force-with-lease=refs/heads/dev:${fixture.devSha}`,
    "origin",
    "HEAD:refs/heads/dev",
  );
  const repeated = join(fixture.directory, "repeat-checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, repeated);
  const beforeRepeat = git(repeated, "rev-parse", "HEAD");
  const beforeRepeatCount = git(repeated, "rev-list", "--count", "HEAD");
  const remoteBefore = git(repeated, "ls-remote", "--refs", "origin");
  await assert.rejects(
    rebaseDev({ repositoryPath: repeated, ...signingOptions }),
    /already incorporates captured upstream; no rebase is needed/,
  );
  assert.equal(git(repeated, "rev-parse", "HEAD"), beforeRepeat);
  assert.equal(git(repeated, "rev-list", "--count", "HEAD"), beforeRepeatCount);
  assert.equal(git(repeated, "symbolic-ref", "--short", "HEAD"), "dev");
  assert.equal(git(repeated, "status", "--porcelain"), "");
  assert.equal(
    existsSync(join(repeated, ".git", "rr-cache")),
    false,
    "Refuse before importing resolutions",
  );
  assert.equal(git(repeated, "ls-remote", "--refs", "origin"), remoteBefore);
});

test("release boundary maps the newest tagged or configured replay commit", () => {
  const sha = (character) => character.repeat(40);
  const tags = parseReleaseTags(
    [
      `${sha("1")}\trefs/tags/paseo-v0.1.0`,
      `${sha("2")}\trefs/tags/paseo-v0.2.0`,
      `${sha("3")}\trefs/tags/paseo-v0.2.0^{}`,
      `${sha("4")}\trefs/tags/paseo-dryrun-12`,
      `${sha("5")}\trefs/tags/v9.9.9`,
    ].join("\n"),
  );
  assert.deepEqual([...tags].sort(), [sha("1"), sha("3")]);

  const original = [sha("1"), sha("a"), sha("3"), sha("b")];
  const rebased = [sha("c"), sha("d"), sha("e"), sha("f")];
  assert.deepEqual(releaseBoundary(original, rebased, tags), {
    original: sha("3"),
    rewritten: sha("e"),
  });
  // A boundary an earlier rebase recorded moves again; a newer tag wins over it.
  assert.deepEqual(releaseBoundary(original, rebased, [sha("a"), undefined]), {
    original: sha("a"),
    rewritten: sha("d"),
  });
  assert.equal(releaseBoundary(original, rebased, [sha("9")]), null);
  assert.throws(() => releaseBoundary(original, rebased.slice(1), tags), /every replayed commit/);
});

test("upstream version changes and missing fork authority stop before publication", async () => {
  const fixture = await makeFixture("fork-version");
  const seed = join(fixture.directory, "seed");
  git(seed, "checkout", "upstream/main");
  writeFileSync(
    join(seed, "package.json"),
    JSON.stringify({ name: "fixture", version: "0.12.0", workspaces: [] }) + "\n",
  );
  commit(seed, "chore: bump upstream version");
  git(seed, "push", "origin", "HEAD:refs/heads/upstream/main");
  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  const beforeRefs = git(clone, "ls-remote", "--refs", "origin");
  await assert.rejects(
    rebaseDev({ repositoryPath: clone, ...signingOptions }),
    /conflict|resolution/i,
  );
  assert.equal(git(clone, "ls-remote", "--refs", "origin"), beforeRefs);
  git(seed, "checkout", "dev");
  git(seed, "rm", ".github/fork-release.json");
  commit(seed, "test: remove required authority");
  git(seed, "push", "origin", "HEAD:refs/heads/dev");
  const missingRefs = git(clone, "ls-remote", "--refs", "origin");
  const missing = join(fixture.directory, "missing");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, missing);
  await assert.rejects(
    rebaseDev({ repositoryPath: missing, ...signingOptions }),
    /fork-release.json/,
  );
  assert.equal(git(missing, "ls-remote", "--refs", "origin"), missingRefs);
});

test("unknown conflict stops without publishing any refs", async () => {
  const fixture = await makeFixture("unknown", { unknown: true });
  const clone = join(fixture.directory, "checkout");
  const diagnostics = join(fixture.directory, "diagnostics.txt");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  const beforeRefs = git(clone, "ls-remote", "--refs", "origin");

  await assert.rejects(
    rebaseDev({ repositoryPath: clone, diagnosticsPath: diagnostics, ...signingOptions }),
    /without a safely reusable completed resolution/,
  );

  const conflicts = git(clone, "ls-files", "-u");
  assert.match(conflicts, /shared\.txt/);
  assert.equal(git(clone, "ls-remote", "--refs", "origin"), beforeRefs);
  const diagnosticText = readFileSync(diagnostics, "utf8");
  assert.match(diagnosticText, /Starting refs:/);
  assert.match(diagnosticText, /diff --cc shared\.txt/);
});

test("clean merges drop like rebase and web-flow committers become the signing identity", async () => {
  const fixture = await makeFixture("mixed-history", { mergeHistory: "clean" });
  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);

  await rebaseDev({ repositoryPath: clone, ...signingOptions });

  const replayed = `${fixture.upstreamSha}..HEAD~1`;
  assert.equal(git(clone, "rev-list", "--merges", replayed), "");
  assert.equal(git(clone, "show", "HEAD:side.txt"), "side");
  const committers = git(clone, "log", "--format=%s|%cn <%ce> %cd", "--date=raw", replayed);
  assert.deepEqual(
    committers
      .split("\n")
      .filter((line) => !line.startsWith("dev "))
      .sort(),
    [
      "side edit|Clement Liaw <cman101202@gmail.com> 1700000600 +0000",
      `web merge|Clement Liaw <${devMetadata().GIT_COMMITTER_EMAIL}> 1700000700 +0000`,
    ],
  );
});

test("an upstream fixup applies exactly as one signed commit or stops the run", async () => {
  const fixture = await makeFixture("fixup");
  const fixupPath = join(fixture.resolverPath, "fixups", `${fixture.upstreamSha}.patch`);
  mkdirSync(join(fixture.resolverPath, "fixups"));
  const run = async (patch) => {
    writeFileSync(fixupPath, patch);
    commit(fixture.resolverPath, "fixup");
    git(fixture.resolverPath, "push", "origin", "HEAD:refs/heads/rebase-resolutions");
    const clone = join(fixture.directory, `checkout-${patch.length}`);
    git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
    return { clone, result: rebaseDev({ repositoryPath: clone, ...signingOptions }) };
  };

  const stale = await run("--- a/fixup.txt\n+++ b/fixup.txt\n@@ -1 +1 @@\n-stale\n+adapted\n");
  await assert.rejects(stale.result, /does not apply/);

  const { clone, result } = await run(
    "diff --git a/fixup.txt b/fixup.txt\nnew file mode 100644\n--- /dev/null\n+++ b/fixup.txt\n@@ -0,0 +1 @@\n+adapted\n",
  );
  assert.equal((await result).fixupCommits, 1);
  assert.equal(git(clone, "show", "HEAD:fixup.txt"), "adapted");
  assert.match(git(clone, "log", "--format=%s"), /adapt incorporated upstream to the fork/);
});

test("a workflow added upstream stops the run until a fixup deletes it", async () => {
  const fixture = await makeFixture("inherited-workflow");
  const seed = join(fixture.directory, "seed");
  git(seed, "checkout", "upstream/main");
  mkdirSync(join(seed, ".github", "workflows"), { recursive: true });
  writeFileSync(join(seed, ".github", "workflows", "upstream.yml"), "on: push\n");
  commit(seed, "ci: add upstream workflow");
  git(seed, "push", "origin", "HEAD:refs/heads/upstream/main");
  const upstreamSha = git(seed, "rev-parse", "HEAD");
  const rebase = (name) => {
    const clone = join(fixture.directory, name);
    git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
    return { clone, result: rebaseDev({ repositoryPath: clone, ...signingOptions }) };
  };

  await assert.rejects(
    rebase("inherited").result,
    /upstream workflows to dev: \.github\/workflows\/upstream\.yml/,
  );

  mkdirSync(join(fixture.resolverPath, "fixups"));
  writeFileSync(
    join(fixture.resolverPath, "fixups", `${upstreamSha}.patch`),
    "diff --git a/.github/workflows/upstream.yml b/.github/workflows/upstream.yml\ndeleted file mode 100644\n--- a/.github/workflows/upstream.yml\n+++ /dev/null\n@@ -1 +0,0 @@\n-on: push\n",
  );
  commit(fixture.resolverPath, "fixup: drop upstream workflow");
  git(fixture.resolverPath, "push", "origin", "HEAD:refs/heads/rebase-resolutions");
  const { clone, result } = rebase("dropped");
  assert.equal((await result).fixupCommits, 1);
  assert.equal(git(clone, "ls-tree", "--name-only", "HEAD", "--", ".github/workflows/"), "");
});

test("an upstream doc at the top of docs/ with a dead link stops the run until a fixup moves it", async () => {
  const fixture = await makeFixture("misplaced-upstream-doc");
  const seed = join(fixture.directory, "seed");
  git(seed, "checkout", "upstream/main");
  mkdirSync(join(seed, "docs"), { recursive: true });
  writeFileSync(
    join(seed, "docs", "new.md"),
    "See [ok](../shared.txt) and [gone](../missing.md#x).\n",
  );
  commit(seed, "docs: add upstream doc");
  git(seed, "push", "origin", "HEAD:refs/heads/upstream/main");
  const upstreamSha = git(seed, "rev-parse", "HEAD");
  const rebase = (name) => {
    const clone = join(fixture.directory, name);
    git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
    return { clone, result: rebaseDev({ repositoryPath: clone, ...signingOptions }) };
  };

  await assert.rejects(
    rebase("misplaced").result,
    /adds upstream docs at the top of docs\/: docs\/new\.md; breaks doc links: docs\/new\.md -> \.\.\/missing\.md\./,
  );

  mkdirSync(join(fixture.resolverPath, "fixups"));
  writeFileSync(
    join(fixture.resolverPath, "fixups", `${upstreamSha}.patch`),
    "diff --git a/docs/new.md b/docs/new.md\ndeleted file mode 100644\n--- a/docs/new.md\n+++ /dev/null\n@@ -1 +0,0 @@\n-See [ok](../shared.txt) and [gone](../missing.md#x).\n" +
      "diff --git a/docs/upstream/new.md b/docs/upstream/new.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/upstream/new.md\n@@ -0,0 +1 @@\n+See [ok](../../shared.txt).\n",
  );
  commit(fixture.resolverPath, "fixup: move upstream doc");
  git(fixture.resolverPath, "push", "origin", "HEAD:refs/heads/rebase-resolutions");
  const { clone, result } = rebase("moved");
  assert.equal((await result).fixupCommits, 1);
  assert.equal(
    git(clone, "ls-tree", "-r", "--name-only", "HEAD", "--", "docs/"),
    "docs/upstream/new.md",
  );
});

test("a merge carrying hand edits stops before the replay", async () => {
  const fixture = await makeFixture("hand-edited-merge", { mergeHistory: "hand-edited" });
  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  const beforeRefs = git(clone, "ls-remote", "--refs", "origin");

  await assert.rejects(
    rebaseDev({ repositoryPath: clone, ...signingOptions }),
    /is not Git's clean merge of its parents/,
  );
  assert.equal(git(clone, "ls-remote", "--refs", "origin"), beforeRefs);
});

test("a pick a reused resolution settles on upstream's side replays as an empty commit", async () => {
  const fixture = await makeFixture("resolved-empty");
  const seed = join(fixture.directory, "seed");
  git(seed, "checkout", "upstream/main");
  writeFileSync(join(seed, "other.txt"), "upstream superset\n");
  commit(seed, "upstream adds other");
  git(seed, "push", "origin", "HEAD:refs/heads/upstream/main");
  git(seed, "checkout", "dev");
  writeFileSync(join(seed, "other.txt"), "fork subset\n");
  commit(seed, "fork adds other", devMetadata());
  git(seed, "push", "origin", "HEAD:refs/heads/dev");

  // Record that the fork's pick resolves to upstream's file.
  const { recorder } = fixture;
  git(recorder, "fetch", "origin");
  git(recorder, "checkout", "--detach", "origin/upstream/main");
  assert.throws(() => git(recorder, "-c", "rerere.enabled=true", "cherry-pick", "origin/dev"));
  writeFileSync(join(recorder, "other.txt"), "upstream superset\n");
  git(recorder, "-c", "rerere.enabled=true", "rerere");
  git(recorder, "cherry-pick", "--abort");
  await exportResolutions({ repositoryPath: recorder, destinationPath: fixture.resolverPath });
  commit(fixture.resolverPath, "record upstream-side resolution");
  git(fixture.resolverPath, "push", "origin", "HEAD:refs/heads/rebase-resolutions");

  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  await rebaseDev({ repositoryPath: clone, ...signingOptions });

  assert.equal(git(clone, "show", "HEAD:other.txt"), "upstream superset");
  const upstream = git(clone, "rev-parse", "origin/upstream/main");
  const replayed = git(clone, "log", "--format=%H %s", `${upstream}..HEAD`).split("\n");
  const emptied = replayed.find((line) => line.endsWith(" fork adds other"));
  assert.ok(emptied);
  assert.equal(git(clone, "diff-tree", "--no-commit-id", "--name-only", emptied.split(" ")[0]), "");
});

test("a newly empty replay stops with rebase state intact", async () => {
  const fixture = await makeFixture("newly-empty", { newlyEmpty: true });
  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  const beforeRefs = git(clone, "ls-remote", "--refs", "origin");

  await assert.rejects(
    rebaseDev({ repositoryPath: clone, ...signingOptions }),
    /without a safely reusable completed resolution/,
  );

  assert.ok(git(clone, "rev-parse", "-q", "--verify", "REBASE_HEAD"));
  assert.match(git(clone, "status"), /rebase in progress/);
  assert.equal(git(clone, "ls-remote", "--refs", "origin"), beforeRefs);
});

test("schema-only resolution branch imports and leaves an unknown conflict diagnosable", async () => {
  const fixture = await makeFixture("schema-only");
  git(fixture.resolverPath, "rm", "-r", "resolutions");
  commit(fixture.resolverPath, "initialize empty resolution cache");
  git(fixture.resolverPath, "push", "--force", "origin", "HEAD:refs/heads/rebase-resolutions");
  const clone = join(fixture.directory, "checkout");
  const diagnostics = join(fixture.directory, "diagnostics.txt");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);

  await assert.rejects(
    rebaseDev({ repositoryPath: clone, diagnosticsPath: diagnostics, ...signingOptions }),
    /without a safely reusable completed resolution/,
  );

  assert.match(readFileSync(diagnostics, "utf8"), /Starting refs:/);
  assert.match(readFileSync(diagnostics, "utf8"), /Conflict diff/);
  assert.notEqual(git(clone, "ls-files", "-u"), "");
});

test("export and import refuse symlinked rerere variants", async () => {
  const fixture = await makeFixture("symlink");
  const sourceVariant = join(fixture.recorder, ".git", "rr-cache", fixture.id, "preimage");
  const savedVariant = `${sourceVariant}.saved`;
  git(fixture.resolverPath, "checkout", "--detach");
  // Replace the completed source record with a symlink; the exporter must reject it before writing.
  const destination = join(fixture.directory, "unsafe-export");
  initRepo(destination);
  git(destination, "checkout", "-b", "rebase-resolutions");
  const variantContents = readFileSync(sourceVariant);
  unlinkSync(sourceVariant);
  writeFileSync(savedVariant, variantContents);
  symlinkSync(savedVariant, sourceVariant);
  await assert.rejects(
    exportResolutions({ repositoryPath: fixture.recorder, destinationPath: destination }),
    /not a regular file/,
  );
  assert.equal(existsSync(join(destination, "schema.json")), false);

  // A committed symlink is represented by mode 120000 and must fail import before rr-cache writes.
  git(fixture.resolverPath, "checkout", "rebase-resolutions");
  unlinkSync(join(fixture.resolverPath, "resolutions", fixture.id, "preimage"));
  symlinkSync("postimage", join(fixture.resolverPath, "resolutions", fixture.id, "preimage"));
  commit(fixture.resolverPath, "add invalid resolution symlink");
  git(fixture.resolverPath, "push", "--force", "origin", "HEAD:refs/heads/rebase-resolutions");
  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  await assert.rejects(
    rebaseDev({ repositoryPath: clone, ...signingOptions }),
    /Unsupported path or file mode/,
  );
  assert.equal(existsSync(join(clone, ".git", "rr-cache", fixture.id)), false);
});

test("atomic publication saves captured dev and rejects a stale dev lease", async () => {
  const fixture = await makeFixture("publish");
  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  const captured = await rebaseDev({ repositoryPath: clone, ...signingOptions });
  const captures = {
    devSha: captured.dev,
    upstreamSha: captured.upstream,
    resolutionsSha: captured.resolutions,
  };

  await assert.rejects(
    validateRebase({
      repositoryPath: clone,
      runChecks: async () => {
        throw new Error("fixture check failed");
      },
    }),
    /fixture check failed/,
  );
  assert.equal(git(fixture.remote, "rev-parse", "refs/heads/dev"), fixture.devSha);
  assert.equal(git(clone, "ls-remote", "--refs", "origin", "refs/heads/backup/rebase-dev/*"), "");
  const testedSha = await validateRebase({ repositoryPath: clone, runChecks: async () => {} });
  writeFileSync(join(clone, "unexpected.txt"), "untracked input");
  await assert.rejects(
    publishRebase({ repositoryPath: clone, ...captures, testedSha, runId: "90000" }),
    /clean tracked and nonignored/,
  );
  unlinkSync(join(clone, "unexpected.txt"));
  for (const [name, ref] of [
    ["upstream", "refs/heads/upstream/main"],
    ["resolutions", "refs/heads/rebase-resolutions"],
  ]) {
    await assert.rejects(
      publishRebase({
        repositoryPath: clone,
        ...captures,
        [`${name}Sha`]: undefined,
        testedSha,
        runId: "90000",
      }),
      new RegExp(`A captured ${name} SHA is required`),
    );
    for (const moved of [fixture.devSha, null]) {
      if (moved) git(fixture.remote, "update-ref", ref, moved, captured[name]);
      else git(fixture.remote, "update-ref", "-d", ref, captured[name]);
      await assert.rejects(
        publishRebase({ repositoryPath: clone, ...captures, testedSha, runId: "90000" }),
        new RegExp(`Captured ${name} ref moved or is missing`),
      );
      assert.equal(git(fixture.remote, "rev-parse", "refs/heads/dev"), fixture.devSha);
      assert.equal(
        git(clone, "ls-remote", "--refs", "origin", "refs/heads/backup/rebase-dev/*"),
        "",
      );
      git(fixture.remote, "update-ref", ref, captured[name]);
    }
  }
  const first = await publishRebase({
    repositoryPath: clone,
    ...captures,
    testedSha,
    runId: "90001",
    runAttempt: "1",
  });
  assert.equal(git(fixture.remote, "rev-parse", first.backupRef), fixture.devSha);
  assert.equal(git(fixture.remote, "rev-parse", "refs/heads/dev"), first.rewritten);

  writeFileSync(join(clone, "after-publish.txt"), "make the second push non-empty\n");
  commit(clone, "local unpublished change");
  await assert.rejects(
    publishRebase({ repositoryPath: clone, ...captures, testedSha, runId: "90002" }),
    /HEAD differs/,
  );

  await assert.rejects(
    publishRebase({
      repositoryPath: clone,
      ...captures,
      testedSha: git(clone, "rev-parse", "HEAD"),
      runId: "90002",
      runAttempt: "1",
    }),
    /Atomic backup\/rebase push failed/,
  );
  assert.notEqual(git(fixture.remote, "rev-parse", "refs/heads/dev"), fixture.devSha);
  assert.equal(
    git(clone, "ls-remote", "--refs", "origin", "refs/heads/backup/rebase-dev/90002-1"),
    "",
  );
});

test("validation names dirty paths without contents and bounds the listing", async () => {
  const repositoryPath = join(root, "dirty-paths-checkout");
  initRepo(repositoryPath);
  writeFileSync(join(repositoryPath, "tracked.txt"), "original\n");
  commit(repositoryPath, "dirty paths fixture");
  const privateContents = "PRIVATE_CONTENT_MUST_NOT_BE_PRINTED";
  writeFileSync(join(repositoryPath, "tracked.txt"), privateContents);
  mkdirSync(join(repositoryPath, "untracked"));
  for (let index = 0; index < 50; index++) {
    writeFileSync(
      join(repositoryPath, "untracked", `${String(index).padStart(2, "0")}.txt`),
      privateContents,
    );
  }
  writeFileSync(join(repositoryPath, "untracked", "00-line\nbreak.txt"), privateContents);
  let checksRan = false;
  await assert.rejects(
    validateRebase({
      repositoryPath,
      runChecks: async () => {
        checksRan = true;
      },
    }),
    (error) => {
      const lines = error.message.split("\n");
      assert.equal(lines[0], "Validation requires a clean tracked and nonignored working tree");
      assert.equal(lines[1], "Dirty paths: 52 total (showing first 50)");
      assert.deepEqual(
        lines.slice(2),
        git(repositoryPath, "status", "--porcelain=v1", "-uall").trimEnd().split("\n").slice(0, 50),
      );
      assert.equal(lines.length, 52);
      assert.match(error.message, / M tracked\.txt/);
      assert.match(error.message, /\?\? untracked\/00\.txt/);
      assert.match(error.message, /line\\nbreak\.txt/);
      assert.doesNotMatch(error.message, /untracked\/49\.txt/);
      assert.doesNotMatch(error.message, new RegExp(privateContents));
      return true;
    },
  );
  assert.equal(checksRan, false);
});

test("validation CLI binds the shared command to a clean tested SHA", async () => {
  const repositoryPath = join(root, "validation-checkout");
  const bin = join(root, "validation-bin");
  initRepo(repositoryPath);
  mkdirSync(bin);
  writeFileSync(join(repositoryPath, "tracked.txt"), "original\n");
  writeFileSync(join(repositoryPath, ".gitignore"), ".env*\n.dev.vars*\nnode_modules/\n");
  writeFileSync(join(repositoryPath, ".env.example"), "EXAMPLE=1\n");
  git(repositoryPath, "add", "-f", ".env.example");
  commit(repositoryPath, "validation fixture");
  const originalSha = git(repositoryPath, "rev-parse", "HEAD");
  for (const name of ["dev", "upstream", "resolutions"])
    git(repositoryPath, "update-ref", `refs/codex/snapshot/${name}`, originalSha);
  const invocation = join(root, "validation-invocation.json");
  const output = join(root, "validation-output.txt");
  const summary = join(root, "validation-summary.md");
  const fakeMise = join(bin, "mise");
  writeFileSync(
    fakeMise,
    `#!/usr/bin/env node
const fs = require("node:fs");
const cp = require("node:child_process");
fs.writeFileSync(process.env.FIXTURE_INVOCATION, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), sha: cp.execFileSync("git", ["rev-parse", "HEAD"], {encoding:"utf8"}).trim() }));
if (process.env.FIXTURE_MODE === "fail") process.exit(17);
if (process.env.FIXTURE_MODE === "dirty") fs.writeFileSync("tracked.txt", "changed");
if (process.env.FIXTURE_MODE === "override") fs.writeFileSync(".env.local", "LOCAL=1");
if (process.env.FIXTURE_MODE === "move") cp.execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "moved"]);
`,
  );
  chmodSync(fakeMise, 0o755);
  const invoke = (mode = "success", extraEnv = {}, subcommand = "validate") => {
    rmSync(output, { force: true });
    rmSync(summary, { force: true });
    rmSync(invocation, { force: true });
    return spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./rebase-dev.mjs", import.meta.url)), subcommand],
      {
        cwd: repositoryPath,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          FIXTURE_INVOCATION: invocation,
          FIXTURE_MODE: mode,
          // The parent quality lane also runs this CLI fixture.
          ROUTINE_LANE: undefined,
          TESTED_SHA: undefined,
          ...extraEnv,
        },
      },
    );
  };
  assert.equal(invoke().status, 0);
  assert.deepEqual(JSON.parse(readFileSync(invocation, "utf8")), {
    args: ["run", "--skip-tools", "ci:routine"],
    cwd: realpathSync(repositoryPath),
    sha: originalSha,
  });
  assert.equal(readFileSync(output, "utf8"), `tested-sha=${originalSha}\n`);
  assert.equal(
    readFileSync(summary, "utf8"),
    `\n## Routine validation passed\n\nTested SHA: ${originalSha}\n\nTested tree: ${git(repositoryPath, "rev-parse", `${originalSha}^{tree}`)}\n`,
  );
  assert.equal(invoke("success", { ROUTINE_LANE: "quality", TESTED_SHA: originalSha }).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(invocation, "utf8")).args, [
    "run",
    "--skip-tools",
    "ci:routine",
    "--lane",
    "quality",
  ]);
  const wrongHead = invoke("success", { ROUTINE_LANE: "quality", TESTED_SHA: "f".repeat(40) });
  assert.equal(wrongHead.status, 1);
  assert.match(wrongHead.stderr, /HEAD differs/);
  assert.equal(existsSync(invocation), false, "wrong candidate fails before running checks");
  assert.equal(existsSync(output), false);
  assert.equal(invoke("success", { TESTED_SHA: originalSha }, "check-tree").status, 0);
  assert.equal(existsSync(invocation), false, "final gate must not rerun routine");
  assert.equal(readFileSync(output, "utf8"), `tested-sha=${originalSha}\n`);
  assert.equal(invoke("success", { TESTED_SHA: "" }, "check-tree").status, 1);
  assert.equal(existsSync(output), false);
  for (const [mode, error] of [
    ["fail", /Routine verification failed \(17\)/],
    ["dirty", /clean tracked/],
    ["override", /Local environment override/],
    ["move", /HEAD differs/],
  ]) {
    const result = invoke(mode, { ROUTINE_LANE: "quality", TESTED_SHA: originalSha });
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(
        `Captured inputs: .*"dev":"${originalSha}".*"upstream":"${originalSha}".*"resolutions":"${originalSha}"`,
      ),
    );
    assert.match(result.stderr, error);
    assert.equal(existsSync(output), false);
    assert.equal(existsSync(summary), false);
    git(repositoryPath, "reset", "--hard", originalSha);
    rmSync(join(repositoryPath, ".env.local"), { force: true });
  }
  writeFileSync(join(repositoryPath, "tracked.txt"), "changed before checking");
  assert.match(invoke().stderr, /clean tracked/);
  assert.equal(existsSync(invocation), false);
  git(repositoryPath, "reset", "--hard", originalSha);
  writeFileSync(join(repositoryPath, "untracked.txt"), "input");
  assert.match(invoke().stderr, /clean tracked/);
  assert.equal(existsSync(invocation), false);
  unlinkSync(join(repositoryPath, "untracked.txt"));
  for (const [directory, name] of [
    ["", ".env.local"],
    ["packages/server", ".env"],
    ["plugins", ".dev.vars"],
  ]) {
    const location = join(repositoryPath, directory);
    mkdirSync(location, { recursive: true });
    const override = join(location, name);
    writeFileSync(override, "LOCAL=1\n");
    assert.match(invoke().stderr, /Local environment override/);
    assert.equal(existsSync(invocation), false);
    assert.equal(existsSync(override), true);
    unlinkSync(override);
  }
  const workflow = yaml.load(
    readFileSync(new URL("../workflows/rebase-dev.yml", import.meta.url), "utf8"),
  );
  const bundleStep = workflow.jobs.rebase.steps.find((step) => step.id === "bundle");
  const restoreStep = workflow.jobs.routine.steps.find(
    (step) => step.name === "Restore the captured candidate",
  );
  const transfer = join(root, "bundle-transfer");
  mkdirSync(join(transfer, "rebase-input"), { recursive: true });
  writeFileSync(join(repositoryPath, "candidate.txt"), "candidate only\n");
  commit(repositoryPath, "candidate for lane transfer");
  const candidateSha = git(repositoryPath, "rev-parse", "HEAD");
  git(repositoryPath, "tag", "candidate-tag");
  execFileSync(
    "bash",
    ["-euc", bundleStep.run.slice(bundleStep.run.indexOf("git bundle create"))],
    { cwd: repositoryPath, env: { ...process.env, RUNNER_TEMP: join(transfer, "rebase-input") } },
  );
  const receiver = join(root, "bundle-receiver");
  initRepo(receiver);
  execFileSync("bash", ["-euc", restoreStep.run], {
    cwd: receiver,
    env: { ...process.env, RUNNER_TEMP: transfer, CANDIDATE_SHA: candidateSha },
  });
  assert.equal(git(receiver, "rev-parse", "HEAD"), candidateSha);
  assert.equal(
    git(receiver, "rev-parse", "HEAD^{tree}"),
    git(repositoryPath, "rev-parse", "HEAD^{tree}"),
  );
  for (const name of ["dev", "upstream", "resolutions"])
    assert.equal(git(receiver, "rev-parse", `refs/codex/snapshot/${name}`), originalSha);
  assert.equal(git(receiver, "rev-parse", "refs/tags/candidate-tag"), candidateSha);
  await validateRebase({
    repositoryPath: receiver,
    expectedSha: candidateSha,
    reportInputs: (inputs) =>
      assert.deepEqual(inputs, {
        dev: originalSha,
        upstream: originalSha,
        resolutions: originalSha,
      }),
    runChecks: async () => {},
  });
});

test("ledger drops exact stable identities and preserves retained signatures and release mapping", async () => {
  const fixture = await makeFixture("ledger-drops", { initiallyEmpty: true });
  const seed = join(fixture.directory, "seed");
  git(seed, "checkout", "dev");
  const metadata = devMetadata(
    "Ledger Author",
    "ledger@example.invalid",
    "1700000900 +0000",
    "Clement Liaw",
    "1700000901 +0000",
  );
  writeFileSync(join(seed, "redundant.bin"), Buffer.from([0, 1, 2, 255]));
  git(seed, "add", "-A");
  gitWithEnv(seed, metadata, "commit", "-m", "full superseded binary");
  // User diff configuration must not hide binary data or gitlinks from the identity.
  writeFileSync(join(seed, ".git/info/attributes"), "*.bin diff=hidebinary\n");
  git(seed, "config", "diff.hidebinary.textconv", "true");
  git(seed, "config", "diff.ignoreSubmodules", "all");
  const originalFull = git(seed, "rev-parse", "HEAD");
  const fullIdentity = await commitIdentity(seed, originalFull);
  assert.ok(fullIdentity.patch_id, "binary changes must have an identity despite textconv");
  git(seed, "config", "--unset", "diff.hidebinary.textconv");
  assert.deepEqual(await commitIdentity(seed, originalFull), fullIdentity);
  git(seed, "config", "diff.hidebinary.textconv", "true");
  // Change parents, as a future rebase does, without changing this patch or its subject.
  git(seed, "reset", "--hard", "HEAD^");
  writeFileSync(join(seed, "unmatched.txt"), "new unmatched descendant\n");
  git(seed, "add", "-A");
  gitWithEnv(seed, metadata, "commit", "-m", "new unmatched descendant");
  gitWithEnv(seed, metadata, "cherry-pick", originalFull);
  const full = git(seed, "rev-parse", "HEAD");
  assert.notEqual(full, originalFull);
  assert.deepEqual(await commitIdentity(seed, full), fullIdentity);
  gitWithEnv(seed, metadata, "commit", "--allow-empty", "-m", "obsolete empty marker");
  const empty = git(seed, "rev-parse", "HEAD");
  writeFileSync(join(seed, "kept.txt"), "retained boundary\n");
  git(seed, "add", "-A");
  gitWithEnv(seed, metadata, "commit", "-m", "keep boundary\n\nmessage bytes");
  const kept = git(seed, "rev-parse", "HEAD");
  git(fixture.remote, "tag", "paseo-v0.1.0", fixture.devSha);
  git(seed, "tag", "paseo-v0.2.0", kept);
  const rows = [
    {
      sha: originalFull,
      ...fullIdentity,
      category: "fully superseded",
      reason: "Upstream owns this binary.",
    },
    {
      sha: empty,
      ...(await commitIdentity(seed, empty)),
      category: "empty/history-only",
      reason: "Obsolete nonrelease marker.",
    },
    {
      sha: kept,
      ...(await commitIdentity(seed, kept)),
      category: "partially superseded",
      reason: "Release boundary remains.",
      review_receipt: {
        upstream: fixture.upstreamSha,
        patch_id: (await commitIdentity(seed, kept)).patch_id,
        decision: "retain",
        evidence: "https://example.invalid/review/immutable-snapshot",
      },
    },
  ];
  mkdirSync(join(seed, "docs"), { recursive: true });
  writeFileSync(
    join(seed, "docs/upstream-rebase-inventory.json"),
    JSON.stringify({ version: 2, refs: { target: fixture.upstreamSha }, fork: rows }),
  );
  writeFileSync(
    join(seed, "release-please-config.json"),
    JSON.stringify({ "last-release-sha": kept }),
  );
  git(seed, "add", "-A");
  gitWithEnv(seed, metadata, "commit", "-m", "chore: capture ledger");
  git(seed, "push", "origin", "dev", "--tags");
  const clone = join(fixture.directory, "checkout");
  git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
  git(clone, "config", "rebase.autoSquash", "true");
  git(clone, "config", "rebase.abbreviateCommands", "true");
  git(clone, "config", "rebase.instructionFormat", "%h %s");
  const diagnostics = join(fixture.directory, "diagnostics.txt");
  const refs = git(clone, "ls-remote", "--refs", "origin");
  const summary = join(fixture.directory, "replay-summary.md");
  const result = await rebaseDev({
    repositoryPath: clone,
    diagnosticsPath: diagnostics,
    summaryPath: summary,
    ...signingOptions,
  });
  assert.deepEqual(
    result.drops.map(({ sha, category }) => ({ sha, category })),
    [
      { sha: full, category: "fully superseded" },
      { sha: empty, category: "empty/history-only" },
    ],
  );
  assert.equal(existsSync(join(clone, "redundant.bin")), false);
  assert.equal(readFileSync(join(clone, "unmatched.txt"), "utf8"), "new unmatched descendant\n");
  const subjects = git(clone, "log", "--format=%s", `${fixture.upstreamSha}..HEAD`);
  assert.doesNotMatch(subjects, /full superseded binary|obsolete empty marker/);
  assert.match(subjects, /originally empty dev commit/);
  assert.match(subjects, /keep boundary/);
  const rewritten = git(clone, "log", "--format=%H", "--grep=^keep boundary$", "HEAD");
  assert.equal(
    JSON.parse(readFileSync(join(clone, "release-please-config.json")))["last-release-sha"],
    rewritten,
  );
  for (const format of ["%an%n%ae%n%aI", "%B"])
    assert.equal(
      git(clone, "show", "-s", `--format=${format}`, rewritten),
      git(seed, "show", "-s", `--format=${format}`, kept),
    );
  assert.match(git(clone, "cat-file", "commit", rewritten), /gpgsig -----BEGIN SSH SIGNATURE-----/);
  const replaySummary = readFileSync(summary, "utf8");
  assert.match(replaySummary, /Replay completed \(validation pending\)/);
  assert.doesNotMatch(replaySummary, /Routine validation passed|Tested SHA|Tested tree/);
  assert.ok(replaySummary.includes(fixture.upstreamSha));
  assert.ok(replaySummary.includes(result.dev));
  assert.ok(replaySummary.includes(result.resolutions));
  const signedReplay = git(clone, "rev-list", "--reverse", `${fixture.upstreamSha}..HEAD~2`).split(
    "\n",
  );
  assert.deepEqual(
    result.commitMapping.map(({ rewritten: signedSha }) => signedSha),
    signedReplay,
  );
  assert.deepEqual(
    result.commitMapping.find(({ original }) => original === kept),
    { original: kept, rewritten },
  );
  for (const { original, rewritten: signedSha } of result.commitMapping) {
    assert.ok(![full, empty].includes(original));
    assert.ok(replaySummary.includes(`| ${original} | ${signedSha} |`));
  }
  for (const dropped of [full, empty])
    assert.ok(replaySummary.includes(`| ${dropped} | Dropped by reviewed ledger |`));
  const report = readFileSync(diagnostics, "utf8");
  assert.match(report, /Upstream owns this binary/);
  assert.match(report, /Obsolete nonrelease marker/);
  assert.ok(report.includes(full));
  assert.equal(git(clone, "ls-remote", "--refs", "origin"), refs);
});

test("ledger fails closed before replay for partial, mismatched, ambiguous and stale decisions", async () => {
  const fixture = await makeFixture("ledger-refusals");
  const seed = join(fixture.directory, "seed");
  git(seed, "checkout", "dev");
  const metadata = devMetadata(
    "Ledger Author",
    "ledger@example.invalid",
    "1700000900 +0000",
    "Clement Liaw",
    "1700000901 +0000",
  );
  const identity = await commitIdentity(seed, fixture.devSha);
  const row = {
    sha: fixture.devSha,
    ...identity,
    category: "fully superseded",
    reason: "Inherited evidence requiring review.",
  };
  mkdirSync(join(seed, "docs"), { recursive: true });
  const cases = [
    [
      "partial",
      [{ ...row, category: "partially superseded" }],
      fixture.upstreamSha,
      /review required.*Inherited evidence/,
    ],
    ...[
      ["wrong target", { upstream: fixture.devSha }],
      ["wrong patch", { patch_id: "1".repeat(40) }],
      ["null patch", { patch_id: null }],
      ["wrong decision", { decision: "drop" }],
      ["missing evidence", { evidence: " " }],
    ].map(([name, override]) => [
      name,
      [
        {
          ...row,
          category: "partially superseded",
          review_receipt: {
            upstream: fixture.upstreamSha,
            patch_id: identity.patch_id,
            decision: "retain",
            evidence: "https://example.invalid/review/immutable-snapshot",
            ...override,
          },
        },
      ],
      fixture.upstreamSha,
      /review required/,
    ]),
    ["patch mismatch", [{ ...row, patch_id: "1".repeat(40) }], fixture.upstreamSha, /key mismatch/],
    [
      "subject mismatch",
      [{ ...row, subject: "changed subject" }],
      fixture.upstreamSha,
      /key mismatch/,
    ],
    ["invalid null patch", [{ ...row, patch_id: null }], fixture.upstreamSha, /key mismatch/],
    ["duplicate", [row, row], fixture.upstreamSha, /Duplicate.*identity/],
    ["stale target", [row], fixture.devSha, /target is not incorporated/],
    ["release boundary", [row], fixture.upstreamSha, /Refusing to drop release boundary/],
    [
      "invalid category",
      [{ ...row, category: "drop-anyway" }],
      fixture.upstreamSha,
      /Invalid.*row/,
    ],
    ["old schema", [row], fixture.upstreamSha, /Unsupported supersession ledger/],
  ];
  for (const [name, fork, target, expected] of cases) {
    writeFileSync(
      join(seed, "docs/upstream-rebase-inventory.json"),
      JSON.stringify({ version: name === "old schema" ? 1 : 2, refs: { target }, fork }),
    );
    writeFileSync(
      join(seed, "release-please-config.json"),
      JSON.stringify({ "last-release-sha": fixture.devSha }),
    );
    git(seed, "add", "-A");
    gitWithEnv(seed, metadata, "commit", "--allow-empty", "-m", `chore: ledger ${name}`);
    git(seed, "push", "origin", "dev");
    const clone = join(fixture.directory, name.replaceAll(" ", "-"));
    git(fixture.directory, "clone", "--branch", "dev", fixture.remote, clone);
    const head = git(clone, "rev-parse", "HEAD");
    const refs = git(clone, "ls-remote", "--refs", "origin");
    await assert.rejects(rebaseDev({ repositoryPath: clone, ...signingOptions }), expected, name);
    assert.equal(git(clone, "rev-parse", "HEAD"), head, name);
    assert.equal(existsSync(join(clone, ".git/rebase-merge")), false, name);
    assert.equal(git(clone, "ls-remote", "--refs", "origin"), refs, name);
  }
});

test("preflight aggregates independent environment failures and confines push to candidates", () => {
  const calls = [];
  const result = preflight({
    upstream: "a".repeat(40),
    dev: "b".repeat(40),
    resolutions: "c".repeat(40),
    repositoryPath: fileURLToPath(new URL("../../", import.meta.url)),
    run(file, args) {
      calls.push([file, ...args]);
      if (file === "git" && args[0] === "remote") return "https://github.com/analogsea/paseo.git\n";
      if (file === "gh" && args[0] === "api")
        return JSON.stringify(
          args[1].endsWith("upstream-sync.yml") ? { state: "active" } : { total_count: 0 },
        );
      if (file === "gh") throw new Error("auth missing");
      if (file === "zsh") throw new Error("nounset broken");
      if (file === "node") return "v1.0.0";
      if (file === "npm") return "1.0.0";
      if (file === "zstd") throw new Error("zstd missing");
      if (args[0] === "ls-remote") return `${"b".repeat(40)}\trefs/heads/upstream/main`;
      if (args[0] === "--version") return "git version 2.54.0";
      if (args[0] === "show") return "N wrong@example.invalid";
      if (args[0] === "status")
        return "?? .artifacts/diff-subscription/cold-many-file-metrics.json";
      return "a".repeat(40);
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.checks.filter((entry) => !entry.ok).length, 9);
  const push = calls.find((args) => args[1] === "push");
  assert.deepEqual(push.slice(0, 4), ["git", "push", "--dry-run", "origin"]);
  assert.match(push[4], /^HEAD:refs\/heads\/rebase-candidate\/preflight-\d+$/);
  assert.ok(calls.some((args) => args[1] === "commit-tree" && args.includes("-S")));
});

function publicationFixture() {
  const identity = {
    author: "A <a@example.invalid> 1 +0000",
    committer: "A <a@example.invalid> 1 +0000",
    encoding: [],
    message: "release\n",
  };
  const original = [{ ...identity, sha: "1".repeat(40) }];
  const clean = [
    { ...identity, sha: "2".repeat(40), tree: "same" },
    { ...identity, message: "tail\n", sha: "3".repeat(40), tree: "clean-final" },
  ];
  const published = [
    { ...clean[0], sha: "4".repeat(40) },
    { ...clean[1], sha: "5".repeat(40), tree: "published-final" },
  ];
  return {
    original,
    originalBoundary: original[0],
    clean,
    published,
    cleanConfig: JSON.stringify({ "last-release-sha": clean[0].sha }) + "\n",
    publishedConfig: JSON.stringify({ "last-release-sha": published[0].sha }) + "\n",
    finalPaths: ["release-please-config.json"],
    cleanConfigMode: "100644",
    publishedConfigMode: "100644",
  };
}

test("publication compares every intermediate tree and permits only mapped boundary bytes", () => {
  assert.equal(comparePublication(publicationFixture()).boundarySlot, 1);
  for (const mutate of [
    (f) => {
      f.published[0].tree = "wrong";
    },
    (f) => {
      f.publishedConfig = JSON.stringify({ "last-release-sha": f.published[1].sha });
    },
    (f) => {
      f.publishedConfig += "\n";
    },
    (f) => {
      f.finalPaths.push("unexpected.txt");
    },
    (f) => {
      f.published[0].message = "wrong\n";
    },
    (f) => {
      f.published[0].author += "wrong";
    },
    (f) => {
      f.clean.push({ ...f.clean[0] });
    },
  ]) {
    const fixture = publicationFixture();
    mutate(fixture);
    assert.throws(() => comparePublication(fixture));
  }
});

test("publication verifier requires immutable refs before invoking credentials", () => {
  const run = () => {
    throw new Error("must not execute");
  };
  assert.throws(
    () =>
      verifyPublication({ backup: "dev", published: "a".repeat(40), replay: "b".repeat(40), run }),
    /backup ref/,
  );
  assert.throws(
    () =>
      verifyPublication({
        backup: "refs/heads/backup/rebase-dev/1-1",
        published: "dev",
        replay: "b".repeat(40),
        run,
      }),
    /immutable/,
  );
});

test("publication compares raw message bytes and config modes", () => {
  const f = publicationFixture();
  f.clean[1].message = Buffer.from([0x80]);
  f.published[1].message = Buffer.from([0x81]);
  assert.throws(() => comparePublication(f));
  const mode = publicationFixture();
  mode.publishedConfigMode = "100755";
  assert.throws(() => comparePublication(mode), /mode differs/);
});

test("publication generated suffix permits dates alone to differ", () => {
  const f = publicationFixture();
  f.clean[1].message = f.published[1].message =
    "chore(rebase): point release-please at the rebased release\n";
  f.clean[1].author = f.clean[1].committer = "Clement Liaw <cman101202@gmail.com> 1 +0000";
  f.published[1].author = f.published[1].committer = "Clement Liaw <cman101202@gmail.com> 2 +0000";
  assert.equal(comparePublication(f).count, 2);
  f.published[1].committer = "Other <a@example.invalid> 2 +0000";
  assert.throws(() => comparePublication(f));
});

test("publication entry point verifies real pinned signatures and exact GitHub rows", () => {
  const repositoryPath = join(root, "publication-proof");
  initRepo(repositoryPath);
  const dates = {
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  mkdirSync(join(repositoryPath, ".github"));
  writeFileSync(join(repositoryPath, "shared.txt"), "upstream\n");
  commit(repositoryPath, "upstream", dates);
  const upstream = git(repositoryPath, "rev-parse", "HEAD");
  writeFileSync(
    join(repositoryPath, ".github/fork-release.json"),
    JSON.stringify({ upstreamBase: upstream }),
  );
  writeFileSync(join(repositoryPath, "shared.txt"), "release\n");
  commit(repositoryPath, "release boundary", dates);
  const original = git(repositoryPath, "rev-parse", "HEAD");
  writeFileSync(
    join(repositoryPath, "release-please-config.json"),
    JSON.stringify({ "last-release-sha": original }) + "\n",
  );
  commit(repositoryPath, "original config", dates);
  const backupSha = git(repositoryPath, "rev-parse", "HEAD");
  const tree = git(repositoryPath, "rev-parse", `${original}^{tree}`);
  const sign = (parent, commitTree, message, key) =>
    execFileSync(
      "git",
      [
        "-c",
        "gpg.format=ssh",
        "-c",
        `user.signingkey=${key}`,
        "commit-tree",
        "-S",
        "-p",
        parent,
        commitTree,
        "-m",
        message,
      ],
      { cwd: repositoryPath, encoding: "utf8", env: { ...process.env, ...dates } },
    ).trim();
  const a = sign(upstream, tree, "release boundary", wrongSigningKeyPath);
  const b = sign(upstream, tree, "release boundary", testSigningKeyPath);
  const finish = (boundary, key) => {
    git(repositoryPath, "read-tree", tree);
    // Stage a byte-exact config without changing either chain's first tree.
    writeFileSync(
      join(repositoryPath, "release-please-config.json"),
      JSON.stringify({ "last-release-sha": boundary }) + "\n",
    );
    git(repositoryPath, "add", "release-please-config.json");
    return sign(boundary, git(repositoryPath, "write-tree"), "final config", key);
  };
  const replay = finish(a, wrongSigningKeyPath);
  const published = finish(b, testSigningKeyPath);
  const backup = "refs/heads/backup/rebase-dev/123-1";
  let badApi = null;
  const run = (file, args, options) => {
    if (file === "git" && args[0] === "remote") return "https://github.com/analogsea/paseo.git\n";
    if (file === "gh") {
      const commits = [b, published].map((sha) => ({
        sha,
        commit: { verification: { verified: badApi !== "unverified" } },
      }));
      if (badApi === "wrong-sha") commits[0].sha = "f".repeat(40);
      return JSON.stringify([{ commits }]);
    }
    if (args[0] === "ls-remote") return args.includes("--tags") ? "" : `${backupSha}\t${backup}\n`;
    if (args[0] === "fetch") return "";
    return command(file, args, options);
  };
  const options = {
    backup,
    published,
    replay,
    repositoryPath,
    run,
    publicKey: testSigningPublicKey,
  };
  assert.equal(verifyPublication(options).pinnedSignatures, 2);
  let defaultSigners;
  assert.throws(
    () =>
      verifyPublication({
        ...options,
        publicKey: undefined,
        run(file, args, runOptions) {
          if (file === "git" && args.includes("verify-commit")) {
            const prefix = "gpg.ssh.allowedSignersFile=";
            const setting = args.find((arg) => arg.startsWith(prefix));
            assert.ok(setting, "Signature verification must use the pinned allowed-signers file");
            defaultSigners = readFileSync(setting.slice(prefix.length), "utf8");
          }
          return run(file, args, runOptions);
        },
      }),
    /verify-commit/,
  );
  assert.equal(defaultSigners, `* ${SIGNING_PUBLIC_KEY}\n`);
  assert.throws(
    () =>
      verifyPublication({
        ...options,
        publicKey: readFileSync(`${wrongSigningKeyPath}.pub`, "utf8").trim(),
      }),
    /verify-commit/,
  );
  badApi = "unverified";
  assert.throws(() => verifyPublication(options), /GitHub unverified/);
  badApi = "wrong-sha";
  assert.throws(() => verifyPublication(options), /GitHub SHA set/);
});

test("preflight includes ledger refusal alongside an independent environment error", async () => {
  const result = await runPreflight(
    {
      upstream: "a".repeat(40),
      dev: "b".repeat(40),
      resolutions: "c".repeat(40),
      repositoryPath: fileURLToPath(new URL("../../", import.meta.url)),
      run(file, args) {
        if (file === "git" && args[0] === "remote")
          return "https://github.com/analogsea/paseo.git\n";
        throw new Error("missing environment");
      },
    },
    async () => {
      throw new Error("Supersession ledger key mismatch");
    },
  );
  assert.equal(result.ok, false);
  assert.ok(
    result.checks.some(
      (row) => row.name === "replayPlan ledger" && /key mismatch/.test(row.detail),
    ),
  );
  assert.ok(result.checks.filter((row) => !row.ok).length > 1);
});

test("publication final config comparison preserves arbitrary blob bytes", () => {
  const f = publicationFixture();
  const config = (sha, byte) =>
    Buffer.concat([
      Buffer.from(`{"last-release-sha":"${sha}","note":"`),
      Buffer.from([byte]),
      Buffer.from('"}\n'),
    ]);
  f.cleanConfig = config(f.clean[0].sha, 0x80);
  f.publishedConfig = config(f.published[0].sha, 0x81);
  assert.throws(() => comparePublication(f), /Final config differs/);
  f.publishedConfig = config(f.published[0].sha, 0x80);
  assert.equal(comparePublication(f).count, 2);
});

test("publication treats prior generated commits as retained in the next rebase", () => {
  const f = publicationFixture();
  const oldGenerated = {
    ...f.clean[0],
    message: "chore(rebase): capture incorporated upstream\n",
    sha: "6".repeat(40),
  };
  const later = { ...f.clean[0], message: "fix: later descendant\n", sha: "7".repeat(40) };
  f.clean.splice(1, 0, oldGenerated, later);
  f.published.splice(
    1,
    0,
    { ...oldGenerated, sha: "8".repeat(40) },
    { ...later, sha: "9".repeat(40) },
  );
  const a = f.clean.at(-1),
    b = f.published.at(-1);
  a.message = b.message = "chore(rebase): point release-please at the rebased release\n";
  a.author = a.committer = "Clement Liaw <cman101202@gmail.com> 1 +0000";
  b.author = b.committer = "Clement Liaw <cman101202@gmail.com> 2 +0000";
  assert.equal(comparePublication(f).count, 4);
  f.published[1].committer += "changed";
  assert.throws(() => comparePublication(f), /Committer differs/);
});

test("origin binding accepts canonical GitHub URLs and rejects redirected or multiple pushes", () => {
  for (const url of [
    "https://github.com/analogsea/paseo.git",
    "git@github.com:analogsea/paseo.git",
    "ssh://git@github.com/analogsea/paseo",
  ]) {
    assert.doesNotThrow(() => assertGitHubOrigin({ run: () => url }));
  }
  for (const [fetchUrl, pushUrl] of [
    ["/workspace/frozen.git", "/workspace/frozen.git"],
    ["https://github.com/other/paseo.git", "https://github.com/other/paseo.git"],
    ["https://github.com/analogsea/paseo.git", "https://github.com/other/paseo.git"],
    [
      "https://github.com/analogsea/paseo.git",
      "https://github.com/analogsea/paseo.git\nhttps://github.com/other/paseo.git",
    ],
  ])
    assert.throws(() =>
      assertGitHubOrigin({ run: (_file, args) => (args.includes("--push") ? pushUrl : fetchUrl) }),
    );
});

test("wrong origin prevents remote permission and publication verification claims", async () => {
  const calls = [];
  const run = (file, args) => {
    calls.push([file, ...args]);
    if (file === "git" && args[0] === "remote") return "/workspace/frozen.git\n";
    throw new Error("independent environment failure");
  };
  let planned = false;
  const result = await runPreflight(
    {
      upstream: "a".repeat(40),
      dev: "b".repeat(40),
      resolutions: "c".repeat(40),
      repositoryPath: fileURLToPath(new URL("../../", import.meta.url)),
      run,
    },
    async () => {
      planned = true;
    },
  );
  assert.equal(result.ok, false);
  assert.equal(planned, false);
  assert.ok(
    !calls.some(
      ([file, operation]) => file === "git" && ["push", "fetch", "ls-remote"].includes(operation),
    ),
  );
  calls.length = 0;
  assert.throws(
    () =>
      verifyPublication({
        backup: "refs/heads/backup/rebase-dev/1-1",
        published: "a".repeat(40),
        replay: "b".repeat(40),
        run,
      }),
    /origin fetch URL/,
  );
  assert.ok(calls.every(([file, operation]) => file === "git" && operation === "remote"));
});

test("origin binding checks Git's effective rewrites and separate push URL", () => {
  const repositoryPath = join(root, "origin-rewrites");
  initRepo(repositoryPath);
  git(repositoryPath, "config", "url.https://github.com/.insteadOf", "rewrite:");
  git(repositoryPath, "remote", "add", "origin", "rewrite:analogsea/paseo.git");
  assert.doesNotThrow(() => assertGitHubOrigin({ repositoryPath }));
  git(repositoryPath, "config", "remote.origin.pushurl", "rewrite:other/paseo.git");
  assert.throws(() => assertGitHubOrigin({ repositoryPath }), /origin push URL/);
});

test("preflight preserves the captured tuple and rejects movement in every frozen ref", async () => {
  const expected = { upstream: "a".repeat(40), dev: "b".repeat(40), resolutions: "c".repeat(40) };
  const run = (file, args) => {
    if (file === "git" && args[0] === "remote") return "https://github.com/analogsea/paseo.git";
    throw new Error("independent environment failure");
  };
  for (const changed of [null, "dev", "upstream", "resolutions"]) {
    const actual = { ...expected, ...(changed ? { [changed]: "d".repeat(40) } : {}) };
    const result = await runPreflight(
      { ...expected, repositoryPath: fileURLToPath(new URL("../../", import.meta.url)), run },
      async () => ({ ...actual, retained: [], drops: [] }),
    );
    assert.deepEqual(result.inputs, actual);
    const gate = result.checks.find((row) => row.name === "replayPlan ledger");
    assert.equal(gate.ok, changed === null);
    if (changed) assert.match(gate.detail, new RegExp(`Captured ${changed} moved`));
  }
});

test("validation reports actual snapshot refs before checks fail and refuses missing captures", async () => {
  const repositoryPath = join(root, "captured-input-output");
  initRepo(repositoryPath);
  const expected = {};
  for (const name of ["dev", "upstream", "resolutions"]) {
    git(repositoryPath, "commit", "--allow-empty", "-m", name);
    expected[name] = git(repositoryPath, "rev-parse", "HEAD");
    git(repositoryPath, "update-ref", `refs/codex/snapshot/${name}`, expected[name]);
  }
  const events = [];
  const options = {
    repositoryPath,
    reportInputs: (inputs) => events.push(inputs),
    runChecks: async () => {
      events.push("checks");
      throw new Error("expected routine failure");
    },
  };
  await assert.rejects(validateRebase(options), /expected routine failure/);
  assert.deepEqual(events, [expected, "checks"]);
  events.length = 0;
  git(repositoryPath, "update-ref", "-d", "refs/codex/snapshot/resolutions");
  await assert.rejects(validateRebase(options));
  assert.deepEqual(events, []);
});

test("hosted routine binds a first-attempt green PR run to the clean replay tree", async () => {
  const repositoryPath = join(root, "hosted-routine");
  initRepo(repositoryPath);
  mkdirSync(join(repositoryPath, ".github/scripts"), { recursive: true });
  writeFileSync(join(repositoryPath, ".github/ci-paths.json"), "{}\n");
  // Plans every domain unless only docs changed, and scopes format to changed files.
  writeFileSync(
    join(repositoryPath, ".github/scripts/ci-routine.mjs"),
    `export const selectChecks = (files) => ({ files, code: files === null || files.some((file) => !file.startsWith("docs/")) });
export const planMatrix = () => ({ lane: ["quality", "app-1"] });
export const routineJobName = (lane) => \`routine (\${lane})\`;
export const planCommands = (selection) => [
  { name: "format", files: selection.files },
  ...(selection.code ? [{ name: "units" }] : []),
];
`,
  );
  writeFileSync(join(repositoryPath, "tracked"), "dev");
  commit(repositoryPath, "dev");
  const dev = git(repositoryPath, "rev-parse", "HEAD");
  git(repositoryPath, "checkout", "-q", "--orphan", "replay");
  writeFileSync(join(repositoryPath, "tracked"), "replay");
  commit(repositoryPath, "replay");
  const candidate = git(repositoryPath, "rev-parse", "HEAD");
  const tree = git(repositoryPath, "rev-parse", "HEAD^{tree}");
  const merge = git(repositoryPath, "commit-tree", tree, "-p", candidate, "-p", dev, "-m", "ours");
  const inputs = { dev, upstream: candidate, resolutions: candidate };
  for (const [name, sha] of Object.entries(inputs))
    git(repositoryPath, "update-ref", `refs/codex/snapshot/${name}`, sha);
  const goodRun = {
    name: "Routine CI",
    event: "pull_request",
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    head_sha: merge,
    pull_requests: [{ head: { sha: merge }, base: { sha: dev } }],
  };
  // Shaped like a real pull request run: dev-only cache refresh is skipped.
  const goodJobs = [
    { name: "plan", conclusion: "success" },
    { name: "routine (quality)", conclusion: "success" },
    { name: "routine (app-1)", conclusion: "success" },
    { name: "Refresh installed dependency cache", conclusion: "skipped" },
    { name: "Routine CI required", conclusion: "success" },
  ];
  const withConclusion = (name, conclusion) => [
    ...goodJobs.filter((job) => job.name !== name),
    { name, conclusion },
  ];
  const check = ({ workflowRun = goodRun, jobs = goodJobs, format = true, ...options } = {}) => {
    const calls = [];
    const run = (file, args, opts) => {
      calls.push([file, ...args]);
      if (file === "gh") return JSON.stringify(args[1].includes("/jobs") ? { jobs } : workflowRun);
      if (file === "mise") {
        if (!format) throw new Error("format failed");
        return "";
      }
      return command(file, args, opts);
    };
    return assertHostedRoutine({
      replayPath: repositoryPath,
      routineRun: "42",
      ...inputs,
      run,
      ...options,
    }).then((detail) => ({ detail, calls }));
  };
  const { detail, calls } = await check();
  assert.match(detail, new RegExp(`^42 at ${merge}, tree ${tree}$`));
  assert.ok(calls.some((args) => args.join(" ") === "mise run npm -- run format:check"));
  const otherTree = git(
    repositoryPath,
    "commit-tree",
    git(repositoryPath, "rev-parse", `${dev}^{tree}`),
    "-p",
    candidate,
    "-p",
    dev,
    "-m",
    "wrong tree",
  );
  const reversed = git(repositoryPath, "commit-tree", tree, "-p", dev, "-p", candidate, "-m", "x");
  for (const [delta, expected] of [
    [{ workflowRun: { ...goodRun, name: "Deep verification" } }, /not Routine CI/],
    [{ workflowRun: { ...goodRun, event: "push" } }, /candidate PR/],
    [{ workflowRun: { ...goodRun, run_attempt: 2 } }, /first attempt/],
    [{ workflowRun: { ...goodRun, conclusion: "failure" } }, /did not succeed/],
    [
      {
        workflowRun: {
          ...goodRun,
          pull_requests: [{ head: { sha: merge }, base: { sha: candidate } }],
        },
      },
      /frozen dev/,
    ],
    [
      {
        workflowRun: {
          ...goodRun,
          head_sha: otherTree,
          pull_requests: [{ head: { sha: otherTree }, base: { sha: dev } }],
        },
      },
      /tree differs/,
    ],
    [
      {
        workflowRun: {
          ...goodRun,
          head_sha: reversed,
          pull_requests: [{ head: { sha: reversed }, base: { sha: dev } }],
        },
      },
      /merge frozen dev/,
    ],
    [{ jobs: goodJobs.slice(1) }, /full lane matrix/],
    [{ jobs: goodJobs.filter((job) => job.name !== "routine (app-1)") }, /full lane matrix/],
    [
      { jobs: [...goodJobs, { name: "routine (app-2)", conclusion: "success" }] },
      /full lane matrix/,
    ],
    [{ jobs: withConclusion("routine (app-1)", "skipped") }, /full lane matrix/],
    [{ jobs: withConclusion("Refresh installed dependency cache", "failure") }, /full lane matrix/],
    [{ format: false }, /format failed/],
    [{ dev: candidate }, /Replay dev differs/],
    [{ routineRun: undefined }, /run ID/],
  ])
    await assert.rejects(check(delta), expected);
  // A docs-only delta drops the units step from the pull_request plan.
  mkdirSync(join(repositoryPath, "docs"));
  git(repositoryPath, "checkout", "-q", dev);
  writeFileSync(join(repositoryPath, "docs/only.md"), "docs");
  commit(repositoryPath, "docs dev");
  const docsDev = git(repositoryPath, "rev-parse", "HEAD");
  git(repositoryPath, "checkout", "-q", "replay");
  git(repositoryPath, "reset", "-q", "--hard", candidate);
  const docsTree = git(repositoryPath, "rev-parse", `${docsDev}^{tree}`);
  git(repositoryPath, "read-tree", "--reset", "-u", docsTree);
  commit(repositoryPath, "replay docs");
  const docsCandidate = git(repositoryPath, "rev-parse", "HEAD");
  const docsMerge = git(
    repositoryPath,
    "commit-tree",
    docsTree,
    "-p",
    docsCandidate,
    "-p",
    docsDev,
    "-m",
    "ours",
  );
  git(repositoryPath, "update-ref", "refs/codex/snapshot/dev", docsDev);
  const docsRun = {
    ...goodRun,
    head_sha: docsMerge,
    pull_requests: [{ head: { sha: docsMerge }, base: { sha: docsDev } }],
  };
  await assert.rejects(check({ workflowRun: docsRun, dev: docsDev }), /beyond the format step/);
  writeFileSync(join(repositoryPath, "untracked"), "leftover");
  await assert.rejects(check({ workflowRun: docsRun, dev: docsDev }), /dirty/);
});
