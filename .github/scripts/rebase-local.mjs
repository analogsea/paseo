import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, mkdtempSync, rmdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export function inventory(routine, deep, files, filters) {
  const steps = [];
  for (const [gate, paths] of [
    ["pull_request", files],
    ["rebase", null],
  ]) {
    const selection = routine.selectChecks(paths, filters);
    for (const lane of routine.planMatrix(selection).lane) {
      const commands = routine.planLane(selection, lane);
      assert.ok(commands.length, lane);
      const previous = steps.filter((step) => step.lane === lane);
      const argv = ({ command, args }) => [command, ...args];
      if (JSON.stringify(previous.map(argv)) === JSON.stringify(commands.map(argv))) {
        for (const step of previous) step.gates.push(gate);
      } else {
        for (const { command, args } of commands)
          steps.push({ lane, gates: [gate], command, args });
      }
    }
  }
  for (const lane of ["browser", "integration", "electron"]) {
    for (const [command, args] of deep.deepCommands(lane)) {
      const hosted =
        command === "sudo" && args[0] === "apt-get"
          ? "Ubuntu system provisioning on Deep " + lane
          : undefined;
      steps.push({ lane: "deep-" + lane, gates: ["deep"], command, args, hosted });
    }
  }
  return steps;
}

// Only copy installed, untracked outputs from the untouched installation.
// Each lane gets independent files, including its workspace symlinks.
export function withLane(source, head, action) {
  const git = (...args) =>
    execFileSync("git", args, { cwd: source, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const files = git("ls-files", "--others", "--directory", "-z").split("\0").filter(Boolean);
  const parent = mkdtempSync(join(dirname(source), ".rebase-lane-"));
  const cwd = join(parent, "checkout");
  git("worktree", "add", "--detach", cwd, head);
  try {
    if (files.length)
      execFileSync("cp", ["--archive", "--reflink=auto", "--parents", "--", ...files, cwd], {
        cwd: source,
      });
    const result = action(cwd);
    assert.equal(git("-C", cwd, "rev-parse", "HEAD").trim(), head);
    assert.equal(git("-C", cwd, "diff", "--name-only", "HEAD"), "", "Lane modified tracked inputs");
    return result;
  } finally {
    git("worktree", "remove", "--force", cwd);
    rmdirSync(parent);
  }
}

export async function check(base, head, tree) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  for (const sha of [base, head, tree]) assert.match(sha, /^[a-f0-9]{40}$/);
  function verify() {
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("rev-parse", "HEAD^{tree}"), tree);
    assert.equal(git("merge-base", base, head), base, "Bind frozen dev before planning");
    assert.equal(git("status", "--porcelain"), "", "Dirty candidate");
  }
  verify();
  assert.equal(
    git("ls-files", "--others", "--directory"),
    "",
    "Use a fresh worktree without ignored outputs",
  );
  const json = (file) => JSON.parse(readFileSync(file, "utf8"));
  assert.equal(
    process.version,
    "v" + readFileSync(".github/workflows/ci.yml", "utf8").match(/node-version: ["']?([0-9.]+)/)[1],
  );
  assert.equal(
    "npm@" + execFileSync("npm", ["--version"], { encoding: "utf8" }).trim(),
    json("package.json").packageManager,
  );
  const load = (name) => import(pathToFileURL(resolve(".github/scripts/" + name + ".mjs")));
  const routine = await load("ci-routine");
  const deep = await load("ci-deep");
  deep.validateDeepSource(head);
  const deepWorkflow = readFileSync(".github/workflows/ci-deep.yml", "utf8");
  assert.match(deepWorkflow, /lane: \[browser, integration, electron\]/, "Reconcile Deep lanes");
  const steps = inventory(routine, deep, routine.changedFiles(base), json(".github/ci-paths.json"));
  const { ownedProcesses, verifyDeepCleanup } = await load("deep-cleanup");
  const report = (details) => console.log(JSON.stringify({ base, head, tree, ...details }));
  report({ steps, hosted: ["Deep elevated process scan", "Release fresh signed Mac launch"] });
  assert.equal(process.platform, "linux");
  for (const tool of ["zstd", "strace", "xdotool", "xvfb-run"]) {
    assert.equal(spawnSync("which", [tool]).status, 0, "Missing local CI prerequisite: " + tool);
  }
  let restricted = false;
  try {
    ownedProcesses(randomUUID());
  } catch (error) {
    if (!error.message.startsWith("Elevated scan is GitHub-hosted only")) throw error;
    restricted = true;
  }
  const env = {
    ...process.env,
    CI: "true",
    LEFTHOOK: "0",
    MISE_TASK_RUN_AUTO_INSTALL: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
  };
  const run = ({ command, args, lane }, index, cwd = process.cwd()) => {
    const owner = randomUUID();
    if (
      restricted &&
      lane === "quality" &&
      args[0] === "--test" &&
      args.includes("scripts/ci-deep.test.mjs")
    ) {
      const probe = "cleanup detects a marked child and clears after its owned fixture exits";
      assert.ok(readFileSync("scripts/ci-deep.test.mjs", "utf8").includes(JSON.stringify(probe)));
      args = [args[0], "--test-skip-pattern=^" + probe + "$", ...args.slice(1)];
      report({
        index,
        omitted: probe,
        dependency: "restricted /proc requires elevated scan",
        gate: "hosted Routine quality",
        args,
      });
    }
    const result = spawnSync(command, args, {
      cwd,
      env: { ...env, CI_DEEP_OWNER: owner },
      stdio: "inherit",
      timeout: 1200000,
    });
    if (lane?.startsWith("deep-")) {
      try {
        verifyDeepCleanup(owner);
      } catch (error) {
        if (!error.message.startsWith("Elevated scan is GitHub-hosted only")) throw error;
        report({ index, omitted: "Privileged process scan on hosted Deep " + lane });
      }
    }
    const ok = !result.error && result.status === 0;
    report({
      index,
      lane,
      ok,
      status: result.status,
      error: result.error?.message,
      signal: result.signal,
    });
    return ok;
  };
  assert.ok(run({ command: "npm", args: ["ci", "--prefer-offline"] }, "dependencies"));
  assert.ok(
    run(
      {
        command: "npm",
        args: [
          "exec",
          "--workspace=@getpaseo/app",
          "--",
          "playwright",
          "install",
          "--only-shell",
          "chromium",
        ],
      },
      "chromium",
    ),
  );
  verify();
  let passed = true;
  const groups = Map.groupBy(steps.entries(), ([, step]) =>
    JSON.stringify([step.lane, step.gates]),
  );
  for (const entries of groups.values()) {
    withLane(process.cwd(), head, (cwd) => {
      for (const [index, step] of entries) {
        if (step.hosted) {
          report({ index, omitted: step.hosted });
          continue;
        }
        const args = step.args.map((arg) =>
          arg.replace(
            "PASEO_DESKTOP_LIFECYCLE_ARTIFACT_DIR=" + process.cwd() + "/",
            "PASEO_DESKTOP_LIFECYCLE_ARTIFACT_DIR=" + cwd + "/",
          ),
        );
        if (!run({ ...step, args }, index, cwd)) passed = false;
      }
    });
  }
  verify();
  report({ passed });
  assert.ok(passed, "Portable CI failed");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await check(...process.argv.slice(2));
