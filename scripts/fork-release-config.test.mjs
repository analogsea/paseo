import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  inspectForkRelease,
  assertForkReleasePreserved,
  FORK_CONFIG_PATH,
} from "./fork-release-config.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFile(`${root}${file}`, "utf8");

test("authoritative fork metadata matches every workspace, internal dependency and lock entry", async () => {
  const before = await inspectForkRelease(read);
  for (const file of [
    FORK_CONFIG_PATH,
    "package.json",
    "packages/client/package.json",
    "package-lock.json",
  ]) {
    const value = JSON.parse(await read(file));
    value.version = `${before.config.version}-mismatch`;
    await assert.rejects(
      inspectForkRelease((name) => (name === file ? JSON.stringify(value) : read(name))),
    );
  }
  const brokenLock = JSON.parse(await read("package-lock.json"));
  brokenLock.packages["node_modules/@getpaseo/client"].resolved = "packages/server";
  await assert.rejects(
    inspectForkRelease((name) =>
      name === "package-lock.json" ? JSON.stringify(brokenLock) : read(name),
    ),
  );
  const after = structuredClone(before);
  after.config.upstreamBase = "a".repeat(40);
  assertForkReleasePreserved(before, after, after.config.upstreamBase);
  assert.throws(() => assertForkReleasePreserved(before, after));
  after.changelog += "upstream replacement";
  assert.throws(() => assertForkReleasePreserved(before, after, after.config.upstreamBase));
});

test("release-please updates each lockstep workspace version and lock entry", async () => {
  const { workspaces } = await inspectForkRelease(read);
  const config = JSON.parse(await read("release-please-config.json"));
  const release = config.packages["."];
  // The Node updater owns the root manifest and top-level lockfile version.
  assert.equal(release["release-type"], "node");
  const extraFiles = release["extra-files"];
  const assertUpdatesVersion = (path, jsonpath) => {
    const updates = extraFiles.filter(
      (file) => file.type === "json" && file.path === path && file.jsonpath === jsonpath,
    );
    assert.equal(updates.length, 1, `Expected one release-please updater for ${path} ${jsonpath}`);
  };

  assertUpdatesVersion(FORK_CONFIG_PATH, '$["version"]');
  for (const directory of workspaces) {
    assertUpdatesVersion(`${directory}/package.json`, '$["version"]');
  }
  for (const directory of ["", ...workspaces]) {
    assertUpdatesVersion(
      "package-lock.json",
      `$["packages"][${JSON.stringify(directory)}]["version"]`,
    );
  }
});

test("only the pinned Markdown migration can add its private lockstep workspace", async () => {
  const upstream = "518e58cd639f01f63da35544bce3eff5123b10ee";
  const directory = "packages/react-native-enriched-markdown";
  const name = "react-native-enriched-markdown";
  const config = JSON.parse(await read(FORK_CONFIG_PATH));
  config.upstreamBase = "0273b6b614bac623168d03e7f89f9e161274b468";
  const rootManifest = { name: "paseo", version: config.version, workspaces: [] };
  const lock = { version: config.version, packages: { "": rootManifest } };
  const manifest = { name, version: config.version, private: true };
  const files = new Map([
    [FORK_CONFIG_PATH, config],
    ["package.json", rootManifest],
    ["package-lock.json", lock],
    [`${directory}/package.json`, manifest],
  ]);
  const readFixture = (path) => (files.has(path) ? JSON.stringify(files.get(path)) : read(path));
  const before = await inspectForkRelease(readFixture);
  rootManifest.workspaces.push(directory);
  lock.packages[directory] = { name, version: manifest.version };
  lock.packages[`node_modules/${name}`] = { resolved: directory, link: true };
  const after = await inspectForkRelease(readFixture);

  assert.throws(() => assertForkReleasePreserved(before, after), /workspace membership/);
  const migration = { migrationTarget: upstream };
  assertForkReleasePreserved(before, after, before.config.upstreamBase, migration);
  const promoted = { ...after, config: { ...after.config, upstreamBase: upstream } };
  assertForkReleasePreserved(before, promoted, upstream);
  assertForkReleasePreserved(promoted, promoted);
  assert.throws(
    () => assertForkReleasePreserved(after, before, before.config.upstreamBase, migration),
    /workspace membership/,
  );
  const otherConfig = { ...before.config, upstreamBase: "a".repeat(40) };
  assert.throws(
    () =>
      assertForkReleasePreserved(
        { ...before, config: otherConfig },
        { ...after, config: otherConfig },
        otherConfig.upstreamBase,
        migration,
      ),
    /workspace membership/,
  );
  const extra = { ...after, workspaces: [...after.workspaces, "packages/extra"] };
  assert.throws(
    () => assertForkReleasePreserved(before, extra, before.config.upstreamBase, migration),
    /workspace membership/,
  );

  manifest.private = false;
  await assert.rejects(
    inspectForkRelease(readFixture),
    /Vendored Markdown workspace must stay private/,
  );
  manifest.private = true;
  manifest.name = "different-markdown";
  await assert.rejects(inspectForkRelease(readFixture));
  manifest.name = name;
  manifest.version = "0.18.0";
  await assert.rejects(inspectForkRelease(readFixture), /version differs from fork version/);
});

test("only the pinned workflow migration appends the single workflows workspace", async () => {
  const current = await inspectForkRelease(read);
  const base = "518e58cd639f01f63da35544bce3eff5123b10ee";
  const before = {
    ...current,
    config: { ...current.config, upstreamBase: base },
    workspaces: current.workspaces.filter((directory) => directory !== "packages/workflows"),
  };
  const target = "f65f2670bf0a906601958828715d15746fc71492";
  const migration = { migrationTarget: target };
  const after = { ...before, workspaces: [...before.workspaces, "packages/workflows"] };
  assertForkReleasePreserved(before, after, base, migration);
  assert.throws(() => assertForkReleasePreserved(before, after), /workspace membership/);
  const promoted = { ...after, config: { ...after.config, upstreamBase: target } };
  assertForkReleasePreserved(before, promoted, target);
  for (const workspaces of [
    ["packages/workflows", ...before.workspaces],
    [...before.workspaces, "packages/unrelated", "packages/workflows"],
    [...before.workspaces, "packages/workflows", "packages/workflows"],
  ]) {
    assert.throws(
      () => assertForkReleasePreserved(before, { ...after, workspaces }, base, migration),
      /workspace membership/,
    );
  }
});

test("release preflight catches stale workspace bumps before opening a PR", async () => {
  const { rehearseBump } = await import("../.github/scripts/release-preflight.mjs");
  await rehearseBump();
  for (const path of ["packages/workflows/package.json", "package-lock.json"]) {
    const config = JSON.parse(await read("release-please-config.json"));
    const pkg = config.packages["."];
    pkg["extra-files"] = pkg["extra-files"].filter(
      (file) =>
        file.path !== path ||
        (path === "package-lock.json" && !file.jsonpath.includes("packages/workflows")),
    );
    await assert.rejects(rehearseBump(config), /workflows .*version differs/);
  }
});

test("compare actual signing arguments against the smoke requirements", async () => {
  const { checkSigning } = await import("../.github/scripts/release-preflight.mjs");
  const policy = (await import("../.github/scripts/release-mac-signing-policy.cjs")).default;
  checkSigning();
  for (const missing of ["runtime", "library"]) {
    assert.throws(
      () =>
        checkSigning((options) =>
          policy.signPersonalRuntimeBundles({
            ...options,
            invoke(command, args) {
              if (missing === "library" && command.endsWith("/PlistBuddy")) return;
              options.invoke(
                command,
                missing === "runtime" ? args.toSpliced(args.indexOf("runtime"), 1) : args,
              );
            },
          }),
        ),
      /Hardened Runtime|Signing entitlements differ/,
    );
  }
});

test("production preflight binds the frozen signer to the verification key", async () => {
  const { checkSigningPin } = await import("../.github/scripts/rebase-preflight.mjs");
  const { VERIFICATION_KEY } = await import("../.github/scripts/rebase-verify.mjs");
  const source = await read(".github/scripts/rebase-dev.mjs");
  checkSigningPin(source, VERIFICATION_KEY);
  assert.throws(() => checkSigningPin(source, VERIFICATION_KEY + "x"), /differs/);
  assert.throws(() => checkSigningPin("", VERIFICATION_KEY), /single frozen/);
});
