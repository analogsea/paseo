// macOS integration for the Nix updater: the /Applications/Paseo.app copy,
// LaunchServices registrations and Dock tiles.
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmod, lstat, mkdtemp, readFile, readdir, readlink, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const INSTALLED_APP = "/Applications/Paseo.app";
export const NIX_MANAGED_MARKER = join("Contents", "Resources", "paseo-nix-managed.json");
const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const STORE_OUTPUT = /^\/nix\/store\/[a-z0-9]{32}-paseo-desktop-[^/\s]+$/;

const CODESIGN = "/usr/bin/codesign";
const CHECK_TIMEOUT_MS = 120_000;

export const appBundle = (outputPath) => join(outputPath, "Applications", "Paseo.app");

function warn(what, error) {
  process.stderr.write(`${what}: ${error instanceof Error ? error.message : String(error)}\n`);
}

function run(command, args, { input, allowFailure = false, timeout } = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    timeout,
  });
  if (result.error) throw result.error;
  if (!allowFailure)
    assert.equal(
      result.status,
      0,
      `${basename(command)} ${args[0]} failed: ${result.stderr.trim()}`,
    );
  return result;
}

// Release builds since installed copies record their own store output in the
// sealed marker, so a copy outside /nix/store can still find its updater. Older
// releases have no outputPath and keep running from the store.
export function markerOutputPath(text) {
  try {
    const marker = JSON.parse(text);
    if (marker?.managedBy !== "nix") return { managed: false, outputPath: null };
    const outputPath =
      typeof marker.outputPath === "string" && STORE_OUTPUT.test(marker.outputPath)
        ? marker.outputPath
        : null;
    return { managed: true, outputPath };
  } catch {
    return { managed: false, outputPath: null };
  }
}

async function readMarker(bundle) {
  try {
    return markerOutputPath(await readFile(join(bundle, NIX_MANAGED_MARKER), "utf8"));
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error?.code)) return { managed: false, outputPath: null };
    throw error;
  }
}

/** Describes whatever sits at the install path without following it. */
export async function inspectInstalledApp(path) {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return { kind: "missing" };
    throw error;
  }
  if (stats.isSymbolicLink()) return { kind: "symlink", target: await readlink(path) };
  if (stats.isDirectory()) return { kind: "directory", ...(await readMarker(path)) };
  return { kind: "other" };
}

// The updater owns links into its profile or the store, and copies carrying the
// Nix marker. A plain Electron install or anything else stays untouched.
const OWNED_LINK =
  /(^\/nix\/store\/[a-z0-9]{32}-paseo-desktop-[^/]+|\/Paseo\/nix-update\/profile)\/Applications\/Paseo\.app\/?$/;

// Replace a current copy that lacks the release signature, so
// a copy installed by an older updater picks it up once nothing runs from it.
export function planAppInstall({
  installed,
  activeOutputPath,
  activeMarker,
  busy,
  resign = false,
}) {
  if (installed.kind === "directory" && installed.outputPath === activeOutputPath)
    return resign ? { action: busy ? "defer" : "install" } : { action: "current" };
  const owned =
    installed.kind === "missing" ||
    (installed.kind === "symlink" && OWNED_LINK.test(installed.target)) ||
    (installed.kind === "directory" && installed.managed);
  if (!owned) return { action: "skip", reason: `${INSTALLED_APP} is not managed by the updater` };
  if (activeMarker.outputPath !== activeOutputPath)
    return { action: "skip", reason: "the active release predates installed app copies" };
  if (busy) return { action: "defer" };
  return { action: "install" };
}

/**
 * Processes whose executable lives inside the bundle (`ps -axww -o pid=,command=`). A terminal
 * worker is left out: it outlives installs by design, runs its code from its own copy, and only
 * holds the mapped helper executable, which the rename-aside swap leaves intact.
 */
export function bundleProcesses(psOutput, bundle) {
  const prefix = `${bundle}/`;
  const blockers = [];
  for (const line of psOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match?.[2].startsWith(prefix) && !match[2].includes(" --paseo-terminal-worker"))
      blockers.push({ pid: Number(match[1]), command: match[2] });
  }
  return blockers;
}

const processesInBundle = (bundle) =>
  bundleProcesses(run("/bin/ps", ["-axww", "-o", "pid=,command="]).stdout, bundle);

export function describeBundleProcesses(blockers, namesOutput) {
  const paths = new Map();
  for (const line of namesOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (match) paths.set(Number(match[1]), match[2]);
  }
  return blockers
    .map(({ pid, command }) => {
      const path = paths.get(pid);
      // A process may have exited or changed executable since the blocker scan.
      const name =
        path && (command === path || command.startsWith(`${path} `))
          ? basename(path)
          : "executable unavailable";
      return `PID ${pid} (${name})`;
    })
    .join(", ");
}

const ditto = (source, destination) => run("/usr/bin/ditto", [source, destination]);

/** Check the resource seal, nested signatures, release identity and exact Nix marker. */
export async function verifyApp(bundle, source, signedApp) {
  const requirement = signedApp
    ? `identifier "sh.paseo.desktop" and certificate leaf = H"${signedApp.certificateSha1}"`
    : 'identifier "sh.paseo.desktop"';
  run(CODESIGN, ["--verify", "--deep", "--strict", `-R=${requirement}`, bundle], {
    timeout: CHECK_TIMEOUT_MS,
  });
  if (signedApp) {
    const { stdout, stderr } = run(CODESIGN, ["-d", "-r-", bundle], { timeout: CHECK_TIMEOUT_MS });
    assert.ok(
      (stdout + stderr).split("\n").includes(`designated => ${requirement}`),
      "Unexpected macOS designated requirement",
    );
  }
  assert.deepEqual(
    await readFile(join(bundle, NIX_MANAGED_MARKER)),
    await readFile(join(source, NIX_MANAGED_MARKER)),
    "Signed app has the wrong Nix output marker",
  );
}

export function validateSignedApp(app, version) {
  assert.equal(app.name, `paseo-${version}-macos-arm64-app.zip`);
  assert.match(app.sha256, /^[a-f0-9]{64}$/);
  assert.match(app.certificateSha1, /^[a-f0-9]{40}$/);
  assert.ok(Number.isSafeInteger(app.bytes) && app.bytes > 0);
}

async function archiveMatches(file, app) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size !== app.bytes) return false;
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    return digest.digest("hex") === app.sha256;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function archiveApp(file, app, download) {
  return {
    certificateSha1: app.certificateSha1,
    async extract(destination) {
      if (!(await archiveMatches(file, app))) {
        assert.ok(download, "Signed app archive digest or size mismatch");
        // The download checks both pins before atomically replacing the cache.
        await download();
      }
      run("/usr/bin/ditto", ["-x", "-k", file, destination], { timeout: CHECK_TIMEOUT_MS });
    },
  };
}

// Store files are read-only; the copy must stay deletable by the next update.
// Mode bits are not part of the code signature.
export async function makeWritable(path) {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (stats.isSymbolicLink()) return;
  if (!(stats.mode & 0o200)) await chmod(path, stats.mode | 0o200);
  if (stats.isDirectory())
    for (const name of await readdir(path)) await makeWritable(join(path, name));
}

/** Prepare and verify the candidate beside its destination before swapping. */
export async function installAppCopy(
  source,
  destination,
  { copy = ditto, verify = verifyApp, signedApp } = {},
) {
  const parent = dirname(destination);
  const prefix = `.${basename(destination)}.staging-`;
  for (const name of await readdir(parent))
    if (name.startsWith(prefix)) {
      await makeWritable(join(parent, name));
      await rm(join(parent, name), { recursive: true, force: true });
    }
  const work = await mkdtemp(join(parent, prefix));
  const staged = join(work, basename(destination));
  const aside = join(work, "previous");
  try {
    if (signedApp) await signedApp.extract(work);
    else await copy(source, staged);
    await makeWritable(staged);
    await verify(staged, source, signedApp);
    let moved = false;
    try {
      await rename(destination, aside);
      moved = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    try {
      await rename(staged, destination);
    } catch (error) {
      if (moved) await rename(aside, destination);
      throw error;
    }
  } finally {
    await makeWritable(work);
    await rm(work, { recursive: true, force: true });
  }
}

// macOS launches sh.paseo.desktop for notification clicks and `open -b` from the
// highest registered bundle version. Store bundles are registered whenever one
// is opened by path, and fork semver restarted below the legacy 0.11.0 builds,
// so every store bundle except the one the app should launch is unregistered.
export function staleLaunchServicesBundles(dump, keepBundle) {
  const pattern =
    /^path:\s+(\/nix\/store\/[a-z0-9]{32}-paseo-desktop-[^/\s]+\/Applications\/Paseo\.app) \(0x[0-9a-f]+\)$/gm;
  const stale = new Set();
  for (const [, bundle] of dump.matchAll(pattern)) if (bundle !== keepBundle) stale.add(bundle);
  return [...stale];
}

function syncLaunchServices(keepBundle) {
  try {
    run(LSREGISTER, ["-f", keepBundle]);
    for (const bundle of staleLaunchServicesBundles(run(LSREGISTER, ["-dump"]).stdout, keepBundle))
      run(LSREGISTER, ["-u", bundle]);
  } catch (error) {
    warn("Could not update LaunchServices registrations", error);
  }
}

// Minimal XML plist round-trip: `defaults export` emits plain elements without
// CDATA, so untouched nodes keep their exact bytes.
function parsePlistXml(xml) {
  const root = { open: "", children: [], close: "" };
  const stack = [root];
  for (const [token] of xml.matchAll(/<!--[\s\S]*?-->|<[?!][^>]*>|<[^>]+>|[^<]+/g)) {
    const top = stack.at(-1);
    const tag = /^<\/?([A-Za-z][\w-]*)/.exec(token)?.[1];
    if (!tag) top.children.push(token);
    else if (token.startsWith("</")) {
      assert.equal(top.tag, tag, "Unbalanced Dock preferences");
      top.close = token;
      stack.pop();
    } else {
      const node = { tag, open: token, children: [], close: "" };
      top.children.push(node);
      if (!token.endsWith("/>")) stack.push(node);
    }
  }
  assert.equal(stack.length, 1, "Unterminated Dock preferences");
  return root;
}

const serialize = (node) =>
  typeof node === "string" ? node : node.open + node.children.map(serialize).join("") + node.close;
const elements = (node) => node.children.filter((child) => typeof child !== "string");
const text = (node) => node.children.filter((child) => typeof child === "string").join("");

function dictEntry(dict, key) {
  if (dict?.tag !== "dict") return null;
  const items = elements(dict);
  for (let index = 0; index < items.length - 1; index += 2)
    if (items[index].tag === "key" && text(items[index]) === key) return items[index + 1];
  return null;
}

// Drops a node with the whitespace that precedes it so the output stays indented.
function removeNode(parent, node) {
  const index = parent.children.indexOf(node);
  const start = typeof parent.children[index - 1] === "string" ? index - 1 : index;
  parent.children.splice(start, index - start + 1);
}

export const INSTALLED_APP_URL = `file://${INSTALLED_APP}/`;
const MANAGED_TILE_URL =
  /^file:\/\/(\/nix\/store\/[a-z0-9]{32}-paseo-desktop-[^/]+|\/.*\/Paseo\/nix-update\/profile)\/Applications\/Paseo\.app\/?$/;

/**
 * Points Dock tiles pinned to a store or profile bundle at the installed copy
 * and keeps one Paseo tile, in the position of the first.
 */
export function rewriteDockPlist(xml) {
  const root = parsePlistXml(xml);
  const top = elements(elements(root).find((node) => node.tag === "plist") ?? { children: [] })[0];
  const apps = dictEntry(top, "persistent-apps");
  if (apps?.tag !== "array") return { xml, changed: false };
  let kept = null;
  let changed = false;
  for (const tile of elements(apps)) {
    const data = dictEntry(tile, "tile-data");
    const url = dictEntry(dictEntry(data, "file-data"), "_CFURLString");
    const value = url?.tag === "string" ? text(url) : null;
    const managed = value !== null && MANAGED_TILE_URL.test(value);
    if (!managed && value !== INSTALLED_APP_URL) continue;
    if (kept) {
      removeNode(apps, tile);
      changed = true;
      continue;
    }
    kept = tile;
    if (!managed) continue;
    url.children = [INSTALLED_APP_URL];
    // The bookmark still resolves to the store bundle and wins over the URL.
    const book = dictEntry(data, "book");
    if (book) {
      const key = elements(data)[elements(data).indexOf(book) - 1];
      removeNode(data, book);
      removeNode(data, key);
    }
    changed = true;
  }
  return { xml: changed ? serialize(root) : xml, changed };
}

const dockAdapters = {
  exportDock: () => run("/usr/bin/defaults", ["export", "com.apple.dock", "-"]).stdout,
  importDock: (xml) => run("/usr/bin/defaults", ["import", "com.apple.dock", "-"], { input: xml }),
  restartDock: () => run("/usr/bin/killall", ["Dock"]),
};

/** One-time migration of store-pinned Dock tiles; reports whether it changed anything. */
export function migrateDockTiles(adapters = dockAdapters) {
  try {
    const { xml, changed } = rewriteDockPlist(adapters.exportDock());
    if (!changed) return false;
    adapters.importDock(xml);
    adapters.restartDock();
    return true;
  } catch (error) {
    warn("Could not update Dock tiles", error);
    return false;
  }
}

/**
 * Makes /Applications/Paseo.app the active release, keeps LaunchServices on the
 * bundle the app launches from, and repoints the Dock at it. Returns the bundle
 * to open.
 */
export async function syncDesktopApp(activeOutputPath, { waitForQuitMs = 0, signedApp } = {}) {
  const active = appBundle(activeOutputPath);
  let launch = active;
  let keep = active;
  const activeMarker = await readMarker(active);
  let resign = false;
  if (signedApp && (await inspectInstalledApp(INSTALLED_APP)).outputPath === activeOutputPath) {
    try {
      await verifyApp(INSTALLED_APP, active, signedApp);
    } catch {
      resign = true;
    }
  }
  const plan = async (busy) =>
    planAppInstall({
      installed: await inspectInstalledApp(INSTALLED_APP),
      activeOutputPath,
      activeMarker,
      busy,
      resign,
    });
  let decision = await plan(false);
  if (decision.action === "install") {
    const deadline = Date.now() + waitForQuitMs;
    let blockers = processesInBundle(INSTALLED_APP);
    while (blockers.length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      blockers = processesInBundle(INSTALLED_APP);
    }
    decision = await plan(blockers.length > 0);
    if (decision.action === "defer") {
      // Keep command arguments in the selector only. Darwin's comm keeps spaces in the executable path.
      const pids = blockers.map(({ pid }) => pid).join(",");
      const names = spawnSync("/bin/ps", ["-ww", "-p", pids, "-o", "pid=,comm="], {
        encoding: "utf8",
      }).stdout;
      decision.reason = `Paseo is running from ${INSTALLED_APP}: ${describeBundleProcesses(blockers, names ?? "")}`;
    }
  }
  if (decision.action === "install") {
    await installAppCopy(active, INSTALLED_APP, { signedApp });
    resign = false;
    decision = await plan(false);
  }
  if (decision.reason)
    process.stderr.write(`Left ${INSTALLED_APP} unchanged: ${decision.reason}.\n`);
  // A deferred copy is still the app the user runs; the restart replaces it.
  if (decision.action === "current" || decision.action === "defer") {
    keep = INSTALLED_APP;
    migrateDockTiles();
  }
  if (decision.action === "current") launch = INSTALLED_APP;
  if (signedApp && decision.action === "skip") throw new Error(decision.reason);
  if (signedApp && decision.action === "defer") launch = null;
  syncLaunchServices(keep);
  return launch;
}

/** Waits for a process to exit; returns false on timeout. */
export async function waitForExit(pid, timeoutMs, isAlive = processAlive) {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

// Launch as the Dock would. An agent often runs the updater, and whatever the app
// inherits reaches every daemon it starts, including paths into releases that are
// later removed. `env -i open` lets launchd supply the session environment; a direct exec
// needs the session basics passed along.
const SESSION_ENV = [
  "HOME",
  "LOGNAME",
  "SHELL",
  "SSH_AUTH_SOCK",
  "TMPDIR",
  "USER",
  "__CF_USER_TEXT_ENCODING",
];

export function desktopLaunch(bundle, env = process.env) {
  if (bundle === INSTALLED_APP)
    return { command: "/usr/bin/env", args: ["-i", "/usr/bin/open", bundle] };
  const session = SESSION_ENV.filter((name) => env[name] !== undefined);
  return {
    command: join(bundle, "Contents", "MacOS", "Paseo"),
    args: [],
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      ...Object.fromEntries(session.map((name) => [name, env[name]])),
    },
  };
}

/** Opens the installed copy, or execs the store executable when no copy matches. */
export function launchDesktopApp(bundle) {
  const { command, args, env } = desktopLaunch(bundle);
  if (bundle === INSTALLED_APP) run(command, args);
  else spawn(command, args, { detached: true, stdio: "ignore", env }).unref();
}

// A detached restart helper has no terminal. Leave the detail in the updater
// log and tell the user how to retry without launching an unverified app.
export function notifyRestartFailure() {
  run(
    "/usr/bin/osascript",
    [
      "-e",
      'display notification "Open the active profile updater and run install-app again. Details are in Paseo/nix-update/restart-error.log under Application Support." with title "Paseo could not restart"',
    ],
    { allowFailure: true, timeout: 5000 },
  );
}
