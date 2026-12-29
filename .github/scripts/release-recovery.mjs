// Release recovery policy shared by the workflow and release skill.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const sha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
export const positive = (value) => Number.isSafeInteger(value) && value > 0;
const allocation = "The job was not acquired by Runner of type hosted even after multiple attempts";

function outsideGrant(g, s) {
  return (
    !g ||
    !s ||
    g.repository !== "analogsea/paseo" ||
    s.repository !== g.repository ||
    !["combined", "release-only"].includes(g.scope) ||
    s.scope !== g.scope ||
    (g.scope === "combined" && !sha(g.target)) ||
    s.target !== g.target ||
    typeof g.version !== "string" ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(g.version) ||
    s.version !== g.version ||
    s.hold !== false ||
    s.scopeChanged !== false ||
    s.riskChanged !== false ||
    s.signingChange !== false ||
    s.withinBudget !== true ||
    !Array.isArray(g.actions)
  );
}
export const releasePath = ".github/workflows/release.yml";
export const macJob = "Build, sign and smoke-test macOS";
export const handoffJob = "Request macOS allocation retry";
export const maxRetries = 6;
const publicationJobs = [
  "Publish release",
  "Upload dry-run draft",
  "needs.resolve.outputs.publish == 'true' && 'Publish release' || 'Upload dry-run draft'",
];
const prerequisites = [
  "Resolve release identity",
  "Build and sign Linux Nix closure (arm64)",
  "Build and sign Linux Nix closure (x64)",
  "Install and launch Linux closure on a fresh runner (arm64)",
  "Install and launch Linux closure on a fresh runner (x64)",
  "Build and smoke-test Windows x64 installer",
  "Build unsigned Android APK",
  "Sign Android APK",
  "Make APK deltas from recent releases",
];

export function isReleaseRun(run) {
  return (
    positive(run?.id) &&
    positive(run.run_attempt) &&
    run.repository?.full_name === "analogsea/paseo" &&
    run.head_repository?.full_name === run.repository.full_name &&
    run.event === "workflow_dispatch" &&
    run.head_branch === "dev" &&
    run.path === releasePath &&
    sha(run.head_sha)
  );
}

function unassigned(job) {
  return (
    job.runner_id === 0 &&
    job.runner_name === "" &&
    Array.isArray(job.steps) &&
    job.steps.length === 0
  );
}

// GitHub gives each job execution a new ID. Combine the effective jobs from
// all attempts, keeping every publication execution for the replay check.
function releaseJobHistory(run, jobs) {
  const allowedJobs = new Set([...prerequisites, macJob, handoffJob, ...publicationJobs]);
  const current = new Map();
  const seen = new Set();
  for (const job of jobs) {
    const { name, run_attempt: attempt } = job;
    const key = `${attempt}:${name}`;
    if (
      !allowedJobs.has(name) ||
      !positive(job.id) ||
      job.run_id !== run.id ||
      job.head_sha !== run.head_sha ||
      !positive(attempt) ||
      attempt > run.run_attempt ||
      job.status !== "completed" ||
      typeof job.conclusion !== "string" ||
      seen.has(key)
    ) {
      return { reason: "The release job history could not be verified." };
    }
    seen.add(key);
    if (
      publicationJobs.includes(name) &&
      (job.conclusion !== "skipped" || !Array.isArray(job.steps) || job.steps.length !== 0)
    ) {
      return { reason: "A publication job was already eligible to execute." };
    }
    if ((current.get(name)?.run_attempt ?? 0) < attempt) current.set(name, job);
  }
  return { current };
}

export async function allocationRetry({ run, jobs, readAnnotations }) {
  if (
    !isReleaseRun(run) ||
    run.status !== "completed" ||
    !Array.isArray(jobs) ||
    jobs.includes(null)
  )
    return { reason: "The bound release attempt could not be verified." };
  if (run.conclusion !== "failure")
    return { reason: "The release attempt did not fail. Cancelled runs are excluded." };
  if (run.run_attempt > maxRetries) return { reason: "The six-retry limit has been reached." };

  const { current, reason } = releaseJobHistory(run, jobs);
  if (!current) return { reason };

  const mac = current.get(macJob);
  if (mac?.run_attempt !== run.run_attempt || mac.conclusion !== "cancelled")
    return { reason: "The Mac job was not cancelled in this attempt." };
  if (!unassigned(mac)) {
    return {
      reason: "The Mac job had a runner or steps, or its allocation evidence was unavailable.",
    };
  }
  // A previous execution could already have uploaded the Mac artifact.
  if (
    jobs.some(
      (job) =>
        job.name === macJob && job !== mac && (job.conclusion !== "cancelled" || !unassigned(job)),
    )
  ) {
    return { reason: "An earlier Mac job may have executed or uploaded an artifact." };
  }
  try {
    const annotations = await readAnnotations(mac.id);
    if (
      !Array.isArray(annotations) ||
      !annotations.some(
        (item) => item?.annotation_level === "failure" && item.message === allocation,
      )
    ) {
      return { reason: "The Mac job is missing the hosted-runner acquisition annotation." };
    }
  } catch {
    return { reason: "The Mac job annotations could not be read from GitHub." };
  }

  if (!publicationJobs.some((name) => current.get(name)?.run_attempt === run.run_attempt))
    return { reason: "The skipped publication job could not be verified in this attempt." };

  const blocked = prerequisites.filter((name) => current.get(name)?.conclusion !== "success");
  if (blocked.length)
    return { reason: "Missing or unsuccessful release jobs: " + blocked.join(", ") + "." };

  return { jobId: mac.id };
}

export function nextAction({ grant: g, state: s }) {
  if (outsideGrant(g, s)) return "pause";
  const permitted = (action) => (g.actions.includes(action) ? action : "pause");
  if (s.failure === "executed") return s.reproduced === true ? permitted("repair-pr") : "reproduce";
  if (s.failure === "allocation") {
    if (s.retryPending === true) return "wait-for-allocation-retry";
    if (s.retryPending === false) return "inspect-manual-retry";
    return "pause";
  }
  if (s.failure !== "none") return "pause";
  if (g.scope === "combined" && s.rebaseVerified !== true) return permitted("continue-rebase");
  if (s.releasePrReady !== true) return "wait-for-pr";
  if (s.releaseChecksPassed !== true) return "wait-for-checks";
  if (s.publishedLatest !== true || s.smokePassed !== true) return "wait-for-release-proof";
  if (s.desktopRunning !== true) {
    if (s.helpersExited !== true) return "wait-for-helpers";
    return s.installSafe === true ? permitted("install-desktop") : "pause";
  }
  return s.daemonCurrent === true ? "complete" : "desktop-verified-daemon-pending";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const action = nextAction(JSON.parse(readFileSync(0, "utf8")));
  console.log(action);
  if (action === "pause") process.exitCode = 1;
}
