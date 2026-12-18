import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { inspectForkRelease } from "../../scripts/fork-release-config.mjs";
import policy from "./release-mac-signing-policy.cjs";
import expectedBundles from "../../packages/desktop/e2e/darwin-signing-requirements.cjs";

const read = (file) => readFileSync(new URL("../../" + file, import.meta.url), "utf8");

// Model the Node updater and the configured bracket-only JSON paths in memory.
// A different valid version makes omissions visible even before a PR exists.
export async function rehearseBump(config = JSON.parse(read("release-please-config.json"))) {
  const before = await inspectForkRelease(read);
  const version = before.config.version === "0.1.0" ? "0.2.0" : "0.1.0";
  const files = new Map();
  function load(file) {
    if (!files.has(file)) files.set(file, JSON.parse(read(file)));
    return files.get(file);
  }
  const release = config.packages["."];
  assert.equal(release["release-type"], "node");
  load("package.json").version = version;
  load("package-lock.json").version = version;
  const allowed = new Set([
    ".github/fork-release.json",
    "package-lock.json",
    "package.json",
    ...before.workspaces.map((dir) => dir + "/package.json"),
  ]);
  for (const { type, path, jsonpath } of release["extra-files"]) {
    assert.equal(type, "json");
    assert.ok(allowed.has(path), path);
    const keys = Array.from(jsonpath.matchAll(/\["([^"]*)"\]/g), (m) => m[1]);
    assert.equal("$" + keys.map((key) => "[" + JSON.stringify(key) + "]").join(""), jsonpath);
    let obj = load(path);
    for (const key of keys.slice(0, -1)) {
      assert.ok(Object.hasOwn(obj, key), jsonpath);
      obj = obj[key];
    }
    const key = keys.at(-1);
    assert.ok(Object.hasOwn(obj, key), jsonpath);
    assert.equal(obj[key], before.config.version, path + " " + jsonpath);
    obj[key] = version;
  }
  const generated = await inspectForkRelease((file) =>
    files.has(file) ? JSON.stringify(files.get(file)) : read(file),
  );
  assert.equal(generated.config.version, version);
}

export function checkSigning(sign = policy.signPersonalRuntimeBundles) {
  assert.match(
    read(".github/scripts/release-sign-macos.sh"),
    /^node "\$policy" sign "\$pin" "\$app" "\$keychain" "\$work"$/m,
  );
  // The signer reports canonical bundle paths, including under macOS's symlinked TMPDIR.
  const work = mkdtempSync(join(realpathSync(tmpdir()), "sign-preview-"));
  try {
    const appPath = join(work, "Paseo.app");
    const bundles = expectedBundles(appPath, true);
    for (const { bundlePath } of bundles) mkdirSync(bundlePath, { recursive: true });
    const pending = new Map(
      bundles.map(({ bundlePath, expectedKeys }) => [bundlePath, expectedKeys]),
    );
    const added = new Map();
    const pin = policy.personalCertificateSha1();
    sign({
      appPath,
      pin,
      keychain: "preview",
      work,
      invoke(command, args) {
        if (command === "/usr/libexec/PlistBuddy") {
          assert.equal(args[0], "-c");
          added.set(args[2], args[1].match(/^Add :([^ ]+) bool true$/)[1]);
          return;
        }
        assert.equal(command, "/usr/bin/codesign");
        const bundle = args.at(-1);
        assert.equal(args[args.indexOf("--options") + 1], "runtime", "Missing Hardened Runtime");
        assert.equal(args[args.indexOf("--sign") + 1], pin);
        const plist = args[args.indexOf("--entitlements") + 1];
        const content = readFileSync(plist, "utf8");
        const keys = Array.from(
          content.matchAll(/<key>([^<]+)<\/key>\s*<true\s*\/>/g),
          (m) => m[1],
        );
        assert.equal(keys.length, content.split("<key>").length - 1);
        if (added.has(plist)) keys.push(added.get(plist));
        assert.deepEqual(
          keys.sort(),
          pending.get(bundle),
          "Signing entitlements differ for " + bundle,
        );
        pending.delete(bundle);
      },
    });
    assert.equal(pending.size, 0, "Missing runtime bundle");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== "--signing-only") await rehearseBump();
  checkSigning();
}
