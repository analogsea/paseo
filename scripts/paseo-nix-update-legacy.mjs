#!/usr/bin/env node

import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants, createReadStream, createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { linuxUpdatePaths } from "./paseo-nix-update-linux.mjs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  PASEO_RELEASE_MANIFEST_KEY_ID,
  PASEO_RELEASE_MANIFEST_PUBLIC_KEY_BASE64URL,
  validatePaseoReleaseManifest,
} from "../packages/protocol/src/release-manifest.ts";

export const REPOSITORY = "iExalt/paseo";
export const NIX_RELEASE_PUBLIC_KEY =
  "paseo-nix-release-1:hOc4RkmgnDMh/+aZWDdwQKuZHDVvVPh0Fya+DNAA+b8=";
export const RELEASE_MANIFEST_ASSET = "paseo-release-manifest.json";
export const RELEASE_SIGNATURE_ASSET = "paseo-release-manifest.sig";
export const DATA_ROOT =
  process.platform === "linux"
    ? linuxUpdatePaths().root
    : join(homedir(), "Library", "Application Support", "Paseo", "nix-update");
export const ACTIVE_PROFILE = join(DATA_ROOT, "profile");
export const STAGING_PROFILE = join(DATA_ROOT, "staging-profile");

const GITHUB_API = "https://api.github.com";
const REDIRECT_HOSTS = new Set([
  "api.github.com",
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const PUBLIC_KEY_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let JSON_OUTPUT = false;

function fail(message) {
  throw new Error(message);
}

class InvalidReleaseError extends Error {}

function invalidRelease(message) {
  throw new InvalidReleaseError(message);
}

function emitResult(result, message) {
  process.stdout.write(
    JSON_OUTPUT ? `${JSON.stringify({ ok: true, ...result })}\n` : `${message}\n`,
  );
}

function nixOutputMode(capture, quiet = false) {
  if (capture) return ["ignore", "pipe", "pipe"];
  if (JSON_OUTPUT || quiet) return ["ignore", "ignore", "inherit"];
  return "inherit";
}

function assertMacArm() {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    fail("The managed Nix installer supports only Apple Silicon macOS (aarch64-darwin).");
  }
}

function parseSignature(signatureBytes) {
  const value = new TextDecoder("utf-8", { fatal: true }).decode(signatureBytes).trim();
  if (!/^[A-Za-z0-9_-]{86}$/.test(value)) {
    fail("The detached release manifest signature is malformed.");
  }
  return Buffer.from(value, "base64url");
}

export function verifySignedJsonBytes(
  manifestBytes,
  signatureBytes,
  publicKeyBase64url = PASEO_RELEASE_MANIFEST_PUBLIC_KEY_BASE64URL,
) {
  const rawPublicKey = Buffer.from(publicKeyBase64url, "base64url");
  const publicKey = createPublicKey({
    key: Buffer.concat([PUBLIC_KEY_SPKI_PREFIX, rawPublicKey]),
    format: "der",
    type: "spki",
  });
  if (!verifySignature(null, manifestBytes, publicKey, parseSignature(signatureBytes))) {
    fail("Release manifest signature does not match the independently pinned public key.");
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
}

export function verifyReleaseManifestBytes(
  manifestBytes,
  signatureBytes,
  publicKeyBase64url = PASEO_RELEASE_MANIFEST_PUBLIC_KEY_BASE64URL,
) {
  const manifest = verifySignedJsonBytes(manifestBytes, signatureBytes, publicKeyBase64url);
  validatePaseoReleaseManifest(manifest);
  return manifest;
}

async function isCurrentLock(lockPath, owner) {
  const current = await lstat(lockPath, { bigint: true }).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  return current?.dev === owner.dev && current.ino === owner.ino;
}

async function recoverDeadOperationLock(lockPath) {
  let stale;
  try {
    stale = await open(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const owner = await stale.stat({ bigint: true });
    if (!owner.isFile() || owner.size > 11n) return false;
    const text = await stale.readFile("utf8");
    const pid = Number(text);
    // A complete write includes the newline. A reused PID conservatively counts as live.
    if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff || text !== `${pid}\n`) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error.code !== "ESRCH") return false;
    }

    // flock stays on the inherited open file description until Node closes it.
    // Recheck the inode under flock so a contender holding an old fd cannot unlink its replacement.
    const claim = spawnSync(
      "perl",
      [
        "-MFcntl=:flock",
        "-e",
        'open(my $lock, "<&=3") or exit 1; exit(!flock($lock, LOCK_EX | LOCK_NB))',
      ],
      { stdio: ["ignore", "ignore", "ignore", stale.fd] },
    );
    if (claim.status !== 0 || !(await isCurrentLock(lockPath, owner))) return false;
    await rm(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    await stale?.close();
  }
}

export async function withOperationLock(
  lockPath,
  operation,
  { retries = 0, pause = () => new Promise((done) => setTimeout(done, 250)) } = {},
) {
  let lock;
  for (let attempt = 0; !lock; attempt++) {
    try {
      lock = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (await recoverDeadOperationLock(lockPath)) {
        attempt--;
        continue;
      }
      if (attempt >= retries)
        fail(
          `Another Paseo updater command is running, or a stale lock remains at ${lockPath}. Confirm no updater is running before removing a stale lock.`,
        );
      await pause();
    }
  }
  try {
    await lock.writeFile(`${process.pid}\n`);
    return await operation();
  } finally {
    try {
      if (await isCurrentLock(lockPath, await lock.stat({ bigint: true }))) {
        await rm(lockPath, { force: true });
      }
    } finally {
      await lock.close();
    }
  }
}

function isStableForkRelease(release) {
  return (
    !release.draft &&
    !release.prerelease &&
    typeof release.tag_name === "string" &&
    /^paseo-fork-v\d+\.\d+\.\d+-r[1-9][0-9]*-[a-f0-9]{40}$/.test(release.tag_name)
  );
}

function sequenceFromTag(tag) {
  const match = tag.match(/-r([1-9][0-9]*)-[a-f0-9]{40}$/);
  return match ? BigInt(match[1]) : 0n;
}

async function fetchHttps(url, headers = {}, { signal } = {}) {
  let current = new URL(url);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    if (
      current.protocol !== "https:" ||
      !REDIRECT_HOSTS.has(current.hostname) ||
      current.username ||
      current.password ||
      (current.port !== "" && current.port !== "443")
    ) {
      fail(`Refusing an unexpected GitHub download URL: ${current.origin}`);
    }
    const response = await fetch(current, { headers, redirect: "manual", signal });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return response;
    }
    const location = response.headers.get("location");
    if (!location || redirects === MAX_REDIRECTS) {
      fail("GitHub asset download exceeded its redirect limit.");
    }
    current = new URL(location, current);
  }
  fail("GitHub asset download exceeded its redirect limit.");
}

function assertApiAsset(asset, releaseId) {
  if (
    !Number.isSafeInteger(asset.id) ||
    asset.id <= 0 ||
    asset.url !== `${GITHUB_API}/repos/${REPOSITORY}/releases/assets/${asset.id}` ||
    asset.state !== "uploaded" ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0
  ) {
    invalidRelease(`Release ${releaseId} has invalid metadata for asset ${String(asset.name)}.`);
  }
}

async function downloadAsset(
  asset,
  destination,
  { expectedBytes, expectedSha256, maxBytes, signal },
) {
  const response = await fetchHttps(asset.url, { Accept: "application/octet-stream" }, { signal });
  if (!response.ok || !response.body) {
    const limited = response.status === 429 ? " (GitHub rate limit reached; retry later)" : "";
    fail(`GitHub asset ${asset.name} download failed with HTTP ${response.status}${limited}.`);
  }
  const hash = createHash("sha256");
  let bytes = 0;
  const meter = new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        throw new Error(`GitHub asset ${asset.name} exceeds its allowed byte limit.`);
      }
      hash.update(chunk);
      controller.enqueue(chunk);
    },
  });
  await pipeline(
    response.body,
    meter,
    createWriteStream(destination, { flags: "wx", mode: 0o600 }),
  );
  const sha256 = hash.digest("hex");
  if (
    bytes !== asset.size ||
    (expectedBytes !== undefined && bytes !== expectedBytes) ||
    (expectedSha256 !== undefined && sha256 !== expectedSha256)
  ) {
    fail(`GitHub asset ${asset.name} did not match its signed size and SHA-256 pins.`);
  }
  return { bytes, sha256 };
}

async function releaseAssetBytes(release, name) {
  const matches = release.assets.filter((asset) => asset.name === name);
  if (matches.length !== 1) {
    invalidRelease(`Release ${release.tag_name} must contain exactly one ${name} asset.`);
  }
  const asset = matches[0];
  assertApiAsset(asset, release.tag_name);
  if (asset.size > MAX_MANIFEST_BYTES) {
    invalidRelease(`Release metadata asset ${name} exceeds its size limit.`);
  }
  const response = await fetchHttps(asset.url, { Accept: "application/octet-stream" });
  if (response.status === 404) {
    invalidRelease(`Release ${release.tag_name} is missing its ${name} asset.`);
  }
  if (!response.ok) {
    fail(`GitHub asset ${name} download failed with HTTP ${response.status}.`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_MANIFEST_BYTES) {
      invalidRelease(`Release metadata asset ${name} exceeds its size limit.`);
    }
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.length !== asset.size || bytes.length > MAX_MANIFEST_BYTES) {
    invalidRelease(`GitHub metadata asset ${name} has an invalid size.`);
  }
  return { asset, bytes };
}

async function verifiedRelease(release) {
  let manifestBytes;
  let signatureBytes;
  try {
    const [manifestAsset, signatureAsset] = await Promise.all([
      releaseAssetBytes(release, RELEASE_MANIFEST_ASSET),
      releaseAssetBytes(release, RELEASE_SIGNATURE_ASSET),
    ]);
    manifestBytes = manifestAsset.bytes;
    signatureBytes = signatureAsset.bytes;
  } catch (error) {
    if (error instanceof InvalidReleaseError) {
      return null;
    }
    throw error;
  }
  let manifest;
  try {
    manifest = verifyReleaseManifestBytes(manifestBytes, signatureBytes);
  } catch {
    return null;
  }
  if (
    manifest.releaseTag !== release.tag_name ||
    manifest.channel !== "fork" ||
    manifest.keyId !== PASEO_RELEASE_MANIFEST_KEY_ID ||
    manifest.packageVersion.includes("-beta.")
  ) {
    return null;
  }
  for (const name of [manifest.macOS.closureArchive.name, manifest.macOS.closureManifest.name]) {
    const matches = release.assets.filter((asset) => asset.name === name);
    if (matches.length !== 1) {
      return null;
    }
    try {
      assertApiAsset(matches[0], release.tag_name);
    } catch (error) {
      if (error instanceof InvalidReleaseError) {
        return null;
      }
      throw error;
    }
  }
  return { release, manifest, manifestBytes, signatureBytes };
}

export async function chooseHighestVerifiedStableRelease(
  releases,
  verifyRelease = verifiedRelease,
) {
  const candidates = releases.filter(isStableForkRelease).sort((left, right) => {
    const leftSequence = sequenceFromTag(left.tag_name);
    const rightSequence = sequenceFromTag(right.tag_name);
    if (leftSequence === rightSequence) return 0;
    if (leftSequence > rightSequence) return -1;
    return 1;
  });
  let selected;
  for (const release of candidates) {
    const sequence = sequenceFromTag(release.tag_name);
    if (selected && sequence < BigInt(selected.manifest.releaseSequence)) {
      break;
    }
    const verified = await verifyRelease(release);
    if (!verified) {
      continue;
    }
    if (selected && verified.manifest.releaseSequence === selected.manifest.releaseSequence) {
      fail(
        `More than one signed stable release has sequence ${verified.manifest.releaseSequence}.`,
      );
    }
    if (!selected || verified.manifest.releaseSequence > selected.manifest.releaseSequence) {
      selected = verified;
    }
  }
  if (!selected) {
    fail("No valid signed stable Paseo fork release was found.");
  }
  return selected;
}

function nix(args, { capture = false, allowFailure = false, quiet = false } = {}) {
  const result = spawnSync(
    "nix",
    ["--extra-experimental-features", "nix-command flakes", ...args],
    {
      cwd: ROOT,
      encoding: capture ? "utf8" : undefined,
      stdio: nixOutputMode(capture, quiet),
    },
  );
  if (result.error) {
    fail(`Could not run nix ${args[0]}: ${result.error.message}`);
  }
  if (result.status !== 0 && !allowFailure) {
    const details = capture ? String(result.stderr ?? "").trim() : "";
    fail(`nix ${args[0]} failed${details ? `: ${details}` : "."}`);
  }
  return { status: result.status, stdout: capture ? String(result.stdout ?? "") : "" };
}

function nixEnv(args, { capture = false, allowFailure = false, quiet = false } = {}) {
  const result = spawnSync("nix-env", args, {
    cwd: ROOT,
    encoding: capture ? "utf8" : undefined,
    stdio: nixOutputMode(capture, quiet),
  });
  if (result.error) {
    fail(`Could not run nix-env: ${result.error.message}`);
  }
  if (result.status !== 0 && !allowFailure) {
    const details = capture ? String(result.stderr ?? "").trim() : "";
    fail(`nix-env failed${details ? `: ${details}` : "."}`);
  }
  return { status: result.status, stdout: capture ? String(result.stdout ?? "") : "" };
}

export function setProfile(
  profilePath,
  outputPath,
  { fixture = false, quiet = false, product = "desktop" } = {},
) {
  let pattern = /^\/nix\/store\/[a-z0-9]{32}-paseo-desktop-[^/]+$/;
  if (fixture) pattern = /^\/nix\/store\/[a-z0-9]{32}-[^/]+$/;
  else if (product === "daemon") pattern = /^\/nix\/store\/[a-z0-9]{32}-paseo-[^/]+$/;
  const validOutput =
    (fixture || product === "desktop" || product === "daemon") && pattern.test(outputPath);
  if (!isAbsolute(profilePath) || !validOutput) {
    fail("Profile activation requires an absolute profile path and exact verified store output.");
  }
  const args = [
    "--set",
    "--profile",
    profilePath,
    "--option",
    "builders",
    "",
    "--option",
    "substituters",
    "",
    "--max-jobs",
    "0",
    outputPath,
  ];
  if (!fixture) {
    args.splice(
      args.indexOf("--max-jobs"),
      0,
      "--option",
      "require-sigs",
      "true",
      "--option",
      "trusted-public-keys",
      NIX_RELEASE_PUBLIC_KEY,
    );
  }
  nixEnv(args, { quiet });
}

function manifestIdentity(manifest) {
  return `${manifest.sourceSha}-${manifest.releaseSequence}`;
}

export function assertReceiptIdentity(directory, manifest) {
  if (basename(directory) !== manifestIdentity(manifest)) {
    fail("Signed release receipt identity differs from its directory name.");
  }
}

async function ensureDataRoot() {
  await mkdir(join(DATA_ROOT, "receipts"), { recursive: true, mode: 0o700 });
  const root = await lstat(DATA_ROOT);
  if (!root.isDirectory() || root.isSymbolicLink()) {
    fail("Paseo updater state directory must be a regular directory.");
  }
}

async function atomicWrite(path, bytes) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
  await rename(temporary, path);
}

async function writeJson(path, value) {
  await atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function loadReceipt(directory) {
  const [manifestBytes, signatureBytes, nixManifestBytes] = await Promise.all([
    readFile(join(directory, "release-manifest.json")),
    readFile(join(directory, "release-manifest.sig")),
    readFile(join(directory, "nix-closure-manifest.json")),
  ]);
  const manifest = verifyReleaseManifestBytes(manifestBytes, signatureBytes);
  assertReceiptIdentity(directory, manifest);
  if (
    nixManifestBytes.length !== manifest.macOS.closureManifest.bytes ||
    createHash("sha256").update(nixManifestBytes).digest("hex") !==
      manifest.macOS.closureManifest.sha256
  ) {
    fail("Stored Nix closure manifest differs from the signed release asset pin.");
  }
  validateNixClosureManifest(nixManifestBytes, manifest);
  return { manifest, manifestBytes, signatureBytes, nixManifestBytes };
}

export function assertAboveHighWater(manifest, highWater) {
  if (highWater && manifest.releaseSequence <= highWater.manifest.releaseSequence) {
    fail(
      `Release sequence ${manifest.releaseSequence} is not above the previously activated sequence ${highWater.manifest.releaseSequence}.`,
    );
  }
}

export async function finishPendingActivation(pending, adapters) {
  const receipt = await adapters.loadReceipt(pending.identity);
  const outputPath = receipt.manifest.macOS.outputPath;
  if (pending.outputPath !== outputPath) {
    fail("Pending activation output differs from its signed release receipt.");
  }
  if ((await adapters.activeOutputPath()) === outputPath) {
    await adapters.writeHighWater({ identity: pending.identity, outputPath });
  }
  await adapters.clearPending();
}

export function commitMetadataIdentity(state, { generation, identity, outputPath, sequence }) {
  if (sequence <= (state.highWaterSequence ?? 0)) {
    fail("Release sequence must advance beyond the activated high-water mark.");
  }
  const generations = state.generations.map((entry) => ({
    ...entry,
    identities: [...entry.identities],
  }));
  const entry = generations.find((candidate) => candidate.generation === generation);
  if (!entry || entry.outputPath !== outputPath) {
    fail("Release identity does not match the active Nix profile generation.");
  }
  if (!entry.identities.includes(identity)) entry.identities.push(identity);
  return {
    ...state,
    highWaterIdentity:
      !state.highWaterIdentity || sequence > state.highWaterSequence
        ? identity
        : state.highWaterIdentity,
    highWaterSequence: Math.max(state.highWaterSequence ?? 0, sequence),
    generations,
  };
}

export function applyMetadataIntent(state, pending, sequence) {
  const entry = state.generations.find(
    (candidate) => candidate.generation === pending.fromGeneration,
  );
  if (!entry || entry.outputPath !== pending.targetOutputPath) {
    fail("Metadata intent does not match the recorded Nix generation.");
  }
  const identities = [...entry.identities];
  const currentIdentity = identities.at(-1) ?? null;
  if (currentIdentity === pending.targetIdentity) return state;
  if (currentIdentity !== pending.fromIdentity) {
    fail("Metadata intent no longer matches the active signed release identity.");
  }
  if (pending.kind === "metadata-activate") {
    return commitMetadataIdentity(state, {
      generation: pending.fromGeneration,
      identity: pending.targetIdentity,
      outputPath: pending.targetOutputPath,
      sequence,
    });
  }
  if (
    pending.kind !== "metadata-rollback" ||
    identities.length < 2 ||
    identities.at(-2) !== pending.targetIdentity
  ) {
    fail("Metadata rollback intent does not match the recorded identity history.");
  }
  identities.pop();
  return {
    ...state,
    generations: state.generations.map((candidate) =>
      candidate.generation === pending.fromGeneration ? { ...candidate, identities } : candidate,
    ),
  };
}

export function selectMappedGeneration(state, generation, outputPath) {
  const mapping = state.generations.find((entry) => entry.generation === generation);
  if (!mapping || mapping.outputPath !== outputPath || !mapping.identities.at(-1)) {
    fail("Nix profile generation has no exact signed release mapping.");
  }
  return mapping;
}

export function selectHighWaterReactivationTarget(state, current, retainedGenerations, receipt) {
  const identity = state.highWaterIdentity;
  const sequence = state.highWaterSequence;
  const manifest = receipt?.manifest;
  if (
    !identity ||
    !manifest ||
    manifestIdentity(manifest) !== identity ||
    manifest.releaseSequence !== sequence
  ) {
    fail("The highest activated release does not match its signed receipt.");
  }
  if (!current?.receipt || !Number.isSafeInteger(current.generation)) {
    fail("There is no verified active managed generation to reactivate from.");
  }
  const currentIdentity = manifestIdentity(current.receipt.manifest);
  const currentSequence = current.receipt.manifest.releaseSequence;
  const outputPath = manifest.macOS.outputPath;
  if (currentIdentity === identity && current.outputPath === outputPath) {
    return null;
  }
  if (currentSequence >= sequence) {
    fail("The active release is not below the highest activated sequence.");
  }
  if (current.outputPath === outputPath) {
    fail(
      "The highest activated release shares the active Nix output; binary reactivation is not applicable.",
    );
  }

  const currentMapping = selectMappedGeneration(state, current.generation, current.outputPath);
  if (currentMapping.identities.at(-1) !== currentIdentity) {
    fail("The active generation does not match its latest signed release mapping.");
  }
  const targetMappings = state.generations.filter((entry) => entry.identities.at(-1) === identity);
  if (targetMappings.length !== 1) {
    fail("The highest activated release has a missing or ambiguous retained generation mapping.");
  }
  const target = targetMappings[0];
  if (
    target.outputPath !== outputPath ||
    target.generation === current.generation ||
    retainedGenerations.filter(
      (entry) =>
        entry.generation === target.generation && entry.outputPath === outputPath && !entry.current,
    ).length !== 1
  ) {
    fail("The highest activated release does not have its exact retained Nix generation.");
  }
  return {
    generation: target.generation,
    identity,
    outputPath,
    sequence,
  };
}

export function assertNativeReactivationState(state, pending, manifest) {
  const targetIdentity = pending.targetIdentity;
  if (
    pending.kind !== "native-reactivate" ||
    pending.highWaterIdentity !== targetIdentity ||
    pending.highWaterSequence !== manifest.releaseSequence ||
    state.highWaterIdentity !== pending.highWaterIdentity ||
    state.highWaterSequence !== pending.highWaterSequence ||
    manifestIdentity(manifest) !== targetIdentity ||
    manifest.macOS.outputPath !== pending.targetOutputPath ||
    pending.fromGeneration === pending.targetGeneration ||
    pending.fromOutputPath === pending.targetOutputPath
  ) {
    fail("Reactivation intent differs from the unchanged signed high-water mark.");
  }
  const from = state.generations.find((entry) => entry.generation === pending.fromGeneration);
  const target = state.generations.find((entry) => entry.generation === pending.targetGeneration);
  const targetMappings = state.generations.filter(
    (entry) => entry.identities.at(-1) === targetIdentity,
  );
  if (
    !from ||
    from.outputPath !== pending.fromOutputPath ||
    from.identities.at(-1) !== pending.fromIdentity ||
    !target ||
    target.outputPath !== pending.targetOutputPath ||
    target.identities.at(-1) !== targetIdentity ||
    targetMappings.length !== 1
  ) {
    fail("Reactivation intent does not match the retained signed generation mapping.");
  }
}

export function assertNativeReactivationReceipts(pending, fromReceipt, targetReceipt) {
  const from = fromReceipt?.manifest;
  const target = targetReceipt?.manifest;
  if (
    !from ||
    !target ||
    manifestIdentity(from) !== pending.fromIdentity ||
    from.macOS.outputPath !== pending.fromOutputPath ||
    manifestIdentity(target) !== pending.targetIdentity ||
    target.macOS.outputPath !== pending.targetOutputPath ||
    target.releaseSequence !== pending.highWaterSequence ||
    from.releaseSequence >= target.releaseSequence
  ) {
    fail("Reactivation receipts do not prove a lower signed source and exact high-water target.");
  }
}

export function selectLegacyReceiptIdentity(receipts, outputPath, preferredIdentity = null) {
  const matches = receipts.filter((receipt) => receipt.outputPath === outputPath);
  const preferred = matches.find((receipt) => receipt.identity === preferredIdentity);
  if (preferred) return preferred.identity;
  if (matches.length > 1) {
    fail("More than one signed release matches this Nix output; refusing to guess its identity.");
  }
  return matches[0]?.identity ?? null;
}

export function highestReleaseIdentity(candidates) {
  if (candidates.length === 0) return null;
  const highestSequence = Math.max(...candidates.map((candidate) => candidate.sequence));
  const highest = new Set(
    candidates
      .filter((candidate) => candidate.sequence === highestSequence)
      .map((candidate) => candidate.identity),
  );
  if (highest.size !== 1) fail("Two signed releases share the highest activated sequence.");
  return { identity: [...highest][0], sequence: highestSequence };
}

export function recoverNativeIntent(pending, current) {
  const observed = current ?? { generation: null, outputPath: null };
  if (
    observed.generation === pending.fromGeneration &&
    observed.outputPath === pending.fromOutputPath
  ) {
    return "unchanged";
  }
  if (
    pending.kind === "native-activate" &&
    observed.generation !== pending.fromGeneration &&
    observed.outputPath === pending.targetOutputPath
  ) {
    return "switched";
  }
  if (
    pending.kind === "native-rollback" &&
    observed.generation === pending.targetGeneration &&
    observed.outputPath === pending.targetOutputPath
  ) {
    return "switched";
  }
  if (
    pending.kind === "native-reactivate" &&
    observed.generation === pending.targetGeneration &&
    observed.outputPath === pending.targetOutputPath
  ) {
    return "switched";
  }
  fail("The managed profile changed during an interrupted update; manual recovery is required.");
}

function isNixClosureEntry(entry) {
  return (
    typeof entry?.path === "string" &&
    /^\/nix\/store\/[a-z0-9]{32}-[^/]+$/.test(entry.path) &&
    typeof entry?.narHash === "string" &&
    /^sha256-[A-Za-z0-9+/]{43}=$/.test(entry.narHash) &&
    Number.isSafeInteger(entry?.narSize) &&
    entry.narSize >= 0
  );
}

export function validateNixClosureManifest(bytes, releaseManifest) {
  let value;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("The signed Nix closure manifest is invalid JSON.");
  }
  if (
    value?.schemaVersion !== 1 ||
    value?.sourceSha !== releaseManifest.sourceSha ||
    value?.releaseSequence !== releaseManifest.releaseSequence ||
    value?.system !== "aarch64-darwin" ||
    value?.provenance !== "local-ci-build" ||
    value?.outputPath !== releaseManifest.macOS.outputPath ||
    !Array.isArray(value?.closure)
  ) {
    fail("The signed Nix closure manifest does not match the release identity.");
  }
  for (const entry of value.closure) {
    if (!isNixClosureEntry(entry)) {
      fail("The signed Nix closure manifest contains an invalid store path entry.");
    }
  }
  if (!value.closure.some((entry) => entry.path === releaseManifest.macOS.outputPath)) {
    fail("The signed Nix closure manifest does not contain the desktop output.");
  }
  const sorted = [...value.closure].sort((left, right) => left.path.localeCompare(right.path));
  if (sorted.some((entry, index) => entry.path !== value.closure[index].path)) {
    fail("The signed Nix closure manifest paths are not canonical.");
  }
  return value;
}

function closureMap(value) {
  return value.closure.map(({ path, narHash, narSize }) => ({ path, narHash, narSize }));
}

async function verifyImportedClosure(manifest, nixManifestBytes, { quiet = false } = {}) {
  const nixManifest = validateNixClosureManifest(nixManifestBytes, manifest);
  const commonOptions = [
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
  nix(
    [
      "store",
      "verify",
      "--recursive",
      "--sigs-needed",
      "1",
      ...commonOptions,
      manifest.macOS.outputPath,
    ],
    { quiet },
  );
  const result = nix(
    ["path-info", "--json", "--recursive", ...commonOptions, manifest.macOS.outputPath],
    { capture: true },
  );
  let imported;
  try {
    imported = JSON.parse(result.stdout);
  } catch {
    fail("Nix returned invalid closure metadata.");
  }
  const actual = Object.entries(imported)
    .map(([path, info]) => ({ path, narHash: info.narHash, narSize: info.narSize }))
    .sort((left, right) => left.path.localeCompare(right.path));
  const expected = closureMap(nixManifest);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(
      "Imported Nix closure paths, NAR hashes, or sizes differ from the release-pinned closure manifest.",
    );
  }
  nix(["path-info", ...commonOptions, manifest.macOS.outputPath], { quiet });
  return nixManifest;
}

class TarReader {
  constructor(stream) {
    this.iterator = stream[Symbol.asyncIterator]();
    this.buffer = Buffer.alloc(0);
    this.finished = false;
  }

  async fill() {
    if (this.finished) {
      return;
    }
    const next = await this.iterator.next();
    if (next.done) {
      this.finished = true;
      return;
    }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, next.value]) : next.value;
  }

  async read(size) {
    while (this.buffer.length < size && !this.finished) {
      await this.fill();
    }
    if (this.buffer.length < size) {
      fail("Nix closure tar archive ended unexpectedly.");
    }
    const bytes = this.buffer.subarray(0, size);
    this.buffer = this.buffer.subarray(size);
    return bytes;
  }

  async copy(size, write) {
    let remaining = size;
    while (remaining > 0) {
      if (this.buffer.length === 0) {
        await this.fill();
        if (this.buffer.length === 0) {
          fail("Nix closure tar archive ended inside a file payload.");
        }
      }
      const count = Math.min(remaining, this.buffer.length);
      await write(this.buffer.subarray(0, count));
      this.buffer = this.buffer.subarray(count);
      remaining -= count;
    }
  }
}

function tarString(header, start, size) {
  const bytes = header.subarray(start, start + size);
  const end = bytes.indexOf(0);
  return new TextDecoder("utf-8", { fatal: true }).decode(end < 0 ? bytes : bytes.subarray(0, end));
}

function tarOctal(header, start, size) {
  const value = header
    .subarray(start, start + size)
    .toString("ascii")
    .replace(/[\0 ]+$/g, "")
    .trim();
  if (!/^[0-7]+$/.test(value)) {
    fail("Nix closure tar contains an unsupported numeric field.");
  }
  const parsed = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    fail("Nix closure tar contains an invalid size.");
  }
  return parsed;
}

function safeTarPath(name, destination) {
  if (!name || name.includes("\\") || name.startsWith("/")) {
    fail(`Nix closure tar contains an unsafe member path: ${name}`);
  }
  const parts = name
    .replace(/^(\.\/)+/, "")
    .split("/")
    .filter((part) => part !== "");
  if (parts.some((part) => part === ".." || part === ".")) {
    if (!(parts.length === 1 && parts[0] === ".")) {
      fail(`Nix closure tar contains an unsafe member path: ${name}`);
    }
  }
  if (parts.length === 0) {
    return destination;
  }
  const path = resolve(destination, ...parts);
  const relativePath = relative(destination, path);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    fail(`Nix closure tar member escapes its staging directory: ${name}`);
  }
  return path;
}

async function writeAll(handle, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const result = await handle.write(bytes, offset, bytes.length - offset);
    offset += result.bytesWritten;
  }
}

async function finishTar(reader) {
  const second = await reader.read(512);
  if (!second.every((byte) => byte === 0)) {
    fail("Nix closure tar has a malformed end marker.");
  }
  while (!reader.finished || reader.buffer.length > 0) {
    if (reader.buffer.length && reader.buffer.some((byte) => byte !== 0)) {
      fail("Nix closure tar has unexpected data after its end marker.");
    }
    reader.buffer = Buffer.alloc(0);
    if (!reader.finished) {
      await reader.fill();
    }
  }
}

function parseTarHeader(header, destination) {
  const storedChecksum = tarOctal(header, 148, 8);
  let checksum = 0;
  for (let index = 0; index < header.length; index += 1) {
    checksum += index >= 148 && index < 156 ? 32 : header[index];
  }
  if (checksum !== storedChecksum) {
    fail("Nix closure tar header checksum is invalid.");
  }
  const name = tarString(header, 0, 100);
  const prefix = tarString(header, 345, 155);
  const memberName = prefix ? `${prefix}/${name}` : name;
  const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
  const size = tarOctal(header, 124, 12);
  const path = safeTarPath(memberName, destination);
  if (type !== "0" && type !== "5") {
    fail(`Nix closure tar contains unsupported member type ${JSON.stringify(type)}.`);
  }
  if (type === "5" && size !== 0) {
    fail("Nix closure tar directory has a payload.");
  }
  return { memberName, path, type, size };
}

async function extractTarMember(reader, member, destination) {
  if (member.type === "5") {
    if (member.path !== destination) {
      await mkdir(member.path, { recursive: true, mode: 0o700 });
    }
    return { files: 0, extractedBytes: 0 };
  }
  const metadataOnly = member.memberName.split("/").at(-1)?.startsWith("._") ?? false;
  if (metadataOnly) {
    await reader.copy(member.size, async () => {});
    return { files: 0, extractedBytes: 0 };
  }
  await mkdir(dirname(member.path), { recursive: true, mode: 0o700 });
  const handle = await open(member.path, "wx", 0o600);
  try {
    await reader.copy(member.size, (chunk) => writeAll(handle, chunk));
  } finally {
    await handle.close();
  }
  return { files: 1, extractedBytes: member.size };
}

export async function extractNixCacheTar(archivePath, destination) {
  await mkdir(destination, { recursive: false, mode: 0o700 });
  const root = await lstat(destination);
  if (!root.isDirectory() || root.isSymbolicLink()) {
    fail("Nix cache extraction target must be a new regular directory.");
  }
  const reader = new TarReader(createReadStream(archivePath));
  let files = 0;
  let extractedBytes = 0;
  while (true) {
    const header = await reader.read(512);
    if (header.every((byte) => byte === 0)) {
      await finishTar(reader);
      break;
    }
    const member = parseTarHeader(header, destination);
    const extracted = await extractTarMember(reader, member, destination);
    files += extracted.files;
    extractedBytes += extracted.extractedBytes;
    const padding = (512 - (member.size % 512)) % 512;
    if (padding) {
      await reader.read(padding);
    }
  }
  if (files === 0 || extractedBytes === 0) {
    fail("Nix closure cache archive is empty.");
  }
  return { files, extractedBytes };
}

function nixOptions() {
  return [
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
}

export function localCacheCopyArgs(cachePath, outputPath) {
  return ["copy", "--from", pathToFileURL(cachePath).href, ...nixOptions(), outputPath];
}

export function localCacheCopySignaturesArgs(cachePath, outputPath) {
  return [
    "store",
    "copy-sigs",
    "--substituter",
    pathToFileURL(cachePath).href,
    "--recursive",
    ...nixOptions(),
    outputPath,
  ];
}

async function assertFreeSpace(archiveBytes, closureBytes, root = DATA_ROOT) {
  const { statfs } = await import("node:fs/promises");
  const disk = await statfs(root);
  const freeBytes = Number(disk.bavail) * Number(disk.bsize);
  const requiredBytes = archiveBytes + closureBytes * 2 + 100 * 1024 * 1024;
  if (!Number.isSafeInteger(freeBytes) || freeBytes < requiredBytes) {
    fail(
      `Insufficient free disk space: have ${freeBytes} bytes; need about ${requiredBytes} bytes to stage and import the signed closure.`,
    );
  }
}

function assetFromRelease(release, name) {
  const matches = release.assets.filter((asset) => asset.name === name);
  if (matches.length !== 1) {
    fail(`Release ${release.tag_name} must contain exactly one ${name} asset.`);
  }
  assertApiAsset(matches[0], release.tag_name);
  return matches[0];
}

async function activeOutputPath(profilePath = ACTIVE_PROFILE) {
  try {
    const info = await lstat(profilePath);
    if (!info.isSymbolicLink()) {
      fail("Managed Paseo profile is not a Nix profile symlink.");
    }
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const outputPath = await realpath(profilePath);
  if (!/^\/nix\/store\/[a-z0-9]{32}-paseo-desktop-[^/]+$/.test(outputPath)) {
    fail("Managed Paseo profile does not point directly to an exact desktop output.");
  }
  return outputPath;
}

function validReleaseIdentity(identity) {
  return typeof identity === "string" && /^[a-f0-9]{40}-[1-9][0-9]*$/.test(identity);
}

export function parseProfileGenerations(output) {
  const generations = [];
  const seen = new Set();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(
      /^\s*\*?\s*(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\s+\(current\))?\s*$/,
    );
    if (!match) continue;
    const generation = Number(match[1]);
    if (seen.has(generation)) fail("Nix returned a duplicate profile generation.");
    seen.add(generation);
    generations.push({
      generation,
      current: line.includes("(current)") || /^\s*\*/.test(line),
    });
  }
  if (generations.some(({ generation }) => !Number.isSafeInteger(generation) || generation < 1)) {
    fail("Nix returned an invalid managed profile generation.");
  }
  return generations;
}

async function profileGenerations(profile = ACTIVE_PROFILE) {
  const activePath = await activeOutputPath(profile);
  if (!activePath) return [];
  const output = nixEnv(["--list-generations", "--profile", profile], {
    capture: true,
  }).stdout;
  const generations = parseProfileGenerations(output);
  const current = generations.filter((entry) => entry.current);
  if (generations.length === 0 || current.length !== 1) {
    fail("Could not identify the current managed Nix profile generation.");
  }
  const withOutputs = [];
  for (const entry of generations) {
    const generationLink = `${profile}-${entry.generation}-link`;
    let outputPath;
    try {
      if (!(await lstat(generationLink)).isSymbolicLink()) {
        fail(`Managed Nix profile generation ${entry.generation} is not a profile symlink.`);
      }
      outputPath = await realpath(generationLink);
    } catch (error) {
      if (error?.code === "ENOENT") {
        fail(`Managed Nix profile generation ${entry.generation} has no generation link.`);
      }
      throw error;
    }
    if (!/^\/nix\/store\/[a-z0-9]{32}-paseo-desktop-[^/]+$/.test(outputPath)) {
      fail(`Managed Nix profile generation ${entry.generation} is not a direct Paseo output.`);
    }
    withOutputs.push({ ...entry, outputPath });
  }
  if (withOutputs.find((entry) => entry.current)?.outputPath !== activePath) {
    fail("Nix current-generation metadata differs from the active profile symlink.");
  }
  return withOutputs;
}

async function loadLegacyHighWater() {
  let value;
  try {
    value = JSON.parse(await readFile(join(DATA_ROOT, "high-water.json"), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  if (!validReleaseIdentity(value.identity) || typeof value.outputPath !== "string") {
    fail("Paseo updater high-water record is invalid.");
  }
  const receipt = await loadReceipt(join(DATA_ROOT, "receipts", value.identity));
  if (
    manifestIdentity(receipt.manifest) !== value.identity ||
    receipt.manifest.macOS.outputPath !== value.outputPath
  ) {
    fail("Paseo updater high-water record differs from its signed release receipt.");
  }
  return { ...value, manifest: receipt.manifest };
}

function validateProfileStateHeader(state) {
  if (
    state?.schemaVersion !== 1 ||
    !Array.isArray(state.generations) ||
    !Number.isSafeInteger(state.highWaterSequence) ||
    state.highWaterSequence < 0 ||
    (state.highWaterIdentity !== null && !validReleaseIdentity(state.highWaterIdentity)) ||
    (state.highWaterIdentity === null && state.highWaterSequence !== 0) ||
    (state.highWaterIdentity !== null && state.highWaterSequence === 0) ||
    (state.legacyHighWaterIdentity !== null && !validReleaseIdentity(state.legacyHighWaterIdentity))
  ) {
    fail("Paseo updater profile identity state is invalid.");
  }
}

function validateProfileState(state) {
  validateProfileStateHeader(state);
  const seen = new Set();
  for (const entry of state.generations) {
    if (
      !Number.isSafeInteger(entry.generation) ||
      entry.generation < 1 ||
      seen.has(entry.generation) ||
      typeof entry.outputPath !== "string" ||
      !/^\/nix\/store\/[a-z0-9]{32}-paseo-desktop-[^/]+$/.test(entry.outputPath) ||
      !Array.isArray(entry.identities) ||
      entry.identities.some((identity) => !validReleaseIdentity(identity)) ||
      new Set(entry.identities).size !== entry.identities.length
    ) {
      fail("Paseo updater profile generation mapping is invalid.");
    }
    seen.add(entry.generation);
  }
  return state;
}

async function loadProfileStateFile() {
  let state;
  try {
    state = JSON.parse(await readFile(join(DATA_ROOT, "profile-state.json"), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  validateProfileState(state);
  let highestMappedSequence = 0;
  for (const entry of state.generations) {
    let previousSequence = 0;
    for (const identity of entry.identities) {
      const receipt = await loadReceipt(join(DATA_ROOT, "receipts", identity));
      if (receipt.manifest.macOS.outputPath !== entry.outputPath) {
        fail("A profile generation mapping differs from its signed release receipt.");
      }
      if (receipt.manifest.releaseSequence <= previousSequence) {
        fail("A profile generation identity history is not in increasing release order.");
      }
      previousSequence = receipt.manifest.releaseSequence;
      highestMappedSequence = Math.max(highestMappedSequence, previousSequence);
    }
  }
  const highWater = await highWaterForState(state);
  if (
    highestMappedSequence > state.highWaterSequence ||
    (highWater && highWater.manifest.releaseSequence !== state.highWaterSequence)
  ) {
    fail("Paseo updater state does not preserve the highest mapped release sequence.");
  }
  if (state.legacyHighWaterIdentity) {
    const legacy = await loadReceipt(join(DATA_ROOT, "receipts", state.legacyHighWaterIdentity));
    if (legacy.manifest.releaseSequence > state.highWaterSequence) {
      fail("Migrated updater state is below its recorded legacy high-water mark.");
    }
  }
  return state;
}

async function receiptsForOutput(outputPath) {
  const receiptsRoot = join(DATA_ROOT, "receipts");
  let entries;
  try {
    entries = await readdir(receiptsRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const receipts = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !validReleaseIdentity(entry.name)) continue;
    const receipt = await loadReceipt(join(receiptsRoot, entry.name));
    if (receipt.manifest.macOS.outputPath === outputPath) receipts.push(receipt);
  }
  return receipts;
}

async function uniqueReceiptForOutput(outputPath, preferredIdentity = null) {
  const matches = await receiptsForOutput(outputPath);
  const identity = selectLegacyReceiptIdentity(
    matches.map((receipt) => ({
      identity: manifestIdentity(receipt.manifest),
      outputPath: receipt.manifest.macOS.outputPath,
    })),
    outputPath,
    preferredIdentity,
  );
  return identity
    ? matches.find((receipt) => manifestIdentity(receipt.manifest) === identity)
    : null;
}

async function writeProfileState(state) {
  await writeJson(join(DATA_ROOT, "profile-state.json"), state);
}

async function initialGenerationMappings(generations, legacy) {
  const mappings = [];
  for (const entry of generations) {
    const preferred =
      entry.current && legacy?.outputPath === entry.outputPath ? legacy.identity : null;
    const receipt = await uniqueReceiptForOutput(entry.outputPath, preferred);
    mappings.push({
      generation: entry.generation,
      outputPath: entry.outputPath,
      identities: receipt ? [manifestIdentity(receipt.manifest)] : [],
    });
  }
  return mappings;
}

async function initialHighWater(mappings, legacy) {
  const candidates = [];
  for (const mapping of mappings) {
    for (const identity of mapping.identities) {
      const receipt = await loadReceipt(join(DATA_ROOT, "receipts", identity));
      candidates.push({ identity, sequence: receipt.manifest.releaseSequence });
    }
  }
  if (legacy) {
    candidates.push({ identity: legacy.identity, sequence: legacy.manifest.releaseSequence });
  }
  return highestReleaseIdentity(candidates);
}

async function initialProfileState(generations, current, legacy) {
  const mappings = await initialGenerationMappings(generations, legacy);
  const active = current && mappings.find((entry) => entry.generation === current.generation);
  const activeIdentity = active?.identities.at(-1) ?? null;
  if (current && !activeIdentity) {
    fail("The current Nix generation has no uniquely matching signed release receipt.");
  }
  const highWater = await initialHighWater(mappings, legacy);
  const state = {
    schemaVersion: 1,
    highWaterIdentity: highWater?.identity ?? activeIdentity,
    highWaterSequence: highWater?.sequence ?? 0,
    legacyHighWaterIdentity: legacy?.identity ?? null,
    generations: mappings,
  };
  return state;
}

function assertLegacyHighWaterAdvance(state, legacy) {
  if (
    legacy.manifest.releaseSequence < state.highWaterSequence ||
    (legacy.manifest.releaseSequence === state.highWaterSequence &&
      legacy.identity !== state.highWaterIdentity)
  ) {
    fail("The legacy updater high-water mark decreased or conflicted; refusing to continue.");
  }
}

async function reconcileLegacyHighWaterChange(state, current, legacy) {
  if (!current || !legacy || legacy.outputPath !== current.outputPath) {
    fail(
      "The legacy updater changed after migration; inspect the active profile before continuing.",
    );
  }
  const receipt = await uniqueReceiptForOutput(current.outputPath, legacy.identity);
  if (!receipt || manifestIdentity(receipt.manifest) !== legacy.identity) {
    fail(
      "The legacy updater changed to an ambiguous profile identity; manual recovery is required.",
    );
  }
  let mapping = state.generations.find((entry) => entry.generation === current.generation);
  if (mapping && mapping.outputPath !== current.outputPath) {
    fail(
      "The active Nix generation differs from its recorded output; manual recovery is required.",
    );
  }
  if (!mapping) {
    mapping = { generation: current.generation, outputPath: current.outputPath, identities: [] };
    state.generations.push(mapping);
  }
  if (!mapping.identities.includes(legacy.identity)) mapping.identities.push(legacy.identity);
  assertLegacyHighWaterAdvance(state, legacy);
  state.highWaterIdentity = legacy.identity;
  state.highWaterSequence = legacy.manifest.releaseSequence;
  state.legacyHighWaterIdentity = legacy.identity;
  await writeProfileState(state);
}

async function reconcileUnmappedCurrentGeneration(state, current, legacy) {
  if (!legacy || legacy.outputPath !== current.outputPath) {
    fail(
      "The active Nix generation was changed outside this updater; manual recovery is required.",
    );
  }
  const receipt = await uniqueReceiptForOutput(current.outputPath, legacy.identity);
  if (!receipt || manifestIdentity(receipt.manifest) !== legacy.identity) {
    fail("The active Nix generation has no unique signed receipt; manual recovery is required.");
  }
  assertLegacyHighWaterAdvance(state, legacy);
  state.generations.push({
    generation: current.generation,
    outputPath: current.outputPath,
    identities: [legacy.identity],
  });
  state.highWaterIdentity = legacy.identity;
  state.highWaterSequence = legacy.manifest.releaseSequence;
  state.legacyHighWaterIdentity = legacy.identity;
  await writeProfileState(state);
}

async function loadProfileState() {
  const generations = await profileGenerations();
  const current = generations.find((entry) => entry.current) ?? null;
  const legacy = await loadLegacyHighWater();
  const state = await loadProfileStateFile();
  if (!state) {
    const initialized = await initialProfileState(generations, current, legacy);
    await writeProfileState(initialized);
    return { state: initialized, current };
  }
  if (legacy?.identity !== (state.legacyHighWaterIdentity ?? null)) {
    await reconcileLegacyHighWaterChange(state, current, legacy);
  }
  if (current) {
    const mapping = state.generations.find((entry) => entry.generation === current.generation);
    if (mapping && mapping.outputPath !== current.outputPath) {
      fail(
        "The active Nix generation differs from its recorded output; manual recovery is required.",
      );
    }
    if (!mapping) await reconcileUnmappedCurrentGeneration(state, current, legacy);
  }
  return { state, current };
}

async function highWaterForState(state) {
  if (!state.highWaterIdentity) return null;
  const receipt = await loadReceipt(join(DATA_ROOT, "receipts", state.highWaterIdentity));
  if (receipt.manifest.releaseSequence !== state.highWaterSequence) {
    fail("Paseo updater high-water sequence differs from its signed release receipt.");
  }
  return { identity: state.highWaterIdentity, manifest: receipt.manifest };
}

async function commitProfileState(state) {
  await highWaterForState(state);
  await writeProfileState(state);
}

async function reconcileLegacyPending(pending, pendingPath) {
  if (!validReleaseIdentity(pending.identity) || typeof pending.outputPath !== "string") {
    fail("Pending activation record is invalid.");
  }
  await finishPendingActivation(pending, {
    loadReceipt: (identity) => loadReceipt(join(DATA_ROOT, "receipts", identity)),
    activeOutputPath: () => activeOutputPath(),
    writeHighWater: async ({ identity, outputPath }) => {
      const legacy = await loadLegacyHighWater();
      const receipt = await loadReceipt(join(DATA_ROOT, "receipts", identity));
      if (receipt.manifest.macOS.outputPath !== outputPath) {
        fail("Pending legacy activation differs from its signed release receipt.");
      }
      if (legacy && receipt.manifest.releaseSequence < legacy.manifest.releaseSequence) {
        fail("Pending legacy activation would decrease the high-water mark.");
      }
      await writeJson(join(DATA_ROOT, "high-water.json"), { identity, outputPath });
    },
    clearPending: () => rm(pendingPath, { force: true }),
  });
}

function hasValidReactivationPending(pending) {
  if (pending.kind !== "native-reactivate") return true;
  return (
    Number.isSafeInteger(pending.fromGeneration) &&
    pending.fromGeneration !== pending.targetGeneration &&
    pending.highWaterIdentity === pending.targetIdentity &&
    Number.isSafeInteger(pending.highWaterSequence) &&
    pending.highWaterSequence > 0
  );
}

function hasValidPendingGeneration(pending) {
  if (
    pending.fromGeneration !== null &&
    (!Number.isSafeInteger(pending.fromGeneration) || pending.fromGeneration < 1)
  ) {
    return false;
  }
  if (pending.kind.startsWith("metadata-")) {
    return (
      Number.isSafeInteger(pending.fromGeneration) && validReleaseIdentity(pending.fromIdentity)
    );
  }
  const validTargetGeneration =
    pending.kind === "native-activate"
      ? pending.targetGeneration === undefined ||
        (Number.isSafeInteger(pending.targetGeneration) && pending.targetGeneration >= 1)
      : Number.isSafeInteger(pending.targetGeneration) && pending.targetGeneration >= 1;
  const validGenerationOrder =
    pending.kind !== "native-rollback" ||
    (Number.isSafeInteger(pending.fromGeneration) &&
      pending.targetGeneration < pending.fromGeneration);
  const validFromProfile =
    pending.fromGeneration === null
      ? pending.fromOutputPath === null && pending.fromIdentity === null
      : typeof pending.fromOutputPath === "string" &&
        /^\/nix\/store\/[a-z0-9]{32}-paseo-desktop-[^/]+$/.test(pending.fromOutputPath) &&
        validReleaseIdentity(pending.fromIdentity);
  return (
    validTargetGeneration &&
    validGenerationOrder &&
    validFromProfile &&
    hasValidReactivationPending(pending)
  );
}

function validatePendingProfileOperation(pending) {
  const kinds = [
    "metadata-activate",
    "metadata-rollback",
    "native-activate",
    "native-rollback",
    "native-reactivate",
  ];
  if (
    pending.schemaVersion !== 1 ||
    !kinds.includes(pending.kind) ||
    !validReleaseIdentity(pending.targetIdentity) ||
    typeof pending.targetOutputPath !== "string" ||
    !/^\/nix\/store\/[a-z0-9]{32}-paseo-desktop-[^/]+$/.test(pending.targetOutputPath) ||
    !hasValidPendingGeneration(pending)
  ) {
    fail("Pending profile operation has invalid generation or output metadata.");
  }
}

async function reconcileMetadataIntent(pending, target, pendingPath) {
  const { state, current } = await loadProfileState();
  if (!current || current.generation !== pending.fromGeneration) {
    fail("The profile changed during an interrupted metadata update; manual recovery is required.");
  }
  const mapping = selectMappedGeneration(state, current.generation, current.outputPath);
  if (current.outputPath !== pending.targetOutputPath) {
    fail("The profile identity changed during an interrupted metadata update.");
  }
  if (mapping.identities.at(-1) !== pending.targetIdentity) {
    const updated = applyMetadataIntent(state, pending, target.manifest.releaseSequence);
    await commitProfileState(updated);
  }
  await rm(pendingPath, { force: true });
}

function validateUnchangedNativeIntent(state, pending, target) {
  if (pending.kind === "native-reactivate") {
    assertNativeReactivationState(state, pending, target.manifest);
  }
  if (pending.fromGeneration === null) {
    if (state.generations.length > 0) {
      fail("The initial profile activation intent conflicts with existing generation state.");
    }
    return;
  }
  const from = state.generations.find((entry) => entry.generation === pending.fromGeneration);
  if (
    !from ||
    from.outputPath !== pending.fromOutputPath ||
    (from.identities.at(-1) ?? null) !== (pending.fromIdentity ?? null)
  ) {
    fail("The unchanged profile no longer matches the recorded signed identity.");
  }
}

function stateAfterNativeReactivation(state, pending, current, target) {
  assertNativeReactivationState(state, pending, target.manifest);
  const mapping = selectMappedGeneration(state, current.generation, current.outputPath);
  if (
    current.generation !== pending.targetGeneration ||
    current.outputPath !== pending.targetOutputPath ||
    mapping.identities.at(-1) !== pending.targetIdentity
  ) {
    fail("Reactivation did not return to the exact retained signed Nix generation.");
  }
  return state;
}

function stateAfterNativeIntent(state, pending, current, target) {
  const existing = state.generations.find((entry) => entry.generation === current.generation);
  if (existing && existing.outputPath !== current.outputPath) {
    fail("The target Nix generation conflicts with its signed release mapping.");
  }
  if (pending.kind === "native-reactivate") {
    return stateAfterNativeReactivation(state, pending, current, target);
  }
  if (
    pending.kind === "native-activate" &&
    existing?.identities.at(-1) === pending.targetIdentity &&
    state.highWaterIdentity === pending.targetIdentity &&
    state.highWaterSequence === target.manifest.releaseSequence
  ) {
    return state;
  }
  if (
    pending.kind === "native-rollback" &&
    existing?.identities.at(-1) !== pending.targetIdentity
  ) {
    fail("The rolled-back generation does not match its previously recorded signed identity.");
  }
  if (
    pending.kind === "native-activate" &&
    target.manifest.releaseSequence <= state.highWaterSequence
  ) {
    fail("Interrupted activation would not advance the signed release high-water mark.");
  }
  const identities = existing?.identities ?? [];
  if (identities.at(-1) !== pending.targetIdentity) identities.push(pending.targetIdentity);
  const updated = {
    ...state,
    generations: [
      ...state.generations.filter((entry) => entry.generation !== current.generation),
      { generation: current.generation, outputPath: current.outputPath, identities },
    ],
  };
  if (pending.kind === "native-activate") {
    updated.highWaterIdentity = pending.targetIdentity;
    updated.highWaterSequence = target.manifest.releaseSequence;
  }
  return updated;
}

export async function commitRecoveredNativeIntent(pending, current, target, adapters) {
  const state = await adapters.loadState();
  const updated = stateAfterNativeIntent(state, pending, current, target);
  await adapters.commitState(updated);
  await adapters.clearPending();
}

async function reconcileNativeIntent(pending, target, pendingPath) {
  const state = await loadProfileStateFile();
  const generations = await profileGenerations();
  const current = generations.find((entry) => entry.current) ?? null;
  if (!state)
    fail("An interrupted native update has no identity state; manual recovery is required.");
  const outcome = recoverNativeIntent(pending, current);
  if (outcome === "unchanged") {
    validateUnchangedNativeIntent(state, pending, target);
    await rm(pendingPath, { force: true });
    return;
  }
  if (!current) fail("The managed profile disappeared after a recorded native switch.");
  await commitRecoveredNativeIntent(pending, current, target, {
    loadState: async () => state,
    commitState: commitProfileState,
    clearPending: () => rm(pendingPath, { force: true }),
  });
}

async function reconcilePendingActivation() {
  const pendingPath = join(DATA_ROOT, "pending-activation.json");
  let pending;
  try {
    pending = JSON.parse(await readFile(pendingPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (!pending.schemaVersion) {
    await reconcileLegacyPending(pending, pendingPath);
    return;
  }
  validatePendingProfileOperation(pending);
  const target = await loadReceipt(join(DATA_ROOT, "receipts", pending.targetIdentity));
  if (target.manifest.macOS.outputPath !== pending.targetOutputPath) {
    fail("Pending profile identity differs from its signed release receipt.");
  }
  if (pending.kind === "native-reactivate") {
    if (pending.highWaterSequence !== target.manifest.releaseSequence) {
      fail("Pending reactivation sequence differs from its signed release receipt.");
    }
    const fromReceipt = await loadReceipt(join(DATA_ROOT, "receipts", pending.fromIdentity));
    assertNativeReactivationReceipts(pending, fromReceipt, target);
    await verifyImportedClosure(target.manifest, target.nixManifestBytes);
  }
  if (pending.kind.startsWith("metadata-")) {
    await reconcileMetadataIntent(pending, target, pendingPath);
  } else {
    await reconcileNativeIntent(pending, target, pendingPath);
  }
}

async function currentReceipt() {
  await reconcilePendingActivation();
  const { state, current } = await loadProfileState();
  if (!current) {
    return { outputPath: null, receipt: null, generation: null, state };
  }
  const mapping = selectMappedGeneration(state, current.generation, current.outputPath);
  const identity = mapping.identities.at(-1);
  const receipt = await loadReceipt(join(DATA_ROOT, "receipts", identity));
  return { outputPath: current.outputPath, receipt, generation: current.generation, state };
}

function releaseSummary(receipt) {
  if (!receipt) return null;
  const { manifest } = receipt;
  return {
    releaseTag: manifest.releaseTag,
    packageVersion: manifest.packageVersion,
    releaseSequence: manifest.releaseSequence,
    outputPath: manifest.macOS.outputPath,
  };
}

async function stagedReceipt(activeReceipt) {
  let staged;
  try {
    staged = JSON.parse(await readFile(join(DATA_ROOT, "staged.json"), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (typeof staged.identity !== "string" || !/^[a-f0-9]{40}-[1-9][0-9]*$/.test(staged.identity)) {
    fail("Staged release record is invalid.");
  }
  const receipt = await loadReceipt(join(DATA_ROOT, "receipts", staged.identity));
  if (staged.outputPath !== receipt.manifest.macOS.outputPath) {
    fail("Staged release output path differs from the signed manifest.");
  }
  if (
    activeReceipt &&
    manifestIdentity(receipt.manifest) === manifestIdentity(activeReceipt.manifest)
  ) {
    return null;
  }
  return releaseSummary(receipt);
}

async function printStatus() {
  assertMacArm();
  await ensureDataRoot();
  const { outputPath, receipt, state } = await currentReceipt();
  const highWater = await highWaterForState(state);
  const staged = await stagedReceipt(receipt);
  if (!outputPath) {
    emitResult(
      {
        action: "status",
        active: null,
        staged,
        highWaterSequence: highWater?.manifest.releaseSequence ?? 0,
      },
      "No managed Paseo profile is active.",
    );
    return;
  }
  if (!receipt) {
    emitResult(
      {
        action: "status",
        active: null,
        staged,
        highWaterSequence: highWater?.manifest.releaseSequence ?? 0,
        message: `Managed profile contains an unrecognized output: ${outputPath}`,
      },
      `Managed profile contains an unrecognized output: ${outputPath}`,
    );
    return;
  }
  const active = releaseSummary(receipt);
  emitResult(
    {
      action: "status",
      active,
      staged,
      highWaterSequence: highWater?.manifest.releaseSequence ?? receipt.manifest.releaseSequence,
    },
    `Active ${receipt.manifest.releaseTag} ${receipt.manifest.packageVersion} (sequence ${receipt.manifest.releaseSequence})\nHighest activated sequence ${highWater?.manifest.releaseSequence ?? receipt.manifest.releaseSequence}\n${outputPath}`,
  );
}

async function rollbackProfile() {
  assertMacArm();
  await ensureDataRoot();
  await reconcilePendingActivation();
  const { outputPath: before, generation, receipt, state } = await currentReceipt();
  if (!before || !generation || !receipt) {
    fail("There is no managed Paseo profile to roll back.");
  }
  const mapping = selectMappedGeneration(state, generation, before);
  if (mapping.identities.at(-1) !== manifestIdentity(receipt.manifest)) {
    fail("The active Nix generation does not have an exact signed identity mapping.");
  }
  const highWater = await highWaterForState(state);
  if (mapping.identities.length > 1) {
    const targetIdentity = mapping.identities.at(-2);
    const target = await loadReceipt(join(DATA_ROOT, "receipts", targetIdentity));
    const pendingPath = join(DATA_ROOT, "pending-activation.json");
    await writeJson(pendingPath, {
      schemaVersion: 1,
      kind: "metadata-rollback",
      fromGeneration: generation,
      fromIdentity: manifestIdentity(receipt.manifest),
      targetIdentity,
      targetOutputPath: before,
    });
    mapping.identities.pop();
    await commitProfileState(state);
    await rm(pendingPath, { force: true });
    emitResult(
      {
        action: "rollback",
        active: releaseSummary(target),
        highWaterSequence: highWater?.manifest.releaseSequence ?? 0,
        binaryChanged: false,
        message: "Release identity rolled back; the Nix binary generation did not change.",
      },
      `Rolled back release identity to ${target.manifest.releaseTag}; the Nix binary did not change.`,
    );
    return;
  }

  const generations = await profileGenerations();
  const ordered = [...generations].sort((left, right) => left.generation - right.generation);
  const currentIndex = ordered.findIndex((entry) => entry.generation === generation);
  const previous = ordered[currentIndex - 1];
  if (!previous) fail("There is no previous Nix profile generation.");
  const targetMapping = state.generations.find((entry) => entry.generation === previous.generation);
  const targetIdentity = targetMapping?.identities.at(-1);
  if (!targetMapping || targetMapping.outputPath !== previous.outputPath || !targetIdentity) {
    fail("The previous Nix generation has no exact signed release mapping; refusing rollback.");
  }
  const target = await loadReceipt(join(DATA_ROOT, "receipts", targetIdentity));
  if (target.manifest.macOS.outputPath !== previous.outputPath) {
    fail("The previous Nix generation mapping differs from its signed release receipt.");
  }
  const pendingPath = join(DATA_ROOT, "pending-activation.json");
  await writeJson(pendingPath, {
    schemaVersion: 1,
    kind: "native-rollback",
    fromGeneration: generation,
    fromOutputPath: before,
    fromIdentity: manifestIdentity(receipt.manifest),
    targetGeneration: previous.generation,
    targetIdentity,
    targetOutputPath: previous.outputPath,
  });
  nixEnv(["--rollback", "--profile", ACTIVE_PROFILE]);
  const afterGenerations = await profileGenerations();
  const after = afterGenerations.find((entry) => entry.current);
  if (
    !after ||
    after.generation !== previous.generation ||
    after.outputPath !== previous.outputPath
  ) {
    fail("Nix profile rollback did not select the exact verified prior generation.");
  }
  await rm(pendingPath, { force: true });
  emitResult(
    {
      action: "rollback",
      active: releaseSummary(target),
      highWaterSequence: highWater?.manifest.releaseSequence ?? 0,
      binaryChanged: true,
    },
    `Rolled back the binary profile to ${target.manifest.releaseTag}.`,
  );
}

async function assertNoStagedRelease() {
  try {
    await lstat(join(DATA_ROOT, "staged.json"));
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  fail("Cannot reactivate the highest release while another release is staged.");
}

async function reactivateHighWater() {
  assertMacArm();
  await ensureDataRoot();
  await assertNoStagedRelease();
  await reconcilePendingActivation();

  const current = await currentReceipt();
  if (!current.receipt || !current.generation) {
    fail("There is no verified active managed generation to reactivate from.");
  }
  const highWater = await highWaterForState(current.state);
  if (!highWater) fail("No previously activated release is recorded.");
  const receipt = await loadReceipt(join(DATA_ROOT, "receipts", highWater.identity));
  const target = selectHighWaterReactivationTarget(
    current.state,
    current,
    await profileGenerations(),
    receipt,
  );
  if (!target) {
    emitResult(
      {
        action: "reactivate-high-water",
        active: releaseSummary(receipt),
        staged: null,
        highWaterSequence: highWater.manifest.releaseSequence,
        generation: current.generation,
        binaryChanged: false,
        message: "The highest activated release is already active.",
      },
      `The highest activated release ${receipt.manifest.releaseTag} is already active.`,
    );
    return;
  }
  await verifyImportedClosure(receipt.manifest, receipt.nixManifestBytes);

  const pendingPath = join(DATA_ROOT, "pending-activation.json");
  const pending = {
    schemaVersion: 1,
    kind: "native-reactivate",
    fromGeneration: current.generation,
    fromOutputPath: current.outputPath,
    fromIdentity: manifestIdentity(current.receipt.manifest),
    targetGeneration: target.generation,
    targetIdentity: target.identity,
    targetOutputPath: target.outputPath,
    highWaterIdentity: highWater.identity,
    highWaterSequence: highWater.manifest.releaseSequence,
  };
  assertNativeReactivationState(current.state, pending, receipt.manifest);
  await writeJson(pendingPath, pending);
  setProfile(ACTIVE_PROFILE, target.outputPath);

  const afterGenerations = await profileGenerations();
  const after = afterGenerations.find((entry) => entry.current);
  if (!after || after.generation !== target.generation || after.outputPath !== target.outputPath) {
    fail("Nix did not select the exact retained high-water generation.");
  }
  await commitRecoveredNativeIntent(pending, after, receipt, {
    loadState: loadProfileStateFile,
    commitState: commitProfileState,
    clearPending: () => rm(pendingPath, { force: true }),
  });
  emitResult(
    {
      action: "reactivate-high-water",
      active: releaseSummary(receipt),
      staged: null,
      highWaterSequence: highWater.manifest.releaseSequence,
      generation: after.generation,
      binaryChanged: true,
      message: "The existing highest release was selected; running processes were left untouched.",
    },
    `Reactivated ${receipt.manifest.releaseTag} in Nix generation ${after.generation}. Any already-running Paseo process was left untouched.`,
  );
}

/** Explicit local-only recovery; the caller owns the common outer operation lock. */
export async function runLegacyRecovery(command, json = false) {
  JSON_OUTPUT = json;
  if (!["status", "rollback", "reactivate-high-water"].includes(command)) {
    fail("Legacy recovery permits only local status, rollback, or high-water reactivation.");
  }
  assertMacArm();
  await ensureDataRoot();
  if (command === "status") return printStatus();
  if (command === "rollback") return rollbackProfile();
  return reactivateHighWater();
}

/** Read-only migration input. Never reconcile a journal or rewrite V1 metadata here. */
export async function readLegacyRecoverySnapshot() {
  try {
    await lstat(join(DATA_ROOT, "pending-activation.json"));
    fail("A legacy activation journal requires explicit legacy-status recovery before migration.");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const generations = await profileGenerations();
  const current = generations.find((entry) => entry.current);
  if (!current) return null;
  const state = await loadProfileStateFile();
  let receipt;
  if (state) {
    const mapping = selectMappedGeneration(state, current.generation, current.outputPath);
    receipt = await loadReceipt(join(DATA_ROOT, "receipts", mapping.identities.at(-1)));
  } else {
    const highWater = await loadLegacyHighWater();
    receipt = await uniqueReceiptForOutput(
      current.outputPath,
      highWater?.outputPath === current.outputPath ? highWater.identity : null,
    );
  }
  if (!receipt || receipt.manifest.macOS.outputPath !== current.outputPath) {
    fail("Manual migration requires an exact verified legacy generation and receipt.");
  }
  return {
    target: {
      lineage: "legacy-v1",
      generation: current.generation,
      identity: manifestIdentity(receipt.manifest),
      outputPath: current.outputPath,
    },
    receipt,
  };
}

// Shared mechanisms take explicit paths/assets. Legacy state policy stays above.
export {
  assertMacArm,
  assertApiAsset,
  assetFromRelease,
  releaseAssetBytes,
  downloadAsset,
  fetchHttps,
  assertFreeSpace,
  atomicWrite,
  writeJson,
  profileGenerations,
  nix,
  nixEnv,
  nixOptions,
  isNixClosureEntry,
  loadReceipt as loadLegacyReceipt,
  verifyImportedClosure as verifyLegacyImportedClosure,
};
