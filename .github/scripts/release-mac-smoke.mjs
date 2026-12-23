// Clean-import smoke for the macOS release closure, run by release.yml before
// publishing. It stages the release the way the in-app updater does, with only
// the release key trusted and substituters disabled:
//   1. installs the newest earlier release through the full-tar path
//      (downloadAsset, client tar extractor);
//   2. stages this release through the partial path (prepareIndexedCache over
//      the local index, delta and tar), which must need only the desktop delta;
//   3. checks the full tar still verifies for clients that never read the index;
// then checks the bundle signature, the bundled CLI and updater, and launches
// the packaged app once. The launch's builtin-plugin check
// imports the client and server builds; they come from the closure's own app.asar,
// so the smoke steps install only harness dependencies and build nothing.
// Usage: node release-mac-smoke.mjs <directory with tar, closure json, index and deltas>
// Env: VERSION, SOURCE_SHA, OUTPUT_PATH, PUBLISH, GITHUB_REPOSITORY, GH_TOKEN,
// PASEO_DESKTOP_SMOKE_ARTIFACT_DIR, RUNNER_TEMP.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import {
  archiveApp,
  installAppCopy,
  validateSignedApp,
} from "../../scripts/paseo-nix-update-macos.mjs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseNarinfo, prepareIndexedCache } from "../../scripts/paseo-nix-update-delta.mjs";
import { assertFreeSpace, downloadAsset } from "../../scripts/paseo-nix-update-legacy.mjs";
import {
  extractNixCacheTar,
  verifiedReleaseForTag,
  localCacheCopyArgs,
  localCacheCopySignaturesArgs,
  macArtifact,
  NIX_RELEASE_PUBLIC_KEY,
  releaseDownloadUrl,
  validateNixArtifactClosure,
} from "../../scripts/paseo-nix-update.mjs";
import {
  deltaBaseTags,
  listReleases,
  macDeltaProfile,
  MAC_DELTA_TRANSITION_BASE,
  MAC_DELTA_TRANSITION_TARGET,
} from "./release-mac-index.mjs";
import { releaseAssets } from "./release-assets.mjs";
import signingPolicy from "./release-mac-signing-policy.cjs";

const trustOnlyRelease = [
  "--option",
  "builders",
  "",
  "--option",
  "substituters",
  "",
  "--option",
  "require-sigs",
  "true",
  "--option",
  "trusted-public-keys",
  NIX_RELEASE_PUBLIC_KEY,
];
const root = fileURLToPath(new URL("../../", import.meta.url));
const PACKAGE_PROBE_TIMEOUT_MS = 10_000;
const run = (command, args, timeout = 600_000) =>
  execFileSync(command, args, { encoding: "utf8", timeout, maxBuffer: 64 * 1024 ** 2 });

// The release is not on GitHub before publish, so the partial path reads the
// local assets: a Range request gets an exact 206, anything else the whole file.
export function localReleaseFetch(directory) {
  let served = 0;
  async function fetchImpl(name, headers = {}) {
    assert.match(name, /^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Unexpected local asset name");
    const file = join(directory, name);
    const { size } = await stat(file);
    const range = /^bytes=([0-9]+)-([0-9]+)$/.exec(headers.Range ?? "");
    if (!range) {
      served += size;
      return new Response(Readable.toWeb(createReadStream(file)), { status: 200 });
    }
    const [start, end] = [Number(range[1]), Number(range[2])];
    assert.ok(start <= end && end < size, `Unsatisfiable range ${headers.Range}`);
    served += end - start + 1;
    return new Response(Readable.toWeb(createReadStream(file, { start, end })), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${size}` },
    });
  }
  return { fetchImpl, served: () => served };
}

/**
 * Checks that an install of the previous release stages this one with the
 * desktop path from its delta; any other missing path must come from a tar
 * range, which exercises that path on real Nix too. Without the delta a dry
 * run fails. A publish can use the partial-path cache without the delta
 * unless this version pair has a dedicated compression profile or the
 * transition target could not establish its baseline.
 */
export function checkDeltaPlan({
  index,
  plan,
  outputPath,
  base,
  version,
  desktopFileSize,
  served,
  tarBytes,
  publish,
  warn,
  log = console.log,
}) {
  const basePath = base?.path;
  const profile = macDeltaProfile(base?.version, version);
  const listed = index.deltas.some(
    (delta) => delta.fromPath === basePath && delta.toPath === outputPath,
  );
  if (!basePath || !listed) {
    const message = `The update index has no delta from ${basePath ?? "an earlier release"}`;
    if (!publish || profile || (!basePath && version === MAC_DELTA_TRANSITION_TARGET)) {
      throw new Error(message);
    }
    warn(message);
    return false;
  }
  const desktop = plan.filter((step) => step.entry.path === outputPath);
  assert.ok(
    desktop.length === 1 && desktop[0].delta?.fromPath === basePath,
    "The desktop path should come from the previous release's delta",
  );
  const { bytes } = desktop[0].delta;
  assert.ok(
    profile ? bytes <= profile.maxBytes && bytes < desktopFileSize : bytes < desktopFileSize * 0.1,
    `The desktop delta is ${bytes} bytes against a ${desktopFileSize}-byte compressed NAR (${
      profile
        ? `limit: ${profile.maxBytes} bytes, and smaller than the compressed NAR`
        : "limit: below 10%"
    })`,
  );
  for (const step of plan) {
    if (step === desktop[0]) continue;
    assert.ok(step.narinfo && !step.delta, `${step.entry.path} should come from a tar range`);
    log(`${step.entry.path}: tar range of ${step.narinfo.fileSize} bytes`);
  }
  assert.ok(served < tarBytes, `Partial staging served ${served} of ${tarBytes} bytes`);
  return true;
}

/** The zstd directory makeWrapper --prefix put on the updater's PATH. */
export function wrapperZstdDir(wrapper) {
  const match = /\/nix\/store\/[0-9a-z]{32}-zstd-[^/'":\s]+\/bin/.exec(wrapper);
  assert.ok(match, "The updater wrapper puts no zstd on PATH");
  return match[0];
}

// Keep the measured transition pair independent of later changes to the release list.
export async function smokeBaselineTag(
  version,
  releases = () => listReleases(process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN),
) {
  if (version === MAC_DELTA_TRANSITION_TARGET) {
    return `paseo-v${MAC_DELTA_TRANSITION_BASE}`;
  }
  const [previous] = deltaBaseTags(await releases(), version);
  assert.ok(previous, "There is no earlier stable release");
  return previous.tag;
}

// Install the signed baseline through the updater's full path.
async function seedPreviousRelease(scratch, version, releases) {
  const tag = await smokeBaselineTag(version, releases);
  const { manifest } = await verifiedReleaseForTag(tag);
  const artifact = macArtifact(manifest);
  const file = join(scratch, artifact.name);
  await downloadAsset(
    {
      name: artifact.name,
      url: releaseDownloadUrl(tag, artifact.name),
      size: artifact.bytes,
    },
    file,
    {
      expectedBytes: artifact.bytes,
      expectedSha256: artifact.sha256,
      maxBytes: artifact.bytes,
      signal: AbortSignal.timeout(600_000),
    },
  );
  const cache = join(scratch, "previous-cache");
  await extractNixCacheTar(file, cache);
  run("nix", localCacheCopyArgs(cache, artifact.outputPath));
  run("nix", localCacheCopySignaturesArgs(cache, artifact.outputPath));
  await rm(file);
  await rm(cache, { recursive: true, force: true });
  console.log(`Installed ${tag} (${artifact.outputPath}) from its full tar`);
  return { path: artifact.outputPath, version: manifest.version };
}

/** Steps 1-3 of the header; leaves this release imported into the store. */
export async function stageThroughIndex({
  directory,
  scratch,
  version,
  outputPath,
  closure,
  publish,
  releases,
}) {
  const warn = (message) => console.log(`::warning::${message}`);
  let base = null;
  try {
    base = await seedPreviousRelease(scratch, version, releases);
  } catch (error) {
    if (!publish || version === MAC_DELTA_TRANSITION_TARGET) throw error;
    warn(`Could not install the previous release: ${error.message}`);
  }
  const names = releaseAssets(version);
  const tar = join(directory, names.macArchive);
  const hash = createHash("sha256");
  await pipeline(createReadStream(tar), hash);
  const artifact = {
    name: names.macArchive,
    bytes: (await stat(tar)).size,
    sha256: hash.digest("hex"),
  };
  const local = localReleaseFetch(directory);
  const indexed = join(scratch, "indexed");
  await mkdir(indexed);
  // An installed client decodes with its current release's zstd. With no
  // verified baseline, stage only tar ranges without running any decoder.
  let zstdExecutable = null;
  if (base) {
    assertReleaseSignatures([base.path]);
    const wrapper = await readFile(join(base.path, "bin/paseo-nix-update"), "utf8");
    zstdExecutable = join(wrapperZstdDir(wrapper), "zstd");
    console.log(`Baseline decoder: ${run(zstdExecutable, ["--version"]).trim()}`);
  }
  const { cache, plan, transferred } = await prepareIndexedCache({
    tag: "unpublished",
    artifact,
    closure,
    directory: indexed,
    downloadUrl: (_tag, name) => name,
    fetchBytes: (name) => readFile(join(directory, name)),
    freeSpace: (transferBytes, importBytes) => assertFreeSpace(transferBytes, importBytes, scratch),
    fetchImpl: local.fetchImpl,
    zstdExecutable,
  });
  // The updater reads the index through fetchBytes, outside the shim.
  const indexBytes = await readFile(join(directory, names.macIndex));
  const index = JSON.parse(indexBytes.toString("utf8"));
  const served = local.served() + indexBytes.length;
  console.log(
    `Partial staging: ${served} bytes served (${transferred} counted by the updater) of a ${artifact.bytes}-byte tar; plan ${plan
      .map((step) => `${step.entry.path} via ${step.delta ? step.delta.asset : "tar range"}`)
      .join(", ")}`,
  );
  const desktopFileSize = index.narinfos
    .map(parseNarinfo)
    .find((info) => info.storePath === outputPath).fileSize;
  checkDeltaPlan({
    index,
    plan,
    outputPath,
    base,
    version,
    desktopFileSize,
    served,
    tarBytes: artifact.bytes,
    publish,
    warn,
  });
  run("nix", localCacheCopyArgs(cache, outputPath));
  run("nix", localCacheCopySignaturesArgs(cache, outputPath));
  await rm(indexed, { recursive: true, force: true });

  // Clients that never read the index import the full tar: it must verify too.
  const full = join(scratch, "full-cache");
  await extractNixCacheTar(tar, full);
  run("nix", [
    "store",
    "verify",
    "--store",
    `file://${full}`,
    "--recursive",
    "--sigs-needed",
    "1",
    ...trustOnlyRelease,
    outputPath,
  ]);
  await rm(full, { recursive: true, force: true });
  console.log("The full tar verifies with only the release key");
}

// The bundle must keep the signature the build applied through NAR packing and
// substitution; macOS refuses notifications from a bundle signed as Electron.
function assertPaseoSignature(app) {
  const codesign = (args) => {
    const result = spawnSync("/usr/bin/codesign", [...args, app], { encoding: "utf8" });
    assert.equal(result.status, 0, `codesign ${args[0]} failed: ${result.stderr}`);
    return result.stderr;
  };
  codesign(["--verify", "--deep", "--strict"]);
  assert.match(codesign(["--display", "--verbose=2"]), /^Identifier=sh\.paseo\.desktop$/m);
}

// Links the client and server builds packed in app.asar to where
// packaged-app-smoke.js imports them from the checkout.
export async function linkClosureBuilds(app, repoRoot, scratch) {
  const { extractAll } = await import("@electron/asar");
  const archive = join(app, "Contents/Resources/app.asar");
  const extracted = join(scratch, "app");
  const links = [
    [
      join(extracted, "node_modules/@getpaseo/client"),
      join(repoRoot, "node_modules/@getpaseo/client"),
    ],
    [join(extracted, "node_modules/@getpaseo/server/dist"), join(repoRoot, "packages/server/dist")],
  ];
  // A clean checkout has neither; never replace a developer's builds.
  for (const [, link] of links) {
    assert.throws(() => lstatSync(link), { code: "ENOENT" }, `${link} already exists`);
  }
  try {
    extractAll(archive, extracted);
  } catch (error) {
    // The asar header still lists unpacked prebuilds the closure omits (other
    // platforms' node-pty, the agent SDK binary); only those may be missing.
    // asar joins each collected error's stack with blank lines after this header.
    const [head, ...failures] = String(error.message).split("\n\n");
    const expected = `Error: ENOENT: no such file or directory, open '${archive}.unpacked/`;
    if (
      head !== "Unable to extract some files:" ||
      !failures.length ||
      failures.some((stack) => !stack.startsWith(expected))
    ) {
      throw error;
    }
    console.log(
      `Extracted app.asar; ${failures.length} listed unpacked files are not in the closure`,
    );
  }
  for (const file of [
    "node_modules/@getpaseo/client/dist/daemon-client.js",
    "node_modules/@getpaseo/server/dist/server/server/plugins/builtin/index.js",
  ]) {
    assert.ok(existsSync(join(extracted, file)), `app.asar has no ${file}`);
  }
  for (const [target, link] of links) {
    await mkdir(dirname(link), { recursive: true });
    await symlink(target, link, "dir");
  }
  return links;
}

function assertReleaseSignatures(outputPaths) {
  // A daemon that ignores client trust options would fall back to its own keys,
  // so first prove the options bind: another key must not verify the closure.
  const verify = (trusted) =>
    spawnSync(
      "nix",
      [
        "store",
        "verify",
        "--recursive",
        "--sigs-needed",
        "1",
        ...trustOnlyRelease.slice(0, -1),
        trusted,
        ...outputPaths,
      ],
      { encoding: "utf8", timeout: 600_000 },
    );
  const secret = run("nix", ["key", "generate-secret", "--key-name", "paseo-negative-control"]);
  const other = execFileSync("nix", ["key", "convert-secret-to-public"], {
    input: secret,
    encoding: "utf8",
  }).trim();
  const control = verify(other);
  assert.notEqual(control.status, 0, "The closure verified under an unrelated key");
  assert.match(control.stderr, /lacks a signature|untrusted|signature/i, control.stderr);
  const real = verify(NIX_RELEASE_PUBLIC_KEY);
  assert.equal(real.status, 0, `Release key verification failed: ${real.stderr}`);
  for (const result of [control, real])
    assert.doesNotMatch(result.stderr, /ignoring the client-specified setting/);
}

export function readReleaseKeyOnlyClosure(outputPaths) {
  assertReleaseSignatures(outputPaths);
  return Object.entries(
    JSON.parse(
      run("nix", ["path-info", "--json", "--recursive", ...trustOnlyRelease, ...outputPaths]),
    ),
  )
    .map(([path, info]) => ({ path, narHash: info.narHash, narSize: info.narSize }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Verify release-key trust and that the imported closure matches the manifest. */
export function assertReleaseKeyOnly(outputPaths, closure) {
  const imported = readReleaseKeyOnlyClosure(outputPaths);
  assert.deepEqual(imported, closure, "Imported closure differs from its manifest");
  console.log(`Imported ${imported.length} signed store paths with only the release key`);
}

// Nix can collect the output but leave a dependency rooted. The updater would
// reuse that path instead of exercising the downloaded release.
export function assertCleanImport(closure, initialPaths, currentPaths) {
  const initial = new Set(initialPaths);
  const current = new Set(currentPaths);
  for (const { path } of closure) {
    assert.ok(
      initial.has(path) || !current.has(path),
      `Build path survived garbage collection: ${path}`,
    );
  }
}

async function main() {
  const [directory] = process.argv.slice(2);
  const {
    VERSION: version,
    SOURCE_SHA: sourceSha,
    OUTPUT_PATH: outputPath,
    GITHUB_REPOSITORY: repository,
    GH_TOKEN: githubToken,
  } = process.env;
  // Only the HTTPS release listing needs this credential. Child processes do not inherit it.
  delete process.env.GH_TOKEN;
  assert.equal(process.platform, "darwin");
  const closureBytes = await readFile(join(directory, releaseAssets(version).macClosure));
  const closure = validateNixArtifactClosure(
    closureBytes,
    {
      system: "aarch64-darwin",
      outputPath,
      closureManifest: {
        bytes: closureBytes.length,
        sha256: createHash("sha256").update(closureBytes).digest("hex"),
      },
    },
    { sourceSha, version },
  );
  assert.ok(!existsSync(outputPath), "Release output already present before import");
  const initial = await readFile(join(process.env.RUNNER_TEMP, "pre-build-store"), "utf8");
  assertCleanImport(
    closure.closure,
    initial.split("\n"),
    run("nix", ["path-info", "--all"]).split("\n"),
  );

  const scratch = await mkdtemp(join(process.env.RUNNER_TEMP, "paseo-release-"));
  await stageThroughIndex({
    directory,
    scratch,
    version,
    outputPath,
    closure,
    publish: process.env.PUBLISH === "true",
    releases: () => listReleases(repository, githubToken),
  });
  assertReleaseKeyOnly([outputPath], closure.closure);

  const storeApp = join(outputPath, "Applications", "Paseo.app");
  assertPaseoSignature(storeApp);
  validateSignedApp(closure.signedApp, version);
  const pinnedPersonalCertificateSha1 = signingPolicy.personalCertificateSha1();
  assert.equal(closure.signedApp.certificateSha1, pinnedPersonalCertificateSha1);
  const signedApp = archiveApp(join(directory, closure.signedApp.name), closure.signedApp);
  const app = join(scratch, "Paseo.app");
  await installAppCopy(storeApp, app, { signedApp });
  signingPolicy.verifyPersonalRuntimeBundles(app, pinnedPersonalCertificateSha1);
  const cliVersion = run(
    join(app, "Contents/Resources/bin/paseo"),
    ["--version"],
    PACKAGE_PROBE_TIMEOUT_MS,
  ).trim();
  assert.ok(cliVersion.split("\n").includes(version), `Bundled CLI reports ${cliVersion}`);
  assert.match(
    run(join(outputPath, "bin/paseo-nix-update"), ["--help"], PACKAGE_PROBE_TIMEOUT_MS),
    /^Usage: paseo-nix-update/,
  );
  // The updater applies deltas with the zstd its wrapper puts on PATH.
  const zstdDir = wrapperZstdDir(await readFile(join(outputPath, "bin/paseo-nix-update"), "utf8"));
  console.log(`Updater zstd: ${run(join(zstdDir, "zstd"), ["--version"]).trim()}`);
  console.log(`Bundle signed as sh.paseo.desktop; bundled CLI ${cliVersion}; updater runs`);

  const artifactDir = process.env.PASEO_DESKTOP_SMOKE_ARTIFACT_DIR;
  const links = await linkClosureBuilds(app, root, scratch);
  await mkdir(artifactDir, { recursive: true });
  await appendFile(
    join(artifactDir, "provenance.txt"),
    links.map(([target, link]) => `${link} -> ${target} (from ${outputPath} app.asar)\n`).join(""),
  );
  const require = createRequire(import.meta.url);
  const { smokePackagedDesktopApp } = require("../../packages/desktop/e2e/packaged-app-smoke.js");
  // Writes its artifacts to PASEO_DESKTOP_SMOKE_ARTIFACT_DIR as well.
  await smokePackagedDesktopApp({ appPath: app, pinnedPersonalCertificateSha1 });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
