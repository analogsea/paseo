import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadAsset } from "../../scripts/paseo-nix-update-legacy.mjs";
import {
  extractNixCacheTar,
  fetchMetadata,
  localCacheCopyArgs,
  localCacheCopySignaturesArgs,
  macArtifact,
  releaseDownloadUrl,
  validateNixArtifactClosure,
  verifiedReleaseForTag,
} from "../../scripts/paseo-nix-update.mjs";
import { readReleaseKeyOnlyClosure, smokeBaselineTag } from "./release-mac-smoke.mjs";

export function assertBaselineDecoderClosure(installed, signed, decoderPath) {
  const installedPaths = new Set(installed.map(({ path }) => path));
  assert.ok(installedPaths.has(decoderPath), "The imported closure omits the baseline decoder");
  assert.deepEqual(
    installed,
    signed.filter(({ path }) => installedPaths.has(path)),
    "The imported decoder closure differs from the signed baseline",
  );
}

async function main() {
  const decoderPath = execFileSync(
    "nix",
    ["eval", "--raw", "--no-update-lock-file", ".#desktop.updaterZstd.outPath"],
    { encoding: "utf8" },
  );
  const tag = await smokeBaselineTag(process.env.VERSION);
  const { manifest } = await verifiedReleaseForTag(tag);
  const artifact = macArtifact(manifest);
  const closure = validateNixArtifactClosure(
    await fetchMetadata(releaseDownloadUrl(tag, artifact.closureManifest.name), "baseline closure"),
    artifact,
    manifest,
  );
  if (!closure.closure.some(({ path }) => path === decoderPath)) {
    console.log(`The desktop decoder ${decoderPath} is new since ${tag}.`);
    return;
  }

  // The updater reuses valid store paths from the installed release. Use the same
  // signed bytes when the decoder derivation is unchanged across releases.
  const scratch = await mkdtemp(join(process.env.RUNNER_TEMP, "paseo-baseline-decoder-"));
  try {
    const archive = join(scratch, artifact.name);
    const cache = join(scratch, "cache");
    await downloadAsset(
      { name: artifact.name, url: releaseDownloadUrl(tag, artifact.name), size: artifact.bytes },
      archive,
      {
        expectedBytes: artifact.bytes,
        expectedSha256: artifact.sha256,
        maxBytes: artifact.bytes,
        signal: AbortSignal.timeout(300_000),
      },
    );
    await extractNixCacheTar(archive, cache);
    execFileSync("nix", localCacheCopyArgs(cache, decoderPath), { stdio: "inherit" });
    execFileSync("nix", localCacheCopySignaturesArgs(cache, decoderPath), { stdio: "inherit" });
    assertBaselineDecoderClosure(
      readReleaseKeyOnlyClosure([decoderPath]),
      closure.closure,
      decoderPath,
    );
    console.log(`Reused the signed desktop decoder ${decoderPath} from ${tag}.`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
