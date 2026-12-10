// Builds, signs and verifies the signed release manifest for release.yml.
//   node release-manifest.mjs build <assets dir>   writes primary and desktop .json/.sig inventories
//   node release-manifest.mjs notes <version>      prints the CHANGELOG.fork.md section
// build reads VERSION, SOURCE_SHA, UPSTREAM_BASE, MAC_OUTPUT_PATH, APK_VERSION_CODE,
// APK_CERT_SHA256 and PASEO_RELEASE_MANIFEST_PRIVATE_KEY from the environment.
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { forkReleaseTag } from "../../packages/protocol/src/fork-version.ts";
import {
  PASEO_RELEASE_MANIFEST_KEY_ID,
  PASEO_RELEASE_MANIFEST_PUBLIC_KEY_BASE64URL,
} from "../../packages/protocol/src/release-manifest.ts";
import {
  FORK_RELEASE_LINEAGE,
  FORK_RELEASE_REPOSITORY,
  serializeForkReleaseManifest,
} from "../../packages/protocol/src/release-manifest-v2.ts";
import {
  validateNixArtifactClosure,
  verifyReleaseManifestBytes,
} from "../../scripts/paseo-nix-update.mjs";
import { validateDesktopReleaseManifest } from "../../packages/protocol/src/desktop-release-manifest.ts";
import { verifyDesktopReleaseBytes } from "../../scripts/desktop-release.mjs";
import { MANIFEST_ASSET, releaseAssets, SIGNATURE_ASSET } from "./release-assets.mjs";

export function describeAsset(name, bytes) {
  return { name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** Returns the canonical manifest bytes; throws unless the protocol validator accepts them. */
export function releaseManifestBytes({ version, sourceSha, upstreamBase, mac, android }) {
  const manifest = {
    schemaVersion: 3,
    keyId: PASEO_RELEASE_MANIFEST_KEY_ID,
    repository: FORK_RELEASE_REPOSITORY,
    lineage: FORK_RELEASE_LINEAGE,
    version,
    sourceSha,
    upstreamBase,
    releaseTag: forkReleaseTag(version),
    artifacts: [
      {
        platform: "macos",
        arch: "arm64",
        kind: "nix-desktop",
        ...mac.archive,
        system: "aarch64-darwin",
        outputPath: mac.outputPath,
        closureManifest: mac.closureManifest,
      },
      {
        platform: "android",
        arch: "arm64",
        kind: "apk",
        ...android.apk,
        abi: "arm64-v8a",
        packageId: "sh.paseo.iexalt",
        versionCode: android.versionCode,
        signingCertificateSha256: android.signingCertificateSha256,
      },
    ],
  };
  return Buffer.from(serializeForkReleaseManifest(manifest));
}

/** Detached Ed25519 signature over the exact bytes, as 86 base64url characters. */
export function signManifest(
  bytes,
  privateKeyPem,
  publicPin = PASEO_RELEASE_MANIFEST_PUBLIC_KEY_BASE64URL,
  verifyBytes = verifyReleaseManifestBytes,
) {
  const key = createPrivateKey(privateKeyPem);
  assert.equal(key.asymmetricKeyType, "ed25519", "Release manifest key must be Ed25519");
  assert.equal(
    createPublicKey(key).export({ format: "jwk" }).x,
    publicPin,
    "Release manifest key does not match the pinned public key",
  );
  const signature = Buffer.from(sign(null, bytes, key).toString("base64url"));
  assert.equal(signature.length, 86);
  // Verify with the client's own verifier and validator before anything is uploaded.
  verifyBytes(bytes, signature, publicPin);
  return signature;
}

/** The body of `## [version]` up to the next release heading. */
export function changelogSection(changelog, version) {
  const lines = changelog.split("\n");
  const heading = new RegExp(`^## \\[?${version.replaceAll(".", "\\.")}\\]?[ (]`);
  const start = lines.findIndex((line) => heading.test(line));
  assert.ok(start >= 0, `CHANGELOG.fork.md has no section for ${version}`);
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  const body = lines
    .slice(start + 1, end < 0 ? undefined : end)
    .join("\n")
    .trim();
  assert.ok(body, `CHANGELOG.fork.md section for ${version} is empty`);
  return `${body}\n`;
}

export function desktopManifestBytes(primaryBytes, { windows, linux }) {
  const primary = JSON.parse(primaryBytes);
  const { schemaVersion: _schema, artifacts: _artifacts, ...identity } = primary;
  const manifest = {
    schemaVersion: 1,
    ...identity,
    primaryManifestSha256: createHash("sha256").update(primaryBytes).digest("hex"),
    artifacts: [windows, ...linux],
  };
  validateDesktopReleaseManifest(manifest, primary);
  return Buffer.from(`${JSON.stringify(manifest)}\n`);
}

export function buildReleaseManifests(
  directory,
  env,
  publicPin = PASEO_RELEASE_MANIFEST_PUBLIC_KEY_BASE64URL,
) {
  const version = env.VERSION;
  const names = releaseAssets(version);
  const read = (name) => readFileSync(join(directory, name));
  const closureBytes = read(names.macClosure);
  const mac = {
    archive: describeAsset(names.macArchive, read(names.macArchive)),
    closureManifest: describeAsset(names.macClosure, closureBytes),
    outputPath: env.MAC_OUTPUT_PATH,
  };
  const bytes = releaseManifestBytes({
    version,
    sourceSha: env.SOURCE_SHA,
    upstreamBase: env.UPSTREAM_BASE,
    mac,
    android: {
      apk: describeAsset(names.apk, read(names.apk)),
      versionCode: Number(env.APK_VERSION_CODE),
      signingCertificateSha256: env.APK_CERT_SHA256,
    },
  });
  const macClosure = validateNixArtifactClosure(
    closureBytes,
    {
      ...mac.archive,
      system: "aarch64-darwin",
      outputPath: mac.outputPath,
      closureManifest: mac.closureManifest,
    },
    { sourceSha: env.SOURCE_SHA, version },
  );
  const { certificateSha1, ...signedApp } = macClosure.signedApp;
  assert.match(certificateSha1, /^[a-f0-9]{40}$/);
  assert.deepEqual(signedApp, describeAsset(names.macSignedApp, read(names.macSignedApp)));
  const signature = signManifest(bytes, env.PASEO_RELEASE_MANIFEST_PRIVATE_KEY, publicPin);
  const installer = read(names.windowsInstaller);
  const desktopBytes = desktopManifestBytes(bytes, {
    windows: {
      platform: "windows",
      arch: "x64",
      kind: "nsis",
      ...describeAsset(names.windowsInstaller, installer),
      sha512: createHash("sha512").update(installer).digest("base64"),
    },
    linux: ["x64", "arm64"].map((arch) => {
      const archiveName = arch === "x64" ? names.linuxX64Archive : names.linuxArm64Archive;
      const closureName = arch === "x64" ? names.linuxX64Closure : names.linuxArm64Closure;
      const linuxClosureBytes = read(closureName);
      const closure = JSON.parse(linuxClosureBytes);
      const artifact = Object.assign(describeAsset(archiveName, read(archiveName)), {
        platform: "linux",
        arch,
        kind: "nix-desktop",
        system: arch === "x64" ? "x86_64-linux" : "aarch64-linux",
        outputPath: closure.outputPath,
        outputPaths: closure.outputPaths,
        closureManifest: describeAsset(closureName, linuxClosureBytes),
      });
      validateNixArtifactClosure(linuxClosureBytes, artifact, JSON.parse(bytes));
      assert.ok(
        artifact.outputPaths.every((output) =>
          closure.closure.some((entry) => entry.path === output),
        ),
        "Linux closure omits an output",
      );
      return artifact;
    }),
  });
  const desktopSignature = signManifest(
    desktopBytes,
    env.PASEO_RELEASE_MANIFEST_PRIVATE_KEY,
    publicPin,
    (data, sig, pin) => verifyDesktopReleaseBytes(data, sig, bytes, signature, pin),
  );
  writeFileSync(join(directory, names.desktopManifest), desktopBytes, { flag: "wx" });
  writeFileSync(join(directory, names.desktopSignature), desktopSignature, { flag: "wx" });
  writeFileSync(join(directory, MANIFEST_ASSET), bytes, { flag: "wx" });
  writeFileSync(join(directory, SIGNATURE_ASSET), signature, { flag: "wx" });
  process.stdout.write(bytes);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, argument] = process.argv.slice(2);
  if (command === "build") buildReleaseManifests(argument, process.env);
  else if (command === "notes")
    process.stdout.write(changelogSection(readFileSync("CHANGELOG.fork.md", "utf8"), argument));
  else throw new Error("Usage: release-manifest.mjs build <dir> | notes <version>");
}
