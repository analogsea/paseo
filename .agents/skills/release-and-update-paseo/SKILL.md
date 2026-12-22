---
name: release-and-update-paseo
description: Cut a fork (analogsea/paseo) release by merging the release-please PR, wait until GitHub publishes it as Latest, then install it on this Mac with update-nix-paseo. Use for "release and update", "ship and install", "cut X.Y.Z and update Paseo", or "/release-and-update-paseo".
user-invocable: true
---

# Release and update Paseo

Load `release-stable` and `update-nix-paseo` at the steps that call them.

## Scope and recovery

When the user invokes this skill by name or asks to release and update Paseo,
that request approves merging the current pending release-please PR from
`analogsea/paseo`'s `dev` branch, publishing whatever version it prepares,
installing it on this Mac, and retrying confirmed transient GitHub/runner
allocation losses on that release run (keeping successful jobs intact; default
bound `maxReplacements: 5` unless the user sets another limit). If the user
names a version, the approval applies only to that version.

Record the operator's authorization in the existing private evidence record.
For a combined rebase-and-release request, seek one grant up front naming
analogsea/paseo, the upstream target, production rebase and writer coordination,
release PR merge, tag, publication and Mac installation (naming the version if
the user pins one, or the pending release-please version otherwise). List
permitted repair PRs, resolution changes, guarded production attempts, dry runs,
allocation replacements, time and spend limits, holds and expiry. Count active
work and hosted waiting separately. Honor a narrower request. Never infer
release approval from a plan or a version observed in CI.

Own ordinary diagnosis and repairs through verification and installation. Preserve
failed inputs and logs. For jobs that ran, require a reproducer, a failing regression
before repair, a pass afterward and the required suites. Use controlled clocks for
timers and readiness signals for races. Review and land authorized repairs, then
refresh every affected proof. Stop the affected action for signing policy changes,
new risk, scope changes, an operator hold, missing authority or exhausted limits.
Never move a tag, replace a published artifact or bypass a check to recover.

For each bounded run, use this read-only decision check at each transition. Run
`mise exec -- node .github/scripts/release-recovery.mjs < "$RECEIPT"` from the repo.
Keep the JSON outside Git. Start with this shape and fill it from the grant and
current observations. The example pauses until the inputs are verified.

```json
{
  "grant": {
    "repository": "analogsea/paseo",
    "scope": "combined",
    "target": "",
    "version": "",
    "actions": [],
    "maxReplacements": 0
  },
  "state": {
    "repository": "analogsea/paseo",
    "scope": "combined",
    "target": "",
    "version": "",
    "hold": true,
    "scopeChanged": false,
    "riskChanged": false,
    "signingChange": false,
    "withinBudget": false,
    "failure": "none"
  }
}
```

Use the frozen upstream SHA for a combined target. For a release alone, set both
scopes to `release-only`, omit target, set `version` to the user-named version or
the pending release-please PR version once observed, include `install-desktop`
and `replace-job` in `actions`, and set `maxReplacements` to `5` unless the user
sets another limit. Map any additional explicit permissions to `continue-rebase`,
`repair-pr` and `dry-run`.
A result recommends the next step within those permissions. It cannot approve a
dispatch or merge. Record `failure` as `executed` and set `reproduced` only after
reproducing a failure. Keep the gate closed through repair and verification.
For a release-only request, omit rebase work and follow the gates below directly.

## 1. Complete the requested rebase and merge the release PR

For a combined request, follow `rebase-dev` through publication verification.
If the release PR is missing, keep the release pending and continue the rebase.
Set `rebaseVerified` only after verification succeeds. Then follow `release-stable`
steps 1 to 3. If the PR is still absent, inspect Release Please on the verified
dev SHA. Repair ordinary failures in scope. Never invent a release or merge a
different version. Record `releasePrReady` and `releaseChecksPassed` against the
current approved head. Confirm the version and the required checks on the PR
head you will merge, including the `deep (*)` lanes, then squash-merge. Record
the version, the PR number and its `mergedAt` time.

## 2. Wait for the release to publish

Release-please tags `paseo-vX.Y.Z`, opens a draft release and dispatches
`release.yml` on `dev` as `github-actions[bot]`. Find the oldest such run created
at or after `mergedAt`; the API lists runs newest first. Filter on the triggering actor: a manual dispatch, such as a
dry run or a re-dispatch after a failure, is also a `workflow_dispatch` run. The
dispatch can lag the merge by a few minutes, so poll for up to 10 minutes:

```zsh
gh api 'repos/analogsea/paseo/actions/workflows/release.yml/runs?event=workflow_dispatch&per_page=10' \
  --jq '.workflow_runs[] | select(.triggering_actor.login == "github-actions[bot]")
        | [.id, .created_at, .status, .conclusion] | @tsv'
```

With no run after 10 minutes, inspect the `dispatch` job of the `release-please.yml`
run on the merge commit. Diagnose and repair in scope. Rule out a delayed or
duplicate dispatch before any authorized replacement.

The run shares the `paseo-release` concurrency group, so it may queue behind an
earlier one. Recent release runs took 20 to 25 minutes. Watch it in the background
with a 60-minute bound, and wait for the watcher's exit instead of polling:

```zsh
gh run watch <run-id> -R analogsea/paseo --exit-status --interval 60
```

On failure, inspect the failed job and follow the recovery rules above. For a
suspected allocation loss, use `failure: "allocation"`. Freeze `binding` at dispatch
with `runId`, workflow `head`, release `source` SHA and `mode` (publish or dry-run).
Read the current Actions REST run and job into `run` and `job`, and the check-run
annotations into `annotations` with `annotationJobId`. Verify the repository,
latest attempt, immutable inputs and version. For publication verify the draft
and tag target. For a dry run verify the empty dispatch tag, matching source
and workflow head, and absence of publication (`publicationAbsent`). Use the
computed `paseo-dryrun-<run-id>` tag. Its draft may not exist yet. Record `draft`,
`tag`, `tagSha`, `inputsVerified` and cumulative `retriesUsed`. Require a matching
allocation annotation and zero executed steps. Cancellation alone proves nothing.

GitHub also reruns dependent jobs. Trace all downstream jobs in the frozen
workflow and read all attempts, including jobs from earlier attempts that
already succeeded. Record `requiredJob`, `dependenciesVerified` and the complete
`dependentConclusions` array. Permit only a required job with no downstream jobs
or only skipped dependents. Never replay a successful upload or replace an
optional job whose output was bypassed.

Only for `replace-job`, reserve one attempt in the record, recheck the live binding
and run `gh run rerun "$RUN_ID" -R analogsea/paseo --job "$JOB_ID"` automatically.
Watch the new attempt and require actual execution and success for every required
proof.

To reduce retry latency on any permitted retry, rerun only the failing or gating
job(s) with `--job` and preserve every already-successful job. Never restart a
release run from scratch with a bare `gh run rerun "$RUN_ID"` or a fresh
`workflow_dispatch` while the bound source SHA, workflow revision, and required
artifacts remain valid.
A dry run cannot satisfy publication. Keep release proof pending until the real
smoke jobs pass and the intended version is published. On success,
require both checks to pass:

- `gh release view paseo-vX.Y.Z -R analogsea/paseo --json isDraft,publishedAt` shows
  `isDraft: false`.
- `gh api repos/analogsea/paseo/releases/latest --jq .tag_name` prints `paseo-vX.Y.Z`.
  The Nix updater reads this endpoint.

## 3. Update this Mac

Set `smokePassed` and `publishedLatest` from the completed checks and readbacks.
Follow `update-nix-paseo` for version X.Y.Z. If live helpers defer replacement,
wait within the grant for their exit, then recheck active sessions, app identity
and safe quit conditions. Record `helpersExited` and `installSafe` before resuming.
Never kill helpers to force replacement. Verify the running desktop version
(`desktopRunning`) separately from `daemonCurrent`. A busy daemon stays pending.
Any disruptive restart requires separate explicit approval.

The updater resolves Latest through the
github.com redirect, which can lag the API by a moment. If `upd check` reports a
latest release other than X.Y.Z, run it once more after a minute, then stop and
report; do not stage an older release.

When this agent is the only one running, `update-nix-paseo` ends the turn and
verifies the daemon after a wakeup. The report written after that wake is this
skill's final report.

## 4. Report

Give the version, PR, merge commit, release URL, `release.yml` run ID and duration,
then the `update-nix-paseo` report: app and daemon versions before and after, and
any upgrade still pending.
