// Read-only advice for the release agent. A receipt cannot confer authority.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const sha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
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
function wrongRun(binding, run) {
  return (
    !binding ||
    !run ||
    !positive(binding.runId) ||
    run.id !== binding.runId ||
    run.event !== "workflow_dispatch" ||
    run.head_branch !== "dev" ||
    run.path !== ".github/workflows/release.yml" ||
    run.status !== "completed" ||
    !["cancelled", "failure"].includes(run.conclusion) ||
    !sha(binding.head) ||
    run.head_sha !== binding.head ||
    !sha(binding.source)
  );
}
function notAllocation(s) {
  const { run, job, annotations, binding } = s;
  return (
    !job ||
    !positive(run.run_attempt) ||
    job.run_attempt !== run.run_attempt ||
    job.run_id !== run.id ||
    job.head_sha !== binding.head ||
    !positive(job.id) ||
    job.status !== "completed" ||
    !["cancelled", "failure"].includes(job.conclusion) ||
    job.runner_id !== 0 ||
    !Array.isArray(job.steps) ||
    job.steps.length !== 0 ||
    !Array.isArray(annotations) ||
    !annotations.some((a) => a.message === allocation)
  );
}
function sameSource(g, s) {
  const { run, binding } = s;
  const dry = binding?.mode === "dry-run";
  return dry
    ? g.actions.includes("dry-run") &&
        s.publicationAbsent === true &&
        binding.head === binding.source &&
        s.tag === "paseo-dryrun-" + run?.id
    : binding?.mode === "publish" &&
        s.draft === true &&
        s.releaseChecksPassed === true &&
        s.tag === "paseo-v" + g.version &&
        s.tagSha === binding.source;
}

function canReplace(g, s) {
  const { run, job, binding, retriesUsed } = s;
  return !(
    wrongRun(binding, run) ||
    notAllocation(s) ||
    !sameSource(g, s) ||
    s.requiredJob !== true ||
    s.dependenciesVerified !== true ||
    !Array.isArray(s.dependentConclusions) ||
    !s.dependentConclusions.every((value) => value === "skipped") ||
    s.annotationJobId !== job.id ||
    s.inputsVerified !== true ||
    !positive(g.maxReplacements) ||
    !Number.isSafeInteger(retriesUsed) ||
    retriesUsed < 0 ||
    retriesUsed >= g.maxReplacements ||
    (g.scope === "combined" && s.rebaseVerified !== true)
  );
}

export function nextAction({ grant: g, state: s }) {
  if (outsideGrant(g, s)) return "pause";
  const permitted = (action) => (g.actions.includes(action) ? action : "pause");
  if (s.failure === "executed") return s.reproduced === true ? permitted("repair-pr") : "reproduce";
  if (s.failure === "allocation") {
    if (!canReplace(g, s)) return "pause";
    return permitted("replace-job");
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
