// Deletes old stable releases after release.yml publishes a new one; each holds about
// 2 GB of assets. Git tags, drafts and dry runs stay.
// Usage: node release-prune.mjs
// Env: VERSION (just published), GITHUB_REPOSITORY, GH_TOKEN with contents: write.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deltaBaseTags, listReleases } from "./release-mac-index.mjs";

// The next release makes deltas from DELTA_BASE_RELEASES of these, and updaters fall
// back to them when the latest release fails verification.
export const KEPT_RELEASES = 5;

/** Stable releases older than version and its KEPT_RELEASES - 1 predecessors. */
export function releasesToPrune(releases, version) {
  const tags = deltaBaseTags(releases, version, Infinity).slice(KEPT_RELEASES - 1);
  return tags.map(({ tag }) =>
    releases.find((release) => !release.draft && release.tag_name === tag),
  );
}

async function main() {
  const { VERSION: version, GITHUB_REPOSITORY: repository, GH_TOKEN: token } = process.env;
  const old = releasesToPrune(await listReleases(repository, token), version);
  for (const { id, tag_name: tag } of old) {
    const response = await fetch(`https://api.github.com/repos/${repository}/releases/${id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, 204, `GitHub returned HTTP ${response.status} deleting ${tag}`);
    console.log(`Deleted release ${tag}; its git tag stays.`);
  }
  console.log(`Pruned ${old.length} releases.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
