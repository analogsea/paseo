import { X509Certificate } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative as relativePath } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { PUBLISH_WORKSPACES } from "./publish-release-packages.mjs";

import {
  allocationRetry,
  handoffJob,
  macJob,
  maxRetries,
} from "../.github/scripts/release-recovery.mjs";

const repoRoot = new URL("../", import.meta.url);

test("only fork-owned workflows are installed", () => {
  const workflows = readdirSync(new URL(".github/workflows/", repoRoot))
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
  assert.deepEqual(workflows, [
    "ci-deep.yml",
    "ci.yml",
    "rebase-dev.yml",
    "release-please.yml",
    "release-retry.yml",
    "release.yml",
    "upstream-sync.yml",
  ]);
});

test("release keeps each secret in its job and publishes only release tags", () => {
  const workflow = load(readFileSync(new URL(".github/workflows/release.yml", repoRoot), "utf8"));
  const secrets = Object.fromEntries(
    Object.entries(workflow.jobs).map(([name, job]) => [
      name,
      [...JSON.stringify(job).matchAll(/secrets\.(\w+)/g)].map((match) => match[1]).sort(),
    ]),
  );
  assert.deepEqual(secrets, {
    resolve: [],
    "macos-build": [
      "PASEO_MACOS_SIGNING_P12",
      "PASEO_MACOS_SIGNING_PASSWORD",
      "PASEO_NIX_RELEASE_SIGNING_KEY",
    ],
    "linux-build": ["PASEO_NIX_RELEASE_SIGNING_KEY"],
    "linux-smoke": [],
    "windows-build": [],
    "android-build": ["PASEO_FORK_GOOGLE_SERVICES_JSON"],
    "android-sign": ["PASEO_FORK_SIGNING_CERT_PEM", "PASEO_FORK_SIGNING_KEY_PKCS8_PEM"],
    "android-delta": [],
    publish: ["ANALOGSEA_RELEASE_APP_PRIVATE_KEY", "PASEO_RELEASE_MANIFEST_PRIVATE_KEY"],
    "retry-macos": [],
  });
  // Publish waits for the optional APK deltas but requires every other job to succeed.
  const { needs, if: publishIf } = workflow.jobs.publish;
  assert.ok(needs.includes("android-delta"));
  for (const job of needs.filter((name) => name !== "android-delta"))
    assert.match(publishIf, new RegExp(`needs\\.${job}\\.result == 'success'`), job);
  assert.doesNotMatch(publishIf, /android-delta/);
  assert.deepEqual(workflow.permissions, {});
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === "retry-macos") assert.deepEqual(job.permissions, { actions: "write" });
    else assert.equal(job.permissions.contents, name === "publish" ? "write" : "read", name);
  }
  // Dispatch only, so the caches it saves land on dev, where the next release
  // can read them; a tag run's caches are invisible to every other tag.
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.match(workflow.jobs.resolve.if, /github\.ref == 'refs\/heads\/dev'/);
  const releasePlease = load(
    readFileSync(new URL(".github/workflows/release-please.yml", repoRoot), "utf8"),
  );
  assert.match(
    releasePlease.jobs.dispatch.steps.at(-1).run,
    /gh workflow run release\.yml .*--ref dev -f tag="\$TAG"/,
  );
  // A dispatch without a tag uploads a draft under a paseo-dryrun- tag and never
  // reaches publication; a tag must name the version it points at.
  const publishing = workflow.jobs.publish.steps.filter((step) =>
    step.run?.includes("release-publish.sh publish"),
  );
  assert.deepEqual(
    publishing.map((step) => step.if),
    ["needs.resolve.outputs.publish == 'true'"],
  );
  const token = workflow.jobs.publish.steps.find((step) => step.id === "publish-token");
  assert.equal(token.if, publishing[0].if);
  assert.equal(token.with.repositories, "${{ github.event.repository.name }}");
  assert.deepEqual(
    Object.fromEntries(Object.entries(token.with).filter(([key]) => key.startsWith("permission-"))),
    { "permission-contents": "write", "permission-workflows": "write" },
  );
  assert.equal(publishing[0].env.GH_TOKEN, "${{ steps.publish-token.outputs.token }}");
  assert.match(
    workflow.jobs.resolve.steps.at(-1).run,
    /if \[\[ -n "\$TAG" \]\]; then\s+publish=true\s+if \[\[ "\$TAG" != "paseo-v\$version" \]\][\s\S]*else\s+publish=false\s+tag="paseo-dryrun-\$GITHUB_RUN_ID"/,
  );
});

test("Mac reruns can only fan out to publication and the retry handoff", () => {
  const { jobs, concurrency } = load(
    readFileSync(new URL(".github/workflows/release.yml", repoRoot), "utf8"),
  );
  assert.deepEqual(concurrency, {
    group: "paseo-release",
    "cancel-in-progress": false,
    queue: "max",
  });
  const directlyNeeds = (id) => Object.keys(jobs).filter((job) => jobs[job].needs?.includes(id));
  assert.deepEqual(jobs["macos-build"].needs, ["resolve"]);
  assert.deepEqual(directlyNeeds("macos-build"), ["publish", "retry-macos"]);
  assert.deepEqual(directlyNeeds("publish"), ["retry-macos"]);
  assert.deepEqual(directlyNeeds("retry-macos"), []);
  const steps = jobs.publish.steps;
  const guard = steps.find(
    (step) => step.name === "Check the frozen release before retry publication",
  );
  assert.ok(guard);
  assert.equal(
    guard.if,
    "github.run_attempt != '1' && github.triggering_actor == 'github-actions[bot]'",
  );
  assert.ok(
    steps.indexOf(guard) <
      steps.findIndex((step) => step.run?.includes("release-publish.sh draft")),
  );

  const dispatch = jobs["retry-macos"];
  assert.deepEqual(dispatch.needs, ["resolve", "macos-build", "publish"]);
  assert.equal(dispatch.name, handoffJob);
  assert.equal(dispatch["continue-on-error"], true);
  assert.match(
    dispatch.if,
    /always\(\) && !cancelled\(\).*macos-build.result == 'cancelled'.*publish.result == 'skipped'/,
  );
  assert.match(dispatch.steps[0].run, /gh workflow run release-retry.yml/);
  assert.doesNotMatch(dispatch.steps[0].run, /\$\{\{/);

  const retry = load(
    readFileSync(new URL(".github/workflows/release-retry.yml", repoRoot), "utf8"),
  );
  assert.deepEqual(Object.keys(retry.on), ["workflow_dispatch"]);
  assert.equal(retry.concurrency.group, "release-macos-retry-${{ inputs.run_id }}");
  assert.equal(retry.concurrency["cancel-in-progress"], false);
  assert.deepEqual(retry.permissions, {});
  const job = retry.jobs.retry;
  assert.match(job.if, /github.ref == 'refs\/heads\/dev'.*github.actor == 'github-actions\[bot\]'/);
  assert.deepEqual(job.permissions, { actions: "write", checks: "read", contents: "read" });
  assert.equal(job.steps[0].with.ref, "${{ github.sha }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
  assert.doesNotMatch(job.steps[1].run, /\$\{\{/);
  assert.doesNotMatch(JSON.stringify(retry), /secrets\./);
});

function retryFixture(attempt = 1) {
  const run = {
    id: 42,
    repository: { full_name: "analogsea/paseo" },
    head_repository: { full_name: "analogsea/paseo" },
    head_sha: "a".repeat(40),
    head_branch: "dev",
    event: "workflow_dispatch",
    path: ".github/workflows/release.yml",
    run_attempt: attempt,
    status: "completed",
    conclusion: "failure",
  };
  const names = [
    "Resolve release identity",
    "Build and sign Linux Nix closure (arm64)",
    "Build and sign Linux Nix closure (x64)",
    "Install and launch Linux closure on a fresh runner (arm64)",
    "Install and launch Linux closure on a fresh runner (x64)",
    "Build and smoke-test Windows x64 installer",
    "Build unsigned Android APK",
    "Sign Android APK",
    "Make APK deltas from recent releases",
    macJob,
    "needs.resolve.outputs.publish == 'true' && 'Publish release' || 'Upload dry-run draft'",
  ];
  const jobs = names.map((name, index) => ({
    name,
    id: index + 1,
    run_id: run.id,
    head_sha: run.head_sha,
    run_attempt: attempt,
    status: "completed",
    conclusion: "success",
  }));
  const mac = jobs.at(-2);
  const publish = jobs.at(-1);
  Object.assign(mac, { conclusion: "cancelled", runner_id: 0, runner_name: "", steps: [] });
  Object.assign(publish, { conclusion: "skipped", steps: [] });
  const annotations = [
    {
      annotation_level: "failure",
      message: "The job was not acquired by Runner of type hosted even after multiple attempts",
    },
  ];
  return { run, jobs, mac, publish, readAnnotations: () => annotations };
}

test("retries only the fresh, unacquired Mac job, through attempt six", async () => {
  const state = retryFixture(maxRetries);
  const { mac, publish } = state;
  for (const job of state.jobs) {
    if (job !== mac && job !== publish) job.run_attempt--;
  }
  const ids = [];
  const readAnnotations = (id) => {
    ids.push(id);
    return state.readAnnotations();
  };
  assert.deepEqual(await allocationRetry({ ...state, readAnnotations }), { jobId: mac.id });
  assert.deepEqual(ids, [mac.id]);
  const limit = retryFixture(maxRetries + 1);
  assert.match((await allocationRetry(limit)).reason, /limit/);
});

test("fails closed on manual cancellation, an executed Mac job or unreadable evidence", async () => {
  const manual = retryFixture();
  manual.run.conclusion = "cancelled";
  assert.match((await allocationRetry(manual)).reason, /Cancelled runs/);
  const state = retryFixture();
  for (const patch of [
    { runner_name: "allocated" },
    { runner_id: 1 },
    { steps: [{}] },
    { steps: undefined },
  ]) {
    const executed = retryFixture();
    Object.assign(executed.mac, patch);
    assert.match((await allocationRetry(executed)).reason, /allocation evidence/);
  }
  const failed = retryFixture();
  failed.mac.conclusion = "failure";
  assert.match((await allocationRetry(failed)).reason, /not cancelled/);
  assert.match((await allocationRetry({ ...state, readAnnotations: () => [] })).reason, /missing/);
  assert.match(
    (
      await allocationRetry({
        ...state,
        readAnnotations: () => [
          { annotation_level: "failure", message: "The operation was canceled." },
        ],
      })
    ).reason,
    /missing/,
  );
  assert.match(
    (
      await allocationRetry({
        ...state,
        readAnnotations: () => {
          throw new Error("GitHub unavailable");
        },
      })
    ).reason,
    /could not be read/,
  );
});

test("preserves real failures and vetoes earlier publication attempts", async () => {
  for (const platform of ["Windows", "Android"]) {
    const state = retryFixture(2);
    const failed = state.jobs.find((job) => job.name.includes(platform));
    failed.run_attempt = 1;
    failed.conclusion = "failure";
    assert.match((await allocationRetry(state)).reason, new RegExp(platform));
  }
  for (const conclusion of ["success", "failure", "cancelled"]) {
    const state = retryFixture(2);
    state.jobs.push({
      ...state.mac,
      id: 110,
      run_attempt: 1,
      conclusion,
      runner_id: 10,
      steps: [{}],
    });
    assert.match((await allocationRetry(state)).reason, /earlier Mac/);
  }
  for (const conclusion of ["success", "failure", "cancelled"]) {
    const state = retryFixture(2);
    state.jobs.push({
      ...state.publish,
      name: "Publish release",
      id: 111,
      run_attempt: 1,
      conclusion,
    });
    assert.match((await allocationRetry(state)).reason, /already eligible/);
  }
});

const gradleResourceWatchPath = fileURLToPath(
  new URL("scripts/gradle-resource-watch.sh", repoRoot),
);
const runnerSwapPath = fileURLToPath(new URL("scripts/runner-swap.sh", repoRoot));
const filtersPath = new URL(".github/ci-paths.json", repoRoot);
const serverTsconfigPath = new URL("packages/server/tsconfig.server.json", repoRoot);
const desktopPackagePath = new URL("packages/desktop/package.json", repoRoot);

function loadFilters(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function filesUnder(relativeDirectory, predicate) {
  const directory = new URL(`${relativeDirectory}/`, repoRoot);
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      [relativeDirectory, relativePath(directory.pathname, entry.parentPath), entry.name]
        .filter(Boolean)
        .join("/")
        .replaceAll("\\", "/"),
    )
    .filter(predicate)
    .sort();
}

test("npm lifecycle approvals cover the exact packages with install scripts", () => {
  const { allowScripts } = JSON.parse(readFileSync(new URL("package.json", repoRoot), "utf8"));
  const { packages } = JSON.parse(readFileSync(new URL("package-lock.json", repoRoot), "utf8"));
  const pending = new Set();
  for (const [path, entry] of Object.entries(packages)) {
    const index = path.lastIndexOf("node_modules/");
    if (index < 0 || !entry.hasInstallScript) continue;
    const name = entry.name ?? path.slice(index + "node_modules/".length);
    pending.add(`${name}@${entry.version}`);
  }
  assert.deepEqual(Object.keys(allowScripts).sort(), [...pending].sort());
});

test("published npm packages declare and ship the repository license", () => {
  const rootManifest = JSON.parse(readFileSync(new URL("package.json", repoRoot), "utf8"));
  assert.equal(
    rootManifest.scripts["release:publish"],
    "node scripts/publish-release-packages.mjs",
  );
  const workspaceArgs = PUBLISH_WORKSPACES.map((name) => `--workspace=${name}`);
  const packOutput = JSON.parse(
    execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json", ...workspaceArgs], {
      cwd: repoRoot,
      encoding: "utf8",
    }),
  );
  const packed = Object.values(packOutput);
  const manifests = new Map(
    rootManifest.workspaces.map((workspace) => {
      const directory = new URL(`${workspace}/`, repoRoot);
      const manifest = JSON.parse(readFileSync(new URL("package.json", directory), "utf8"));
      return [manifest.name, { directory, manifest }];
    }),
  );
  const licenses = packed.map(({ name, files }) => ({
    name,
    license: manifests.get(name).manifest.license,
    files: files.filter((file) => file.path === "LICENSE").map((file) => file.path),
  }));
  assert.deepEqual(
    licenses,
    PUBLISH_WORKSPACES.map((name) => ({
      name,
      license: "Apache-2.0",
      files: ["LICENSE"],
    })),
  );
  const repositoryLicense = readFileSync(new URL("LICENSE", repoRoot), "utf8");
  for (const { name } of packed) {
    const { directory } = manifests.get(name);
    assert.equal(readFileSync(new URL("LICENSE", directory), "utf8"), repositoryLicense, name);
  }
});

test("server builds exclude test utilities at every domain depth", () => {
  const tsconfig = JSON.parse(readFileSync(serverTsconfigPath, "utf8"));
  assert.ok(tsconfig.exclude.includes("src/server/**/test-utils/**"));
  assert.ok(!tsconfig.exclude.includes("src/server/test-utils/**"));
});

test("PR routing declares stable behavior ownership", () => {
  const filters = loadFilters(filtersPath);
  assert.deepEqual(filters, {
    routing: [".github/ci-paths.json"],
    workspace: [
      "mise.toml",
      ".mise/tasks/**",
      ".tool-versions",
      "package.json",
      "package-lock.json",
      "patches/**",
      "scripts/**",
      "tsconfig.json",
      "tsconfig.base.json",
      "vitest.config.ts",
    ],
    ci: [".github/actions/**", ".github/scripts/**", ".github/workflows/ci.yml"],
    format: [
      ".agents/**/*.{cjs,css,html,js,json,jsonc,jsx,md,mjs,ts,tsx,yaml,yml}",
      ".github/**/*.{cjs,css,html,js,json,jsonc,jsx,md,mjs,ts,tsx,yaml,yml}",
      "**/*.{cjs,css,html,js,json,jsonc,jsx,md,mjs,ts,tsx,yaml,yml}",
      "packages/expo-two-way-audio/**",
    ],
    quality: ["**/*.{cjs,js,json,jsx,mjs,ts,tsx}", "packages/expo-two-way-audio/**"],
    hub: ["packages/cli/src/commands/hub/**", "packages/server/src/server/hub/**"],
    server: ["plugins/**", "packages/server/**", "packages/app/e2e/support/fixtures/recording.*"],
    desktop: [
      "packages/desktop/**",
      "packages/app/src/desktop/**",
      "packages/app/src/notification-open/source.electron.ts",
      "packages/server/src/server/browser-tools/**",
      "packages/app/e2e/support/**",
      "packages/app/*config.{cjs,js,ts}",
      "packages/app/package.json",
    ],
    app: [
      "packages/app/**",
      "packages/expo-two-way-audio/**",
      "packages/react-native-enriched-markdown/**",
    ],
    sdk: [
      "packages/plugin/**",
      "plugin-examples/**",
      "public-docs/plugins/**",
      "packages/client/**",
      "packages/highlight/**",
      "packages/protocol/**",
    ],
    browser: [
      "packages/server/src/server/agent/provider-snapshot-manager.ts",
      "packages/server/src/server/session/provider/provider-catalog-session.ts",
      "packages/client/src/compat/normalize-provider-models.ts",
      "packages/protocol/src/client-capabilities.ts",
      "packages/server/src/server/agent/provider-registry.ts",
      "packages/server/src/server/agent/agent-sdk-types.ts",
      "packages/server/src/server/agent/providers/codex-app-server-agent.ts",
      "packages/server/src/server/agent/providers/claude/agent.ts",
      "packages/server/src/server/agent/plugin-provider.ts",
      "packages/server/src/server/plugins/{index,plugin-process,plugin-process-protocol,runtime}.ts",
      "packages/server/src/executable-resolution/**",
      "packages/plugin/src/server/provider.ts",
      "packages/app/src/!(desktop)/**",
      "packages/app/e2e/browser/**",
      "packages/app/e2e/support/**",
      "packages/app/assets/**",
      "packages/app/public/**",
      "packages/app/index.ts",
      "packages/app/*config.{cjs,js,ts}",
      "packages/app/package.json",
      "packages/react-native-enriched-markdown/**",
    ],
    relay: ["packages/relay/**"],
    cli: ["packages/cli/**"],
  });
});

test("cross-package invariants live in the suite that owns them", () => {
  const cliTests = filesUnder("packages/cli", (path) => path.endsWith(".test.ts"));
  assert.ok(cliTests.length > 0);
  for (const path of cliTests) {
    assert.doesNotMatch(
      readFileSync(new URL(path, repoRoot), "utf8"),
      /server\/src\/server\/test-utils/,
      path,
    );
  }

  const protocolWireCompatibility = new URL(
    "packages/protocol/src/messages.wire-compat.test.ts",
    repoRoot,
  );
  assert.match(readFileSync(protocolWireCompatibility, "utf8"), /wire schema compatibility/);
});

test("browser and desktop tests have exclusive, directory-owned suites", () => {
  const filters = loadFilters(filtersPath);
  const browserSpecs = filesUnder("packages/app/e2e", (path) => path.endsWith(".spec.ts"));
  const desktopSpecs = filesUnder("packages/desktop/e2e", (path) => path.endsWith(".spec.ts"));
  const electronModules = filesUnder("packages/app/src", (path) => /\.electron\.tsx?$/.test(path));

  assert.ok(browserSpecs.length > 0);
  assert.ok(desktopSpecs.length > 0);
  assert.ok(browserSpecs.every((path) => path.startsWith("packages/app/e2e/browser/")));
  assert.ok(desktopSpecs.every((path) => path.startsWith("packages/desktop/e2e/")));
  // Electron modules live under desktop/ unless the desktop filter names them one by one.
  assert.ok(
    electronModules.every(
      (path) => path.startsWith("packages/app/src/desktop/") || filters.desktop.includes(path),
    ),
  );

  const desktopPackage = JSON.parse(readFileSync(desktopPackagePath, "utf8"));
  assert.match(desktopPackage.scripts.test, /--exclude ["']e2e\/\*\*["']/);

  for (const path of browserSpecs) {
    assert.doesNotMatch(
      readFileSync(new URL(path, repoRoot), "utf8"),
      /paseoDesktop|injectDesktopBridge/,
    );
  }
  for (const path of desktopSpecs) {
    assert.ok(path.startsWith("packages/desktop/e2e/"));
  }

  const routingSource = readFileSync(filtersPath, "utf8");
  assert.doesNotMatch(routingSource, /desktop_bridge|playwright_desktop|browser-\*|browser-\*\//);
  assert.deepEqual(filters.desktop, [
    "packages/desktop/**",
    "packages/app/src/desktop/**",
    "packages/app/src/notification-open/source.electron.ts",
    "packages/server/src/server/browser-tools/**",
    "packages/app/e2e/support/**",
    "packages/app/*config.{cjs,js,ts}",
    "packages/app/package.json",
  ]);
  assert.deepEqual(filters.browser, [
    "packages/server/src/server/agent/provider-snapshot-manager.ts",
    "packages/server/src/server/session/provider/provider-catalog-session.ts",
    "packages/client/src/compat/normalize-provider-models.ts",
    "packages/protocol/src/client-capabilities.ts",
    "packages/server/src/server/agent/provider-registry.ts",
    "packages/server/src/server/agent/agent-sdk-types.ts",
    "packages/server/src/server/agent/providers/codex-app-server-agent.ts",
    "packages/server/src/server/agent/providers/claude/agent.ts",
    "packages/server/src/server/agent/plugin-provider.ts",
    "packages/server/src/server/plugins/{index,plugin-process,plugin-process-protocol,runtime}.ts",
    "packages/server/src/executable-resolution/**",
    "packages/plugin/src/server/provider.ts",
    "packages/app/src/!(desktop)/**",
    "packages/app/e2e/browser/**",
    "packages/app/e2e/support/**",
    "packages/app/assets/**",
    "packages/app/public/**",
    "packages/app/index.ts",
    "packages/app/*config.{cjs,js,ts}",
    "packages/app/package.json",
    "packages/react-native-enriched-markdown/**",
  ]);
});

test("fork Android resource watcher is paired and preserves child exit and signal status", async () => {
  const source = readFileSync(gradleResourceWatchPath, "utf8");
  assert.match(source, /interval_seconds=60/);
  assert.match(source, /free -b/);
  assert.match(source, /swap_total_bytes=%s swap_used_bytes=%s swap_free_bytes=%s/);
  assert.match(source, /df -Pk/);
  assert.match(source, /\/sys\/fs\/cgroup\/memory\.events/);
  assert.match(source, /oom_group_kill/);
  assert.match(source, /ps -Ao rss=,%cpu=,comm=/);
  assert.doesNotMatch(source, /ps[^\n]*(?:args|command=|cmdline)/);

  for (const [exitCode, expectedStatus] of [
    [0, 0],
    [23, 23],
  ]) {
    const result = spawnSync(
      "bash",
      [gradleResourceWatchPath, "--", "bash", "-c", `exit ${exitCode}`],
      { encoding: "utf8", timeout: 5000 },
    );
    assert.equal(result.status, expectedStatus);
    assert.match(result.stdout, /gradle_heartbeat_utc=/);
    assert.match(result.stdout, new RegExp(`gradle_child_exit_code=${expectedStatus}`));
    assert.match(result.stdout, new RegExp(`gradle_wrapper_exit_code=${expectedStatus}`));
    assert.match(result.stdout, /gradle_heartbeat_sampler_exit_code=0/);
  }

  const signalCases = [
    {
      signal: "SIGTERM",
      name: "TERM",
      nodeSignal: "SIGTERM",
      childHandler: true,
      childStatus: 37,
      wrapperStatus: 37,
    },
    {
      signal: "SIGINT",
      name: "INT",
      nodeSignal: "SIGINT",
      childHandler: true,
      childStatus: 38,
      wrapperStatus: 38,
    },
    {
      signal: "SIGTERM",
      name: "TERM",
      nodeSignal: "SIGTERM",
      childHandler: false,
      wrapperStatus: 143,
    },
  ];
  for (const signalCase of signalCases) {
    const childCode = [
      signalCase.childHandler
        ? `process.on("${signalCase.nodeSignal}", () => process.exit(${signalCase.childStatus}));`
        : "",
      'process.stdout.write("fake_child_ready\\n");',
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const child = spawn(
      "bash",
      [gradleResourceWatchPath, "--interval-seconds", "1", "--", "node", "-e", childCode],
      {
        detached: true,
        env: { ...process.env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    let signalSent = false;
    child.stdout.setEncoding("utf8");
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
        reject(new Error(`resource watcher did not exit after ${signalCase.name}`));
      }, 5000);
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (!signalSent && output.includes("fake_child_ready")) {
          signalSent = true;
          child.kill(signalCase.signal);
        }
      });
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timeout);
        resolve({ code, signal });
      });
    });
    assert.deepEqual(result, { code: signalCase.wrapperStatus, signal: null });
    assert.match(output, new RegExp(`gradle_wrapper_signal=${signalCase.name}`));
    assert.match(output, new RegExp(`gradle_child_exit_code=${signalCase.wrapperStatus}`));
    assert.match(output, /gradle_heartbeat_sampler_exit_code=0/);
    assert.match(output, new RegExp(`gradle_wrapper_exit_code=${signalCase.wrapperStatus}`));
  }
});

test("macOS seeds the decoder with workflow tooling before building the tagged source", () => {
  const release = load(readFileSync(new URL(".github/workflows/release.yml", repoRoot), "utf8"));
  const build = release.jobs["macos-build"];
  assert.deepEqual(
    build.steps
      .filter((step) => step.uses?.startsWith("actions/checkout@"))
      .map((step) => [step.with.ref, step.with.path]),
    [
      ["${{ needs.resolve.outputs.sha }}", "source"],
      ["${{ github.workflow_sha }}", "release-tools"],
    ],
  );
  assert.equal(build.defaults.run["working-directory"], "source");
  const seed = build.steps.findIndex((step) => step.run?.includes("release-mac-seed-decoder.mjs"));
  assert.ok(seed >= 0 && seed < build.steps.findIndex((step) => step.id === "build"));
});

test("one Mac signs then tests a clean import of the uploaded release before publication", () => {
  const { jobs } = load(readFileSync(new URL(".github/workflows/release.yml", repoRoot), "utf8"));
  const mac = jobs["macos-build"];
  assert.deepEqual(
    Object.values(jobs).filter((job) => job["runs-on"].startsWith("macos-")),
    [mac],
  );
  assert.equal(mac.environment, "macos-release-signing");
  assert.ok(jobs.publish.needs.includes("macos-build"));
  assert.equal(
    jobs.publish.steps.find((step) => step.env?.MAC_OUTPUT_PATH).env.MAC_OUTPUT_PATH,
    "${{ needs.macos-build.outputs.output_path }}",
  );
  const assets = jobs.publish.steps.find((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  assert.match(assets.with.pattern, /[{,]macos[,}]/);
  const { steps } = mac;
  for (const checkout of steps.filter((step) => step.uses?.startsWith("actions/checkout@"))) {
    assert.equal(checkout.with["persist-credentials"], false);
  }
  const snapshot = steps.findIndex((step) => step.run?.includes("nix path-info --all"));
  const seed = steps.findIndex((step) => step.run?.includes("release-mac-seed-decoder.mjs"));
  const exportCache = steps.findIndex((step) => step.run?.endsWith("release-nix.sh export"));
  const cleanup = steps.findIndex((step) => step.run?.includes("paseo-nix-release-secret-key"));
  const sign = steps.findIndex((step) => step.run === "bash .github/scripts/release-sign-macos.sh");
  const upload = steps.findIndex(
    (step) =>
      step.uses?.startsWith("actions/upload-artifact@") && step.with.name === "release-macos",
  );
  const gc = steps.findIndex((step) => step.run?.includes("nix store gc"));
  const download = steps.findIndex(
    (step) =>
      step.uses?.startsWith("actions/download-artifact@") && step.with.name === "release-macos",
  );
  const deps = steps.findIndex((step) => step.run?.includes("release-mac-smoke-deps.mjs"));
  const smoke = steps.findIndex((step) => step.run?.includes("release-mac-smoke.mjs"));
  assert.ok(
    snapshot >= 0 &&
      snapshot < seed &&
      seed < exportCache &&
      exportCache < cleanup &&
      cleanup < sign,
  );
  assert.ok(sign < upload && upload < gc && gc < download && download < deps && deps < smoke);
  assert.equal(steps[cleanup].if, "always()");
  for (const step of steps.slice(0, smoke + 1)) assert.ok(!step["continue-on-error"]);
  assert.equal(
    steps[exportCache].env.NIX_RELEASE_SIGNING_KEY,
    "${{ secrets.PASEO_NIX_RELEASE_SIGNING_KEY }}",
  );
  assert.equal(steps[sign].env.PASEO_MACOS_SIGNING_P12, "${{ secrets.PASEO_MACOS_SIGNING_P12 }}");
  assert.equal(
    steps[sign].env.PASEO_MACOS_SIGNING_PASSWORD,
    "${{ secrets.PASEO_MACOS_SIGNING_PASSWORD }}",
  );
  for (const i of [sign, deps, smoke]) {
    assert.equal(steps[i]["working-directory"], "release-tools");
  }
  assert.equal(mac.env.SOURCE_SHA, "${{ needs.resolve.outputs.sha }}");
  for (const i of [sign, smoke])
    assert.equal(steps[i].env.OUTPUT_PATH, "${{ steps.build.outputs.output_path }}");
  assert.equal(steps[download].with.path, "${{ runner.temp }}/paseo-smoke-input");
  assert.equal(
    steps[smoke].run,
    'node .github/scripts/release-mac-smoke.mjs "$RUNNER_TEMP/paseo-smoke-input"',
  );
  for (const step of steps.slice(gc)) assert.doesNotMatch(step.run ?? "", /\bnix\s+build\b/);
});

test("release Android swap is provisioned after SDK setup and always cleaned before identity checks", () => {
  const steps = load(readFileSync(new URL(".github/workflows/release.yml", repoRoot), "utf8")).jobs[
    "android-build"
  ].steps;
  const index = (pattern) => steps.findIndex((step) => pattern.test(step.run ?? ""));
  const helper = steps.find((step) => step.id === "swap-tool");
  assert.equal(helper.with.ref, "${{ github.workflow_sha }}");
  assert.equal(helper.with.path, ".release-tools");
  assert.equal(helper.with["sparse-checkout"], "scripts/runner-swap.sh");
  const enable = index(/sdkmanager[\s\S]*\.release-tools\/scripts\/runner-swap\.sh enable/);
  const assemble = index(/gradlew :app:assembleRelease/);
  const cleanup = index(/\.release-tools\/scripts\/runner-swap\.sh cleanup/);
  const identity = index(/release-apk-identity\.sh/);
  assert.ok(enable >= 0 && enable < assemble && assemble < cleanup && cleanup < identity);
  assert.equal(steps[cleanup].if, "always()");
});

test("release APK signer checks the verified certificate rather than its report label", () => {
  const directory = mkdtempSync(join(tmpdir(), "paseo-apk-signer-"));
  try {
    const cert = join(directory, "cert.pem");
    const signer = join(directory, "apksigner");
    const report = join(directory, "report");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ed25519",
        "-nodes",
        "-subj",
        "/CN=Paseo test",
        "-keyout",
        join(directory, "key.pem"),
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );
    const pem = readFileSync(cert, "utf8");
    const expected = new X509Certificate(pem).fingerprint256.replaceAll(":", "").toLowerCase();
    writeFileSync(
      signer,
      `#!/bin/sh\nset -eu\n[ "$#" = 4 ]\n[ "$1 $2 $3" = "verify --verbose --print-certs-pem" ]\ncat "$4"\n`,
    );
    chmodSync(signer, 0o755);
    const script = new URL(".github/scripts/release-apk-signer.sh", repoRoot);
    const verify = (pin = expected) =>
      spawnSync("bash", [fileURLToPath(script), signer, report, pin], { encoding: "utf8" });

    writeFileSync(
      report,
      `Verifies\nNumber of signers: 1\nV3.0 Signer: certificate DN: CN=Paseo test\n${pem}`,
    );
    assert.equal(verify().stdout.trim(), expected);
    assert.match(verify("0".repeat(64)).stderr, /Signed with .* expected/);
    writeFileSync(report, `Verifies\nNumber of signers: 2\n${pem}${pem}`);
    assert.match(verify().stderr, /must report one signer and one certificate/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("fork Android swap lifecycle is bounded and never unlinks active swap", () => {
  const fixtureDirectory = mkdtempSync(join(tmpdir(), "paseo-runner-swap-"));
  const fakeBin = join(fixtureDirectory, "bin");
  const activeSwapFile = join(fixtureDirectory, "active-swap");
  const dfCountFile = join(fixtureDirectory, "df-count");
  const runnerTemp = join(fixtureDirectory, "runner-temp");
  const swapFile = join(runnerTemp, "paseo-fork-gradle.swap");
  const ownerDirectory = join(runnerTemp, "paseo-fork-gradle-swap-owner");
  mkdirSync(fakeBin);
  mkdirSync(runnerTemp);

  const fakeCommands = {
    df: `#!/bin/sh
count=0
if [ -f "$DF_COUNT_FILE" ]; then read -r count < "$DF_COUNT_FILE"; fi
count=$((count + 1))
printf '%s\\n' "$count" > "$DF_COUNT_FILE"
if [ "$count" -eq 1 ]; then available="$DF_BEFORE_KB"; else available="$DF_AFTER_KB"; fi
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/fake 100000000 1 %s 1%% %s\\n' "$available" "$1"
`,
    fallocate: `#!/bin/sh
test "$1" = -l
truncate -s "$2" "$3"
`,
    sudo: `#!/bin/sh
case "$1" in
  mkswap) exit 0 ;;
  swapon) printf '%s\\n' "$2" > "$ACTIVE_SWAP_FILE" ;;
  swapoff)
    if [ "$FAIL_SWAPOFF" = 1 ]; then exit 1; fi
    : > "$ACTIVE_SWAP_FILE"
    ;;
  *) exit 2 ;;
esac
`,
    swapon: `#!/bin/sh
if [ "$FAIL_SWAPON_QUERY" = 1 ]; then exit 1; fi
if [ -f "$ACTIVE_SWAP_FILE" ]; then cat "$ACTIVE_SWAP_FILE"; fi
`,
  };
  for (const [name, source] of Object.entries(fakeCommands)) {
    const file = join(fakeBin, name);
    writeFileSync(file, source);
    chmodSync(file, 0o700);
  }

  const baseEnvironment = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    GITHUB_ACTIONS: "true",
    RUNNER_OS: "Linux",
    GITHUB_REPOSITORY: "analogsea/paseo",
    GITHUB_REF: "refs/heads/dev",
    GITHUB_ACTOR: "iExalt",
    RUNNER_TEMP: runnerTemp,
    ACTIVE_SWAP_FILE: activeSwapFile,
    DF_COUNT_FILE: dfCountFile,
    DF_BEFORE_KB: String(24 * 1024 * 1024),
    DF_AFTER_KB: String(8 * 1024 * 1024 - 1),
    FAIL_SWAPOFF: "0",
    FAIL_SWAPON_QUERY: "0",
  };

  try {
    const untrustedContext = spawnSync("bash", [runnerSwapPath, "enable"], {
      encoding: "utf8",
      env: { ...baseEnvironment, GITHUB_ACTOR: "other-user" },
      timeout: 5000,
    });
    assert.equal(untrustedContext.status, 1);
    assert.equal(existsSync(ownerDirectory), false);
    assert.equal(existsSync(swapFile), false);

    // release-please.yml dispatches the release on dev as github-actions[bot].
    const cleanupAs = (environment) =>
      spawnSync("bash", [runnerSwapPath, "cleanup"], {
        encoding: "utf8",
        env: { ...baseEnvironment, GITHUB_ACTOR: "github-actions[bot]", ...environment },
        timeout: 5000,
      }).status;
    assert.equal(cleanupAs({}), 0);
    assert.equal(cleanupAs({ GITHUB_REPOSITORY: "iExalt/paseo" }), 1);
    assert.equal(cleanupAs({ GITHUB_REF: "refs/tags/paseo-v0.6.0" }), 1);
    assert.equal(cleanupAs({ GITHUB_ACTOR: "paseo-release[bot]" }), 1);

    writeFileSync(swapFile, "pre-existing runner file");
    const existingPath = spawnSync("bash", [runnerSwapPath, "enable"], {
      encoding: "utf8",
      env: baseEnvironment,
      timeout: 5000,
    });
    assert.equal(existingPath.status, 1);
    assert.equal(readFileSync(swapFile, "utf8"), "pre-existing runner file");
    const unownedCleanup = spawnSync("bash", [runnerSwapPath, "cleanup"], {
      encoding: "utf8",
      env: baseEnvironment,
      timeout: 5000,
    });
    assert.equal(unownedCleanup.status, 0);
    assert.equal(readFileSync(swapFile, "utf8"), "pre-existing runner file");
    rmSync(swapFile);

    const lowSpace = spawnSync("bash", [runnerSwapPath, "enable"], {
      encoding: "utf8",
      env: { ...baseEnvironment, DF_BEFORE_KB: String(24 * 1024 * 1024 - 1) },
      timeout: 5000,
    });
    assert.equal(lowSpace.status, 1);
    assert.equal(existsSync(ownerDirectory), false);
    assert.equal(existsSync(swapFile), false);

    writeFileSync(dfCountFile, "0");
    const insufficientHeadroom = spawnSync("bash", [runnerSwapPath, "enable"], {
      encoding: "utf8",
      env: baseEnvironment,
      timeout: 5000,
    });
    assert.equal(insufficientHeadroom.status, 1);
    assert.equal(existsSync(ownerDirectory), false);
    assert.equal(existsSync(swapFile), false);
    assert.equal(readFileSync(activeSwapFile, "utf8"), "");

    writeFileSync(dfCountFile, "0");
    const enabled = spawnSync("bash", [runnerSwapPath, "enable"], {
      encoding: "utf8",
      env: { ...baseEnvironment, DF_AFTER_KB: String(8 * 1024 * 1024) },
      timeout: 5000,
    });
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.equal(statSync(swapFile).size, 16 * 1024 * 1024 * 1024);
    assert.equal(statSync(swapFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(activeSwapFile, "utf8").trim(), swapFile);

    const unverified = spawnSync("bash", [runnerSwapPath, "cleanup"], {
      encoding: "utf8",
      env: { ...baseEnvironment, FAIL_SWAPON_QUERY: "1" },
      timeout: 5000,
    });
    assert.equal(unverified.status, 1);
    assert.equal(existsSync(swapFile), true);
    assert.equal(readFileSync(activeSwapFile, "utf8").trim(), swapFile);

    const retained = spawnSync("bash", [runnerSwapPath, "cleanup"], {
      encoding: "utf8",
      env: { ...baseEnvironment, FAIL_SWAPOFF: "1" },
      timeout: 5000,
    });
    assert.equal(retained.status, 1);
    assert.equal(existsSync(swapFile), true);
    assert.equal(readFileSync(activeSwapFile, "utf8").trim(), swapFile);

    const cleaned = spawnSync("bash", [runnerSwapPath, "cleanup"], {
      encoding: "utf8",
      env: baseEnvironment,
      timeout: 5000,
    });
    assert.equal(cleaned.status, 0, cleaned.stderr);
    assert.equal(existsSync(swapFile), false);
    assert.equal(existsSync(ownerDirectory), false);
    assert.equal(readFileSync(activeSwapFile, "utf8"), "");
  } finally {
    rmSync(fixtureDirectory, { recursive: true, force: true });
  }
});

// GitHub retires macOS 14 on 2026-11-02; brownouts already reject these jobs.
test("workflows avoid retired macOS 14 runners", () => {
  for (const path of filesUnder(".github/workflows", (candidate) => /\.ya?ml$/.test(candidate))) {
    assert.doesNotMatch(
      readFileSync(new URL(path, repoRoot), "utf8"),
      /macos-14(?:-large|-xlarge)?\b/,
      path,
    );
  }
});

test("Nix desktop packaging resolves the workspace-local builder", () => {
  const source = readFileSync(new URL("nix/desktop-package.nix", repoRoot), "utf8");
  const invocation = source.match(/^\s+([^\n]*electron-builder) \\\n/m)?.[1];
  assert.ok(invocation, "Nix invokes the desktop packaging tool");
  const directory = mkdtempSync(join(tmpdir(), "nix-builder-resolution-"));
  try {
    const desktop = join(directory, "packages/desktop");
    mkdirSync(join(desktop, "node_modules/.bin"), { recursive: true });
    mkdirSync(join(desktop, "node_modules/electron-builder"));
    writeFileSync(
      join(desktop, "node_modules/electron-builder/package.json"),
      JSON.stringify({
        name: "electron-builder",
        version: "1.0.0",
        bin: { "electron-builder": "../.bin/electron-builder" },
      }),
    );
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({ private: true, workspaces: ["packages/desktop"] }),
    );
    writeFileSync(
      join(desktop, "package.json"),
      JSON.stringify({
        name: "desktop-fixture",
        private: true,
        devDependencies: { "electron-builder": "1.0.0" },
      }),
    );
    writeFileSync(
      join(desktop, "node_modules/.bin/electron-builder"),
      '#!/bin/sh\nprintf "workspace-builder\\n"\n',
      { mode: 0o755 },
    );
    const result = spawnSync("sh", ["-c", `${invocation} --version`], {
      cwd: desktop,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "workspace-builder");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("one request covers routine recovery but never changes signing or interrupts sessions", async () => {
  const { nextAction } = await import("../.github/scripts/release-recovery.mjs");
  const grant = {
    repository: "analogsea/paseo",
    scope: "combined",
    target: "a".repeat(40),
    version: "0.45.0",
    actions: ["continue-rebase", "repair-pr", "install-desktop"],
  };
  const state = {
    repository: grant.repository,
    scope: grant.scope,
    target: grant.target,
    version: grant.version,
    hold: false,
    scopeChanged: false,
    riskChanged: false,
    signingChange: false,
    withinBudget: true,
    failure: "none",
    releasePrReady: false,
  };
  const decide = (overrides = {}, authority = grant) =>
    nextAction({ grant: authority, state: { ...state, ...overrides } });
  assert.equal(decide(), "continue-rebase");
  assert.equal(decide({ failure: "executed" }), "reproduce");
  assert.equal(decide({ failure: "executed", reproduced: true }), "repair-pr");
  assert.equal(decide({ signingChange: true }), "pause");
  assert.equal(decide({ hold: true }), "pause");
  assert.equal(decide({ version: "0.46.0" }), "pause");
  assert.equal(decide({ target: "b".repeat(40) }), "pause");
  state.rebaseVerified = true;
  assert.equal(decide(), "wait-for-pr");
  state.releasePrReady = true;
  assert.equal(decide(), "wait-for-checks");
  state.releaseChecksPassed = true;
  const loss = { failure: "allocation", retryPending: true };
  assert.equal(decide(loss), "wait-for-allocation-retry");
  assert.equal(decide({ ...loss, retryPending: false }), "inspect-manual-retry");
  assert.equal(decide({ failure: "allocation" }), "pause");
  assert.equal(decide({ ...loss, retryPending: false, hold: true }), "pause");
  const releaseOnly = { ...grant, scope: "release-only", target: undefined };
  const only = { scope: "release-only", target: undefined, rebaseVerified: undefined };
  assert.equal(decide({ ...loss, ...only }, releaseOnly), "wait-for-allocation-retry");
  assert.equal(decide({ ...loss, ...only }), "pause");
  for (const bad of [{ withinBudget: false }, { riskChanged: true }, { scopeChanged: true }]) {
    assert.equal(decide({ ...loss, ...bad }), "pause");
  }
  assert.equal(decide(), "wait-for-release-proof");
  state.publishedLatest = true;
  assert.equal(decide(), "wait-for-release-proof");
  state.smokePassed = true;
  assert.equal(decide(), "wait-for-helpers");
  assert.equal(decide({ helpersExited: true }), "pause");
  assert.equal(decide({ helpersExited: true, installSafe: true }), "install-desktop");
  state.desktopRunning = true;
  assert.equal(decide(), "desktop-verified-daemon-pending");
  assert.equal(decide({ daemonCurrent: true }), "complete");
});

test("Nix refresh commits only its two files through the signed commit API", () => {
  const workflow = load(
    readFileSync(new URL(".github/workflows/release-please.yml", repoRoot), "utf8"),
  );
  const refreshStep = workflow.jobs["nix-hash"].steps.find(
    (step) => step.name === "Push the refreshed hash",
  );
  const directory = mkdtempSync(join(tmpdir(), "paseo-nix-refresh-"));
  const bin = join(directory, "bin");
  const capture = join(directory, "request.json");
  mkdirSync(bin);
  mkdirSync(join(directory, "nix"));
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
set -eu
test "$*" = 'api graphql --input -'
cat > "$GH_CAPTURE"
if [ "$GH_FAIL" = 1 ]; then exit 7; fi
printf '{"data":{"createCommitOnBranch":{"commit":{"oid":"api-commit","signature":{"isValid":%s}}}}}\\n' "$GH_VALID"
if [ "$GH_PARTIAL_FAILURE" = 1 ]; then exit 7; fi
`,
    { mode: 0o700 },
  );
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    git("init", "--quiet");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(directory, "package-lock.json"), '{"name":"before"}\n');
    writeFileSync(join(directory, "nix/npm-deps.hash"), "old hash\n");
    git("add", "package-lock.json", "nix/npm-deps.hash");
    git("commit", "--quiet", "-m", "fixture");
    const head = git("rev-parse", "HEAD");
    const environment = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "iExalt/paseo",
      BRANCH: "release-please--branches--dev",
      GH_CAPTURE: capture,
      GH_FAIL: "0",
      GH_VALID: "true",
      GH_PARTIAL_FAILURE: "0",
    };
    const run = (overrides = {}) =>
      spawnSync(
        "bash",
        [...(refreshStep.shell === "bash" ? ["-eo", "pipefail"] : ["-e"]), "-c", refreshStep.run],
        {
          cwd: directory,
          env: { ...environment, ...overrides },
          encoding: "utf8",
          timeout: 5000,
        },
      );
    assert.equal(run().status, 0);
    assert.equal(existsSync(capture), false, "unchanged hashes must not call GitHub");

    const lock = '{"name":"quote \\\" and unicode é"}\n';
    const hash = "sha256-new+hash/=\n";
    writeFileSync(join(directory, "package-lock.json"), lock);
    writeFileSync(join(directory, "nix/npm-deps.hash"), hash);
    writeFileSync(join(directory, "unrelated.txt"), "keep out of the commit");
    const success = run();
    assert.equal(success.status, 0, success.stderr);
    const request = JSON.parse(readFileSync(capture, "utf8"));
    assert.deepEqual(request.variables.input, {
      branch: {
        repositoryNameWithOwner: "iExalt/paseo",
        branchName: environment.BRANCH,
      },
      expectedHeadOid: head,
      message: { headline: "chore(nix): refresh the npm dependency hash" },
      fileChanges: {
        additions: [
          { path: "package-lock.json", contents: Buffer.from(lock).toString("base64") },
          { path: "nix/npm-deps.hash", contents: Buffer.from(hash).toString("base64") },
        ],
      },
    });
    assert.match(request.query, /createCommitOnBranch\(input: \$input\)/);
    assert.match(request.query, /signature\s*\{\s*isValid\s*\}/);
    assert.notEqual(run({ GH_FAIL: "1" }).status, 0, "API failures must fail the step");
    assert.notEqual(
      run({ GH_PARTIAL_FAILURE: "1" }).status,
      0,
      "partial API response must not hide failure",
    );
    assert.notEqual(run({ GH_VALID: "false" }).status, 0, "unverified commits must fail the step");
    assert.equal(git("rev-parse", "HEAD"), head, "never fall back to a local unsigned commit");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("check the proposed bump and Mac signing before release-please can open a PR", () => {
  const { steps } = load(
    readFileSync(new URL(".github/workflows/release-please.yml", repoRoot), "utf8"),
  ).jobs["release-please"];
  const guard = steps.findIndex(
    (step) => step.run === "node .github/scripts/release-preflight.mjs",
  );
  assert.ok(guard >= 0 && guard < steps.findIndex((step) => step.id === "token"));
  assert.ok(guard < steps.findIndex((step) => step.id === "release"));
  assert.ok(!steps[guard].if && !steps[guard]["continue-on-error"]);
});

test("generated release inputs are checked before expensive verification and on redispatch", () => {
  const workflow = (name) =>
    load(readFileSync(new URL(".github/workflows/" + name + ".yml", repoRoot), "utf8")).jobs;
  const plan = workflow("ci").plan.steps;
  const deep = workflow("ci-deep").browser.steps;
  const resolve = workflow("release").resolve.steps;
  for (const [steps, boundary] of [
    [plan, "plan"],
    [deep, "modules"],
    [resolve, "identity"],
  ]) {
    const gate = steps.findIndex((step) =>
      step.run?.includes("node scripts/fork-release-config.mjs"),
    );
    assert.ok(gate >= 0 && gate < steps.findIndex((step) => step.id === boundary));
    assert.match(steps[gate].run, /release-preflight.mjs --signing-only/);
  }
  assert.equal(
    resolve.find((step) => step.with?.path === "release-tools").with.ref,
    "${{ github.workflow_sha }}",
  );
  assert.ok(workflow("release-please").dispatch.steps.at(-2).run.includes("--signing-only"));
});
