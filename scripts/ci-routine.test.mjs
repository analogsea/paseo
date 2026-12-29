import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  globSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import test from "node:test";
import { load } from "js-yaml";
import {
  changedFiles,
  coreTests,
  executeCommands,
  helperTests,
  missingRoutineTools,
  packageTests,
  planCommands,
  planLane,
  planMatrix,
  laneGroups,
  lanes,
  root,
  selectChecks,
  serverE2eFiles,
  vitestHelpers,
} from "../.github/scripts/ci-routine.mjs";

const filters = JSON.parse(readFileSync(join(root, ".github/ci-paths.json"), "utf8"));
const workflow = load(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"));

test("local routine preflight reports all missing tools for quality only", () => {
  const selection = selectChecks(null, filters);
  const quality = planLane(selection, "quality");
  const actionlint = quality.find((step) => step.name === "workflow expressions").args[1];
  for (const [hasLinter, hasZstd] of [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ]) {
    const run = (command, args) => {
      if (command === "mise") {
        assert.deepEqual(args, ["which", "--tool", actionlint, "actionlint"]);
        return hasLinter ? { status: 0, stdout: "/pinned/actionlint\n" } : { status: 1 };
      }
      if (command === "/pinned/actionlint") return { status: 0 };
      assert.equal(command, "zstd");
      return { status: hasZstd ? 0 : null };
    };
    const missing = missingRoutineTools(quality, run);
    assert.equal(
      missing.some((tool) => tool.includes(`mise install ${actionlint}`)),
      !hasLinter,
    );
    assert.equal(
      missing.some((tool) => tool.includes("install zstd")),
      !hasZstd,
    );
    assert.equal(missing.length, Number(!hasLinter) + Number(!hasZstd));
  }
  assert.deepEqual(
    missingRoutineTools(planLane(selection, "server-1"), () =>
      assert.fail("unexpected tool probe"),
    ),
    [],
  );
});

test("routing includes dependent contracts and fails toward full checks for unknown/config paths", () => {
  const all = selectChecks(null, filters).domains;
  for (const file of [
    "mise.toml",
    ".mise/tasks/ci/routine",
    ".github/scripts/new.mjs",
    "new-config.toml",
    "packages/relay/src/index.ts",
  ]) {
    assert.deepEqual(selectChecks([file], filters).domains, all, file);
  }
  assert.deepEqual(selectChecks(["packages/client/src/a.ts"], filters).domains, [
    "sdk",
    "server",
    "cli",
    "app",
    "desktop",
  ]);
  assert.deepEqual(selectChecks(["packages/server/src/a.ts"], filters).domains, [
    "server",
    "cli",
    "desktop",
  ]);
  assert.deepEqual(selectChecks(["packages/cli/src/a.ts"], filters).domains, ["cli", "desktop"]);
  assert.deepEqual(selectChecks(["packages/app/src/a.tsx"], filters).domains, ["app", "desktop"]);
  assert.deepEqual(selectChecks(["packages/app/src/desktop/a.ts"], filters).domains, [
    "app",
    "desktop",
  ]);
  assert.deepEqual(
    selectChecks(["packages/react-native-enriched-markdown/android/View.kt"], filters).domains,
    ["app", "desktop"],
  );
  assert.equal(selectChecks(["docs/guide.md"], filters).code, false);
  assert.equal(selectChecks(["public-docs/plugins/guide.md"], filters).code, true);
  assert.equal(selectChecks(["scripts/prompt.md"], filters).code, true);
  assert.equal(selectChecks([], filters).code, false);
  assert.throws(() => selectChecks(["../outside"], filters));
  // Actual YAML brace/glob patterns must match; the browser extglob excludes desktop.
  assert.ok(
    filters.browser.some((glob) =>
      matchesGlob("packages/server/src/server/plugins/runtime.ts", glob),
    ),
  );
  assert.ok(filters.browser.some((glob) => matchesGlob("packages/app/src/chat/a.ts", glob)));
  assert.ok(!filters.browser.some((glob) => matchesGlob("packages/app/src/desktop/a.ts", glob)));
});

test("Git routing includes both rename sides and deleted paths without API truncation", () => {
  const fixture = mkdtempSync(join(tmpdir(), "paseo-ci-diff-"));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: fixture,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "CI fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "CI fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();
  try {
    git("init", "-q");
    mkdirSync(join(fixture, "docs"));
    writeFileSync(join(fixture, "old.ts"), "old");
    writeFileSync(join(fixture, "deleted.ts"), "deleted");
    git("add", ".");
    git("commit", "-qm", "test: base");
    const base = git("rev-parse", "HEAD");
    git("mv", "old.ts", "docs/renamed.md");
    git("rm", "-q", "deleted.ts");
    writeFileSync(join(fixture, "docs/space name.md"), "new");
    git("add", ".");
    git("commit", "-qm", "test: changes");
    assert.deepEqual(changedFiles(base, fixture).sort(), [
      "deleted.ts",
      "docs/renamed.md",
      "docs/space name.md",
      "old.ts",
    ]);
    assert.throws(() => changedFiles("not-a-sha", fixture));
    assert.throws(() => changedFiles("f".repeat(40), fixture));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("every server e2e file runs in routine CI or is excluded with a reason", () => {
  const server = join(root, "packages/server");
  const excluded = JSON.parse(readFileSync(join(root, ".github/e2e-excluded.json"), "utf8"));
  const planned = serverE2eFiles();
  const all = globSync("src/**/*.e2e.test.ts", { cwd: server })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.includes(".real.e2e.") && !file.includes(".local.e2e."));
  assert.deepEqual([...planned, ...Object.keys(excluded)].sort(), all.sort());
  for (const [file, reason] of Object.entries(excluded)) assert.ok(reason, file);
});

test("routine builds once, keeps cheap units and narrowly filters paid integration", () => {
  const commands = planCommands(selectChecks(null, filters));
  assert.equal(commands.filter((step) => step.args.includes("build:server")).length, 1);
  const app = commands.find((step) => step.name === "app units");
  assert.ok(app.args.includes("unit"));
  // Four workers starved the app's live-test hooks; the other units keep four.
  assert.ok(app.args.includes("--maxWorkers=3"));
  assert.ok(commands.find((step) => step.name === "server units").args.includes("--maxWorkers=4"));
  const cli = commands.find((step) => step.name === "cli units");
  assert.ok(cli.args.includes("**/*.e2e.test.ts"));
  const desktop = commands.find((step) => step.name === "desktop units");
  assert.ok(desktop.args.includes("scripts/after-pack.test.mjs"));
  assert.ok(desktop.args.includes("e2e/**"));
  assert.ok(desktop.args.includes("vitest"));
  assert.ok(
    commands
      .find((step) => step.name === "workflow and helper contracts")
      .args.includes("packages/desktop/scripts/after-pack.test.mjs"),
  );
  assert.ok(
    !commands.some(
      (step) => step.args.includes("test:local") || step.args.includes("test:browser"),
    ),
  );
  const integration = commands.find((step) => step.name === "server e2e");
  const pattern = new RegExp(integration.args.at(-1));
  assert.ok(
    integration.args.includes("src/server/push/lifecycle.e2e.test.ts"),
    "The hosted integration lane must run the notification lifecycle journey",
  );
  assert.ok(
    integration.args.includes("src/server/session.create-agent-worktree-autoarchive.e2e.test.ts"),
    "The hosted integration lane must include the worktree autoarchive e2e suite",
  );
  assert.ok(integration.args.includes("--fileParallelism"));
  assert.ok(integration.args.includes("--maxWorkers=3"));
  assert.equal(
    commands.some((step) => step.name === "worktree autoarchive"),
    false,
  );
  assert.equal(
    pattern.test(
      "actual daemon RPCs keep question and attention episodes independent across two clients",
    ),
    true,
  );
  assert.equal(
    pattern.test(
      "create_agent_request creates a worktree and auto-archives both after the first turn and removes unpublished work",
    ),
    true,
  );
  assert.equal(
    pattern.test("Antigravity creates an agent and answers a prompt with real agy"),
    false,
  );
  assert.equal(pattern.test("daemon E2E listProviderModels lists Antigravity models"), true);
  assert.equal(
    commands.some((step) => step.name === "versioned OpenCode runtime"),
    false,
  );
  const docs = planCommands(selectChecks(["docs/agent-testing.md"], filters));
  assert.deepEqual(
    docs.map((step) => step.name),
    ["format", "workflow expressions", "workflow and helper contracts"],
  );
  assert.ok(
    !docs
      .find((step) => step.name === "workflow and helper contracts")
      .args.includes(helperTests[0]),
  );
  assert.ok(
    commands
      .find((step) => step.name === "workflow and helper contracts")
      .args.includes(helperTests[0]),
  );
  // Scoped PRs skip slow rebase-dev and nix-update contract suites; full and matching PRs run them.
  const docsContracts = docs.find((step) => step.name === "workflow and helper contracts").args;
  assert.ok(!docsContracts.includes(".github/scripts/rebase-dev.test.mjs"));
  const appContracts = planCommands(selectChecks(["packages/app/src/a.tsx"], filters)).find(
    (step) => step.name === "workflow and helper contracts",
  ).args;
  assert.ok(!appContracts.includes(".github/scripts/rebase-dev.test.mjs"));
  assert.ok(!appContracts.includes("scripts/paseo-nix-update.test.mjs"));
  const fullContracts = commands.find((step) => step.name === "workflow and helper contracts").args;
  assert.ok(fullContracts.includes(".github/scripts/rebase-dev.test.mjs"));
  assert.ok(fullContracts.includes("scripts/paseo-nix-update.test.mjs"));
  const rebaseContracts = planCommands(
    selectChecks([".github/scripts/rebase-dev.mjs"], filters),
  ).find((step) => step.name === "workflow and helper contracts").args;
  assert.ok(rebaseContracts.includes(".github/scripts/rebase-dev.test.mjs"));
  const nixContracts = planCommands(selectChecks(["nix/desktop-package.nix"], filters)).find(
    (step) => step.name === "workflow and helper contracts",
  ).args;
  assert.ok(nixContracts.includes("scripts/paseo-nix-update.test.mjs"));
});

test("routine formatting accepts a change containing only an ignored generated file", () => {
  const selection = selectChecks(["packages/website/src/routeTree.gen.ts"], filters);
  const format = planCommands(selection).find((step) => step.name === "format");
  assert.ok(format);
  execFileSync(format.command, format.args, { cwd: root });
});

test("new Node test files require an explicit routine or package classification", () => {
  const actual = readdirSync(join(root, "scripts"), { recursive: true })
    .filter((name) => name.endsWith(".test.mjs") && !name.includes("node_modules"))
    .map((name) => `scripts/${name}`)
    .sort();
  const classified = [...coreTests, ...helperTests, ...vitestHelpers, ...packageTests]
    .filter((name) => name.startsWith("scripts/"))
    .sort();
  assert.deepEqual(classified, actual);
  assert.equal(new Set(classified).size, classified.length);
  for (const name of [...coreTests, ...helperTests]) {
    assert.match(readFileSync(join(root, name), "utf8"), /from "node:test"/);
  }
  for (const name of vitestHelpers) {
    assert.match(readFileSync(join(root, name), "utf8"), /from "vitest"/);
  }
  const commands = planCommands(selectChecks(null, filters));
  const node = commands.find((step) => step.name === "workflow and helper contracts");
  const vitest = commands.find((step) => step.name === "Vitest helper contracts");
  for (const name of vitestHelpers) {
    assert.ok(!node.args.includes(name));
    assert.ok(vitest.args.includes(name));
  }
});

test("parallel lanes partition every selected check behind one declared prerequisite", () => {
  for (const files of [
    null,
    [],
    ["docs/guide.md"],
    ["packages/app/src/a.ts"],
    ["packages/server/src/a.ts"],
    ["packages/client/src/a.ts"],
  ]) {
    const selection = selectChecks(files, filters);
    const complete = planCommands(selection);
    const matrix = planMatrix(selection);
    assert.equal(new Set(matrix.lane).size, matrix.lane.length);
    assert.ok(matrix.lane.includes("quality"));
    for (const step of complete) assert.ok(Object.hasOwn(laneGroups, step.lane), step.name);
    const seen = [];
    for (const lane of lanes) {
      const group = lane.replace(/-\d+$/, "");
      const { shards, prerequisite } = laneGroups[group];
      const commands = planLane(selection, lane);
      assert.equal(matrix.lane.includes(lane), commands.length > 0);
      if (!commands.length) continue;
      const checks = prerequisite ? commands.slice(1) : commands;
      if (prerequisite) assert.deepEqual(commands[0], { ...prerequisite, lane: group });
      for (const step of checks) {
        const planned = complete.find((item) => item.name === step.name);
        assert.equal(step.lane, group);
        assert.deepEqual(
          step,
          shards
            ? { ...planned, args: [...planned.args, `--shard=${lane.at(-1)}/${shards}`] }
            : planned,
        );
        if (!shards || lane.endsWith("-1")) seen.push(step.name);
      }
    }
    assert.deepEqual(seen.sort(), complete.map((step) => step.name).sort());
  }
  // 4837e25c6: Electron must be fetched in the lane that runs the desktop units, before them.
  const workspacesCli = planLane(selectChecks(null, filters), "workspaces-cli").map(
    (step) => step.name,
  );
  const electron = workspacesCli.indexOf("desktop Electron binary");
  assert.ok(electron >= 0 && electron < workspacesCli.indexOf("desktop units"));
  assert.throws(() => planLane(selectChecks(null, filters), "unknown"));
});

test("matrix planning works in a checkout without installed dependencies", () => {
  const fixture = mkdtempSync(join(tmpdir(), "paseo-ci-plan-"));
  try {
    mkdirSync(join(fixture, ".github/scripts"), { recursive: true });
    for (const file of [
      ".github/scripts/ci-routine.mjs",
      ".github/ci-paths.json",
      ".github/e2e-excluded.json",
      ".github/actionlint-version.txt",
    ]) {
      writeFileSync(join(fixture, file), readFileSync(join(root, file)));
    }
    const result = spawnSync(process.execPath, [".github/scripts/ci-routine.mjs", "--matrix"], {
      cwd: fixture,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { lane: lanes });
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("hosted planner propagates failure before emitting a matrix", () => {
  const fixture = mkdtempSync(join(tmpdir(), "paseo-ci-output-"));
  const output = join(fixture, "output");
  writeFileSync(output, "");
  try {
    const script = workflow.jobs.plan.steps.find((step) => step.id === "plan").run;
    const result = spawnSync("bash", ["-e", "-c", `node() { return 7; }\n${script}`], {
      env: { ...process.env, EVENT_NAME: "push", GITHUB_OUTPUT: output },
    });
    assert.equal(result.status, 7);
    assert.equal(readFileSync(output, "utf8"), "");
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("latency reporting is advisory while routine success remains required", () => {
  const steps = workflow.jobs.required.steps;
  assert.equal(
    steps.find((step) => step.name === "Report complete routine latency")["continue-on-error"],
    true,
  );
  assert.equal(
    steps.find((step) => step.name === "Require complete routine success")["continue-on-error"] ??
      false,
    false,
  );
});

test("latency reporting detects overruns and missing API evidence for the current attempt", () => {
  const fixture = mkdtempSync(join(tmpdir(), "paseo-ci-latency-"));
  try {
    const script = workflow.jobs.required.steps.find(
      (step) => step.name === "Report complete routine latency",
    ).run;
    assert.match(script, /attempts\/\$GITHUB_RUN_ATTEMPT\/jobs/);
    assert.match(script, /--paginate/);
    assert.match(script, /timeout 20s/);
    assert.match(script, /select\(\.name == "plan"\)/);
    const valid = "2026-10-10T22:48:04Z";
    for (const [elapsed, apiStatus, stamp, pass] of [
      [299, 0, valid, true],
      [300, 0, valid, false],
      [-1, 0, valid, false],
      [1, 7, valid, false],
      [1, 0, "null", false],
      [1, 0, "", false],
      [1, 0, "invalid-date", false],
      [1, 0, "2026-99-10T22:48:04Z", false],
      [1, 0, `${valid}\n${valid}`, false],
    ]) {
      const mock = `timeout() { test "$API_STATUS" = 0 || return "$API_STATUS"; printf '%s' "$STAMP"; }\ndate() { if [[ "$*" == *'-d'* ]]; then test "$STAMP" != 2026-99-10T22:48:04Z || return 1; echo 1000; else echo "$NOW"; fi; }\n`;
      const result = spawnSync("bash", ["-e", "-c", mock + script], {
        env: {
          ...process.env,
          API_STATUS: String(apiStatus),
          STAMP: stamp,
          NOW: String(1000 + elapsed),
          GITHUB_REPOSITORY: "iExalt/paseo",
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_STEP_SUMMARY: join(fixture, "summary"),
        },
      });
      assert.equal(result.status === 0, pass, `${elapsed}/${apiStatus}/${stamp}`);
      if (apiStatus === 0 && stamp === valid) {
        const message = `Routine critical path: ${elapsed}s (budget <300s; initial queue excluded, job scheduling included).`;
        assert.ok(result.stdout.toString().includes(message));
        assert.ok(readFileSync(join(fixture, "summary"), "utf8").includes(message));
      }
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("execution propagates a failing check and never reaches later commands", () => {
  const commands = [
    { name: "first", command: "test", args: [] },
    { name: "later", command: "test", args: [] },
  ];
  let calls = 0;
  assert.equal(
    executeCommands(
      commands,
      () => {
        calls++;
        return { status: 7 };
      },
      () => {},
    ),
    7,
  );
  assert.equal(calls, 1);
  assert.equal(
    executeCommands(
      commands,
      () => ({ status: null, error: new Error("spawn") }),
      () => {},
    ),
    1,
  );
  assert.equal(
    executeCommands(
      commands,
      () => ({ status: 0 }),
      () => {},
    ),
    0,
  );
});

test("real mise file task resolves the repository from a package and forwards arguments", () => {
  const result = spawnSync("mise", ["run", "--skip-tools", "ci:routine", "--plan"], {
    cwd: join(root, "packages/app"),
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, MISE_TASK_RUN_AUTO_INSTALL: "false" },
  });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.selection.code, true);
  assert.ok(plan.commands.some((step) => step.args.includes("build:server")));
  const invalid = spawnSync("mise", ["run", "--skip-tools", "ci:routine", "--unexpected"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, MISE_TASK_RUN_AUTO_INSTALL: "false" },
  });
  assert.notEqual(invalid.status, 0);
});

test("workflow aggregate rejects every incomplete result without ineffective cache transfers", () => {
  assert.deepEqual(workflow.on.push.branches, ["dev"]);
  assert.ok(Object.hasOwn(workflow.on, "pull_request"));
  assert.equal(workflow.jobs.required.if, "always()");
  assert.deepEqual(workflow.jobs.required.needs, ["plan", "routine"]);
  assert.equal(
    workflow.jobs.plan.steps[0].with["fetch-depth"],
    "${{ github.event_name != 'pull_request' && 1 || 0 }}",
  );
  const gate = workflow.jobs.required.steps[0].run;
  const results = ["success", "failure", "cancelled", "skipped", ""];
  for (const plan of results)
    for (const result of results) {
      const status = spawnSync("bash", ["-c", gate], {
        env: { ...process.env, RESULT: result, PLAN_RESULT: plan },
      }).status;
      assert.equal(status === 0, plan === "success" && result === "success");
    }
  assert.equal(workflow.jobs.routine.strategy["fail-fast"], false);
  assert.equal(workflow.jobs.routine.strategy["max-parallel"], lanes.length);
  assert.ok(!workflow.jobs.plan.steps.some((step) => step.run?.includes("npm ci")));
  const steps = workflow.jobs.routine.steps;
  // Routine lanes only restore installed dependencies; dev pushes alone write them.
  const caches = steps.filter((step) => step.uses?.startsWith("actions/cache"));
  assert.deepEqual(
    caches.map((step) => [step.uses.split("@")[0], step.with.key]),
    [["actions/cache/restore", "${{ steps.modules.outputs.key }}"]],
  );
  const refresh = workflow.jobs["install-cache"];
  assert.match(refresh.if, /github.event_name == 'push' && github.ref == 'refs\/heads\/dev'/);
  assert.equal(refresh.permissions.actions, "write");
  for (const job of Object.keys(workflow.jobs).filter((name) => name !== "install-cache"))
    assert.notEqual(workflow.jobs[job].permissions?.actions, "write");
  const keyStep = (job) => job.steps.find((step) => step.id === "modules").run;
  assert.equal(keyStep(refresh), keyStep(workflow.jobs.routine));
  // Release PRs only bump workspace versions; they must reuse dev's tree.
  // A standalone assignment fails the step under bash -e; `echo "key=$(…)"` would not.
  assert.match(keyStep(refresh), /^\s*key="\$\(.*dependency-fingerprint\.mjs routine-key\)"$/m);
  // The cached tree must be the one a lane's own install would produce.
  const install = (job) =>
    job.steps.find((step) => step.name?.startsWith("Install locked dependencies"));
  assert.equal(install(refresh).run, "npm ci --prefer-offline");
  assert.match(install(workflow.jobs.routine).run, /^time npm ci --prefer-offline$/);
  for (const step of refresh.steps.filter((item) =>
    /cache\/save|superseded/.test(item.uses ?? item.name),
  ))
    assert.match(step.if, /steps\.head\.outputs\.current == 'true'/);
  const setup = steps.find((step) => step.name === "Configure pinned npm installation");
  assert.match(setup.run, /npm_config_cache=\$RUNNER_TEMP\/npm-cache/);
  assert.match(setup.run, /v26\.13\.1/);
  assert.match(setup.run, /packageManager/);
  assert.ok(!steps.some((step) => step.uses?.includes("upload-artifact")));
  const tools = steps.find((step) => step.uses === "./.github/actions/setup-ci-tools");
  assert.equal(tools.with.actionlint, "true");
  const action = load(
    readFileSync(new URL("../.github/actions/setup-ci-tools/action.yml", import.meta.url), "utf8"),
  );
  const node = action.runs.steps.find((step) => step.uses?.startsWith("actions/setup-node@"));
  assert.equal(node.with["node-version"], "26.13.1");
  assert.equal(node.with["package-manager-cache"], false);
  const mise = action.runs.steps.find((step) => step.uses?.startsWith("jdx/mise-action@"));
  assert.equal(mise.with.install, false);
  assert.equal(mise.with.cache, false);
  const activate = action.runs.steps.find((step) => step.name === "Activate exact mise runtime");
  assert.match(activate.run, /mise link node@26\.13\.1/);
  assert.match(activate.run, /readlink -f/);
  assert.match(activate.run, /11\.20\.0/);
  assert.ok(action.runs.steps.some((step) => step.uses === "./.github/actions/setup-build-npm"));
});

test("local rebase inventory retains both Routine plans and every Deep command", async () => {
  const { inventory } = await import("../.github/scripts/rebase-local.mjs");
  const routine = await import("../.github/scripts/ci-routine.mjs");
  const deep = await import("../.github/scripts/ci-deep.mjs");
  const files = ["packages/server/package.json"];
  const steps = inventory(routine, deep, files, filters);
  for (const [gate, paths] of [
    ["pull_request", files],
    ["rebase", null],
  ]) {
    const selection = selectChecks(paths, filters);
    for (const lane of lanes) {
      const actual = steps.filter((s) => s.lane === lane && s.gates.includes(gate));
      const pairs = ({ command, args }) => [command, args];
      assert.deepEqual(actual.map(pairs), planLane(selection, lane).map(pairs));
      assert.ok(actual.every((s) => !s.hosted));
    }
  }
  for (const lane of ["integration", "browser", "electron"]) {
    const actual = steps.filter((s) => s.lane === "deep-" + lane);
    assert.deepEqual(
      actual.map((s) => [s.command, s.args]),
      deep.deepCommands(lane),
    );
    assert.ok(actual.every((s) => Boolean(s.hosted) === (s.command === "sudo")));
  }
});

test("local lanes see the installation but never a previous lane's generated outputs", async () => {
  const { withLane } = await import("../.github/scripts/rebase-local.mjs");
  const source = mkdtempSync(join(tmpdir(), "lane-test-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: source, encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(source, ".gitignore"), "node_modules/\ndist/\n");
    git("add", ".gitignore");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--no-gpg-sign",
      "-qm",
      "fixture",
    );
    const head = git("rev-parse", "HEAD").trim();
    mkdirSync(join(source, "node_modules"));
    writeFileSync(join(source, "node_modules", "installed"), "clean");
    withLane(source, head, (cwd) => {
      mkdirSync(join(cwd, "dist"));
      writeFileSync(join(cwd, "dist", "marker"), "old");
      writeFileSync(join(cwd, "node_modules", "installed"), "dirty");
    });
    withLane(source, head, (cwd) => {
      assert.equal(readFileSync(join(cwd, "node_modules", "installed"), "utf8"), "clean");
      assert.ok(!readdirSync(cwd).includes("dist"));
    });
  } finally {
    rmSync(source, { force: true, recursive: true });
  }
});
