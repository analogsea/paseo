import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chmod, lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { removeOwnedTree } from "../packages/desktop/e2e/remove-owned-tree.mjs";
import { load } from "js-yaml";
import {
  deepCacheKeys,
  deepCommands,
  ensurePlaywrightChromium,
  parsePlaywrightInstallLocations,
  runDeep,
  validateDeepSource,
} from "../.github/scripts/ci-deep.mjs";
import {
  elevatedOwnedProcesses,
  ownedProcesses,
  verifyDeepCleanup,
} from "../.github/scripts/deep-cleanup.mjs";

test("owned temp cleanup removes read-only directories without following external symlinks", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "paseo-cleanup-"));
  const owned = join(fixture, "owned");
  const external = join(fixture, "external");
  try {
    await mkdir(join(owned, "readonly"), { recursive: true });
    await mkdir(external);
    await writeFile(join(external, "keep"), "unchanged");
    await writeFile(join(owned, "readonly", "remove"), "temporary");
    await symlink(external, join(owned, "external"), "dir");
    await chmod(external, 0o500);
    await chmod(join(owned, "readonly"), 0o500);
    await chmod(owned, 0o500);
    await removeOwnedTree(owned);
    await assert.rejects(lstat(owned), { code: "ENOENT" });
    assert.equal((await lstat(external)).mode & 0o777, 0o500);
    assert.equal(await readFile(join(external, "keep"), "utf8"), "unchanged");
  } finally {
    await removeOwnedTree(fixture);
  }
});

test("elevated cleanup is hosted-only, PID-only and fails closed", () => {
  const owner = randomUUID();
  const env = { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" };
  const run = (command, args, options) => {
    assert.equal(command, "sudo");
    assert.ok(args.includes(process.execPath));
    assert.deepEqual(args.slice(-3), ["--scan", "1001", owner]);
    assert.equal(options.timeout, 5_000);
    assert.equal(options.maxBuffer, 16 * 1024);
    return "[123]";
  };
  assert.deepEqual(elevatedOwnedProcesses(owner, { env, uid: 1001, run }), [123]);
  for (const invalid of [
    {},
    { GITHUB_ACTIONS: "true" },
    { ...env, RUNNER_ENVIRONMENT: "self-hosted" },
  ]) {
    assert.throws(
      () => elevatedOwnedProcesses(owner, { env: invalid, uid: 1001, run }),
      /GitHub-hosted only/,
    );
  }
  assert.throws(() => elevatedOwnedProcesses(owner, { env, uid: -1, run }), /Invalid original UID/);
  assert.throws(() => elevatedOwnedProcesses("-".repeat(36), { env, uid: 1001, run }));
  for (const output of ["not json", "{}", "[0]", "[1,1]", '["123"]']) {
    assert.throws(() => elevatedOwnedProcesses(owner, { env, uid: 1001, run: () => output }));
  }
  assert.throws(
    () =>
      elevatedOwnedProcesses(owner, {
        env,
        uid: 1001,
        run: () => {
          throw new Error("sudo denied");
        },
      }),
    /sudo denied/,
  );
});

test(
  "cleanup detects a marked child and clears after its owned fixture exits",
  { skip: process.platform !== "linux" },
  async () => {
    const owner = randomUUID();
    const child = spawn("sleep", ["30"], {
      env: { ...process.env, CI_DEEP_OWNER: owner },
    });
    try {
      await once(child, "spawn");
      assert.ok(ownedProcesses(owner).includes(child.pid));
      assert.deepEqual(ownedProcesses(randomUUID()), []);
      assert.throws(() => verifyDeepCleanup(owner, 0), /leaked marked processes/);
    } finally {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    verifyDeepCleanup(owner, 0);
  },
);

test("deep configuration cannot inherit paid-provider or deployment projects", () => {
  execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
    import assert from 'node:assert/strict';
    import loaded from './packages/app/playwright.deep.config.ts';
    import regularLoaded from './packages/app/playwright.config.ts';
    const config = loaded.default ?? loaded;
    const regularConfig = regularLoaded.default ?? regularLoaded;
    assert.deepEqual(config.projects.map(project => project.name), ['browser']);
    assert.deepEqual(config.testMatch, [
      'new-workspace-launch-terminal.spec.ts',
      'ui-cli-parity.spec.ts',
      'ui-cli-workspace-parity.spec.ts',
    ]);
    assert.ok(regularConfig.projects.find(project => project.name === 'browser').testIgnore
      .includes('**/ui-cli-workspace-parity.spec.ts'));
    assert.equal(config.workers, 1);
    assert.equal(config.retries, 0);
    assert.equal(config.use.trace, 'on');
    assert.equal(config.use.screenshot, 'on');
  `,
    ],
    { cwd: new URL("../", import.meta.url), stdio: "pipe" },
  );
});

test("deep workflow runs only for open release PRs or trusted dispatches", async () => {
  const workflow = load(
    readFileSync(new URL("../.github/workflows/ci-deep.yml", import.meta.url), "utf8"),
  );
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(workflow.on), ["pull_request", "workflow_dispatch"]);
  // All PRs report the required gate, including those without release changes.
  assert.deepEqual(workflow.on.pull_request, {
    types: ["opened", "synchronize", "reopened"],
    branches: ["dev"],
  });
  const runs = new Function("github", "startsWith", `return (${workflow.jobs.browser.if});`);
  const startsWith = (value, prefix) => value.startsWith(prefix);
  const pr = {
    repository: "analogsea/paseo",
    event_name: "pull_request",
    event: {
      action: "opened",
      repository: { private: false },
      pull_request: {
        state: "open",
        head: {
          repo: { full_name: "analogsea/paseo" },
          ref: "release-please--branches--dev",
        },
      },
    },
  };
  const admitted = (github) => Boolean(runs(github, startsWith));
  assert.equal(admitted(pr), true);
  for (const mutate of [
    (x) => {
      x.event.repository.private = true;
    },
    (x) => {
      x.event.pull_request.state = "closed";
    },
    (x) => {
      x.event.pull_request.head.repo.full_name = "outsider/paseo";
    },
    (x) => {
      x.event.pull_request.head.ref = "ci/github-workflows";
    },
  ]) {
    const rejected = structuredClone(pr);
    mutate(rejected);
    assert.equal(admitted(rejected), false);
  }
  assert.equal(admitted({ ...pr, event: { ...pr.event, action: "synchronize" } }), true);
  const dispatch = {
    repository: "analogsea/paseo",
    event_name: "workflow_dispatch",
    event: { repository: { private: false } },
    ref: "refs/heads/dev",
    actor: "iExalt",
  };
  assert.equal(admitted(dispatch), true);
  assert.equal(admitted({ ...dispatch, actor: "other" }), false);
  assert.equal(admitted({ ...dispatch, ref: "refs/heads/other" }), false);
});

test("required deep gate rejects incomplete release matrices and admits ordinary PR skips", () => {
  const workflow = load(
    readFileSync(new URL("../.github/workflows/ci-deep.yml", import.meta.url), "utf8"),
  );
  const gate = workflow.jobs.required;
  assert.equal(gate.name, "Deep verification required");
  assert.equal(gate.if, "always()");
  assert.equal(gate.needs, "browser");
  const step = gate.steps[0];
  const required = new Function(
    "github",
    "startsWith",
    `return (${step.env.DEEP_REQUIRED.slice(3, -2)});`,
  );
  for (const [event_name, ref, expected] of [
    ["pull_request", "release-please--branches--dev", true],
    ["pull_request", "ci/ordinary-change", false],
    ["workflow_dispatch", undefined, true],
  ]) {
    const github = { event_name, event: { pull_request: { head: { ref } } } };
    assert.equal(
      required(github, (value, prefix) => value.startsWith(prefix)),
      expected,
    );
    for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
      const outcome = spawnSync("bash", ["-c", step.run], {
        env: {
          ...process.env,
          DEEP_REQUIRED: String(expected),
          RESULT: result,
        },
      });
      assert.equal(outcome.status === 0, result === (expected ? "success" : "skipped"));
    }
  }
});

test("deep verification requires exact source and isolated harness configuration", () => {
  const cwd = mkdtempSync(join(tmpdir(), "deep-source-"));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "test: fixture",
    );
    const sha = git("rev-parse", "HEAD");
    validateDeepSource(sha, cwd, {});
    assert.throws(() => validateDeepSource("dev", cwd, {}), /full captured SHA/);
    assert.throws(() => validateDeepSource("0".repeat(40), cwd, {}), /captured source/);
    for (const key of [
      "E2E_FORK_PASEO_HOME_FROM",
      "E2E_BASE_URL",
      "E2E_PASEO_HOME",
      "PASEO_REPLICA_CACHE_MEASUREMENT",
    ]) {
      assert.throws(
        () => validateDeepSource(sha, cwd, { [key]: "unsafe" }),
        /environment override/,
      );
    }
    writeFileSync(join(cwd, ".env.test"), "E2E_BASE_URL=http://localhost:6767\n");
    assert.throws(() => validateDeepSource(sha, cwd, {}), /rejects .env.test/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("deep entrypoint stops at a failed prerequisite or journey", () => {
  const integration = deepCommands("integration");
  assert.ok(
    integration.some(
      ([command, args]) =>
        command === "npm" &&
        args.includes("src/server/agent/providers/opencode-bridge.local.e2e.test.ts") &&
        args.at(-1) === "versioned runtime",
    ),
    "Deep integration must run the versioned OpenCode runtime check",
  );
  const commands = deepCommands("browser");
  assert.throws(() => deepCommands("real-provider"), /Unknown deep lane/);
  for (let failure = 0; failure < commands.length; failure++) {
    const started = [];
    const cleaned = [];
    assert.throws(
      () =>
        runDeep(
          commands,
          (_, __, { env }) => ({ status: started.push(env.CI_DEEP_OWNER) - 1 === failure ? 1 : 0 }),
          (owner) => cleaned.push(owner),
        ),
      /Deep command failed/,
    );
    assert.equal(started.length, failure + 1);
    assert.deepEqual(cleaned, started);
  }
});

test("deep browser processes get a temporary home and no inherited account environment", (t) => {
  const previousToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "fixture-token";
  t.after(() => {
    if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previousToken;
  });
  const browserCommand = deepCommands("browser").at(-1);
  let home;
  runDeep(
    [browserCommand],
    (_command, _args, { env }) => {
      home = env.HOME;
      assert.notEqual(home, process.env.HOME);
      assert.ok(existsSync(home));
      assert.equal(env.GITHUB_TOKEN, undefined);
      assert.equal(env.SSH_AUTH_SOCK, undefined);
      assert.equal(env.PASEO_HOME, undefined);
      assert.equal(env.GIT_ALLOW_PROTOCOL, "file");
      assert.equal(env.GIT_TERMINAL_PROMPT, "0");
      assert.equal(env.PASEO_E2E_MOCK_PROVIDERS_ONLY, "1");
      assert.ok(env.PLAYWRIGHT_BROWSERS_PATH);
      return { status: 0 };
    },
    () => {},
  );
  assert.ok(!existsSync(home));
});

test("deep cache keys ignore release version bumps and cache saves are restricted to dev dispatches", async () => {
  const env = { ImageOS: "ubuntu26", NPM_VERSION: "11.20.0" };
  const keys = await deepCacheKeys(undefined, env);
  assert.match(keys.playwright_key, /^deep-playwright-v1-ubuntu26-.+-pw[0-9]+\.[0-9]+\.[0-9]+/);
  assert.ok(keys.metro_key.startsWith(keys.metro_prefix));
  assert.ok(keys.metro_path.endsWith("metro-cache"));

  const workflow = load(
    readFileSync(new URL("../.github/workflows/ci-deep.yml", import.meta.url), "utf8"),
  );
  const steps = workflow.jobs.browser.steps;
  const saveSteps = steps.filter((step) => step.uses?.startsWith("actions/cache/save@"));
  assert.equal(saveSteps.length, 2);
  for (const step of saveSteps) {
    assert.match(step.if, /matrix\.lane == 'browser'/);
    assert.match(step.if, /github\.event_name == 'workflow_dispatch'/);
    assert.match(step.if, /github\.ref == 'refs\/heads\/dev'/);
  }
  const restoreMetro = steps.find((step) => step.id === "restore-metro");
  assert.ok(restoreMetro);
  assert.equal(
    restoreMetro.with["restore-keys"],
    "${{ !(github.event_name == 'workflow_dispatch' && matrix.lane == 'browser') && steps.deep-caches.outputs.metro_prefix || '' }}",
  );
});

test("ensurePlaywrightChromium skips install when binary and shared libraries are ready and falls back otherwise", () => {
  const dryRunOut = [
    "Chrome Headless Shell 153.0 (playwright chromium-headless-shell v1243)",
    "  Install location:    /cache/chromium_headless_shell-1243",
    "FFmpeg (playwright ffmpeg v1011)",
    "  Install location:    /cache/ffmpeg-1011",
  ].join("\n");
  assert.deepEqual(parsePlaywrightInstallLocations(dryRunOut), [
    "/cache/chromium_headless_shell-1243",
    "/cache/ffmpeg-1011",
  ]);

  // Warm hit: installed + ldd clean -> skips install
  const warmCalls = [];
  const warm = ensurePlaywrightChromium({
    platform: "linux",
    exists: () => true,
    findBinary: () => "/cache/chromium_headless_shell-1243/chrome-headless-shell",
    run: (cmd, args) => {
      warmCalls.push([cmd, args]);
      if (cmd === "npm") return { status: 0, stdout: dryRunOut, stderr: "" };
      if (cmd === "ldd")
        return { status: 0, stdout: "libnss3.so => /lib/libnss3.so\n", stderr: "" };
      throw new Error(`Unexpected command ${cmd}`);
    },
  });
  assert.equal(warm.skipped, true);
  assert.equal(warmCalls.length, 2);

  // Missing shared library -> falls back to playwright install --with-deps --only-shell chromium
  const missingLibCalls = [];
  const missingLib = ensurePlaywrightChromium({
    platform: "linux",
    exists: () => true,
    findBinary: () => "/cache/chromium_headless_shell-1243/chrome-headless-shell",
    run: (cmd, args) => {
      missingLibCalls.push([cmd, args]);
      if (cmd === "npm" && args.includes("--dry-run"))
        return { status: 0, stdout: dryRunOut, stderr: "" };
      if (cmd === "ldd") return { status: 0, stdout: "libnss3.so => not found\n", stderr: "" };
      if (cmd === "npm" && args.includes("--with-deps")) return { status: 0 };
      throw new Error(`Unexpected command ${cmd} ${args.join(" ")}`);
    },
  });
  assert.equal(missingLib.skipped, false);
  assert.equal(missingLibCalls.length, 3);
  assert.ok(missingLibCalls[2][1].includes("--with-deps"));
  assert.ok(missingLibCalls[2][1].includes("--only-shell"));

  // Cache miss -> skips ldd and installs directly
  const missCalls = [];
  const miss = ensurePlaywrightChromium({
    platform: "linux",
    exists: () => false,
    findBinary: () => null,
    run: (cmd, args) => {
      missCalls.push([cmd, args]);
      if (cmd === "npm" && args.includes("--dry-run"))
        return { status: 0, stdout: dryRunOut, stderr: "" };
      if (cmd === "npm" && args.includes("--with-deps")) return { status: 0 };
      throw new Error(`Unexpected command ${cmd}`);
    },
  });
  assert.equal(miss.skipped, false);
  assert.equal(missCalls.length, 2);
});
