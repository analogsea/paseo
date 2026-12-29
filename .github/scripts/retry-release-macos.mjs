import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { compareForkVersions, forkVersionFromTag } from "../../scripts/fork-version.mjs";
import {
  allocationRetry,
  isReleaseRun,
  maxRetries,
  positive,
  releasePath,
  sha,
} from "./release-recovery.mjs";

const repository = "repos/analogsea/paseo";

function github(endpoint, ...args) {
  try {
    return execFileSync("gh", ["api", `${repository}/${endpoint}`, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 20_000,
    });
  } catch {
    throw new Error(`GitHub API request failed for ${endpoint}.`);
  }
}

const read = (endpoint) => JSON.parse(github(endpoint));
const pages = (endpoint) => JSON.parse(github(endpoint, "--paginate", "--slurp"));

export async function inspectAttempt(run, history = false) {
  const jobPages = pages(`actions/runs/${run.id}/jobs?filter=all&per_page=100`);
  const jobs = jobPages.flatMap((page) => page.jobs);
  if (jobPages.length === 0 || jobPages.some((page) => page.total_count !== jobs.length))
    return { reason: "GitHub did not return a complete release job history." };
  return allocationRetry({
    run,
    jobs: history ? jobs.filter((job) => job.run_attempt <= run.run_attempt) : jobs,
    readAnnotations: (id) => pages(`check-runs/${id}/annotations?per_page=100`).flat(),
  });
}

function releaseBindingProblem(run, source, tag) {
  // The completed resolver stays out of the rerun. Its persisted outputs pin
  // the source for the Mac job and the eventual publication.
  if (tag === `paseo-dryrun-${run.id}`) {
    if (source !== run.head_sha) return "The dry-run source does not match its workflow revision.";
  } else {
    if (!/^paseo-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag))
      return "The original release tag could not be verified.";
    const latest = read("releases/latest").tag_name;
    if (compareForkVersions(forkVersionFromTag(tag), forkVersionFromTag(latest)) <= 0)
      return "The release tag is no newer than the published latest release.";
    if (read(`commits/${tag}`).sha !== source)
      return "The release tag no longer points to the original source.";
  }
  return null;
}

async function retry({ runId, attempt, source, tag }) {
  if (!positive(runId) || !positive(attempt) || !sha(source) || typeof tag !== "string")
    return "Invalid release retry inputs.";

  const endpoint = `actions/runs/${runId}`;
  function bound(run) {
    return isReleaseRun(run) && run.id === runId && run.run_attempt === attempt;
  }
  const deadline = Date.now() + 90_000;
  let run = read(endpoint);
  while (bound(run) && run.status === "in_progress" && Date.now() < deadline) {
    await delay(5_000);
    run = read(endpoint);
  }
  if (!bound(run) || run.status !== "completed")
    return "The requested release attempt is stale or did not reach completion.";

  const { jobId, reason } = await inspectAttempt(run);
  if (!jobId) return reason;

  // Read the original definition as data. The checked-out default branch
  // defines the job graph that the tests and retry policy account for.
  const trusted = execFileSync("git", ["rev-parse", `HEAD:${releasePath}`], {
    encoding: "utf8",
  }).trim();
  const original = read(`contents/${releasePath}?ref=${run.head_sha}`);
  if (original.sha !== trusted)
    return "The release workflow differs from the reviewed retry job graph.";

  const bindingProblem = releaseBindingProblem(run, source, tag);
  if (bindingProblem) return bindingProblem;

  // The retry workflow serializes by run ID. Re-read the live attempt after
  // checking its evidence so a queued duplicate cannot act on an old job ID.
  const live = read(endpoint);
  if (
    !bound(live) ||
    live.status !== "completed" ||
    live.conclusion !== run.conclusion ||
    live.head_sha !== run.head_sha
  )
    return "The release attempt changed before the retry could be requested.";
  github(`actions/jobs/${jobId}/rerun`, "--method", "POST");
  return `Requested retry ${attempt} of ${maxRetries} for the cancelled Mac job.`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let summary;
  try {
    const { RELEASE_RUN_ID: id, RELEASE_ATTEMPT: attempt } = process.env;
    if (!/^[1-9][0-9]*$/.test(id ?? "") || !/^[1-9][0-9]*$/.test(attempt ?? "")) {
      throw new Error("Invalid release run ID or attempt.");
    }
    summary = await retry({
      runId: Number(id),
      attempt: Number(attempt),
      source: process.env.RELEASE_SOURCE,
      tag: process.env.RELEASE_TAG,
    });
  } catch (error) {
    summary = `Stopped. ${error.message}`;
  }
  console.log(summary);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
}
