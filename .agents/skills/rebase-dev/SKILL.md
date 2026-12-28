---
name: rebase-dev
description: Plan, compact fork history before preparation, prepare, rehearse, execute or verify an upstream rebase of analogsea/paseo dev. Use for fork upstream rebases and rebase-dev workflow operations. Production requires an explicit go, including one in a bounded grant.
---

# Rebase fork dev

Run the requested stage in order: **plan**, optional **compact**, **prepare**,
**dry run**, **execute**, or **verify**.
One agent can run them all; a new worker can start at any stage from the evidence
record. Read [the engine contract](../../../docs/upstream/rebase-dev.md),
`.github/scripts/rebase-dev.mjs` and both `rebase-dev.yml` and `upstream-sync.yml`
workflows at the captured dev revision. Resolve paths from the repository root.
Use a disposable dev instance for rehearsal and checks. Start from a checkout of
the fork at `https://github.com/analogsea/paseo.git`. Use the `iExalt` GitHub
login for workflow operations. Keep one evidence record outside the checkout with
the frozen inputs, approvals, commands, results and next stage. Record each SHA
in full.

A request to prepare or rehearse does not authorize production publication. Never
push dev directly, move backup refs, publish a release, or merge a release PR as
part of this skill. Stop after two failed attempts at the same outcome and walk
the whole procedure and its dependencies before another attempt. Report a refused
action and continue independent work; never change routes to bypass it.

For a combined request, use the grant in `release-and-update-paseo`. It can
supply the production go and writer coordination decision up front. Record
each covered attempt. After a failure verify whether the push happened before
retrying. If publication is possible, reconcile the live refs and verify the
backup first. Never repeat a successful push. For a confirmed pre-push failure
within the grant, repair and repeat all invalidated rehearsal and validation
gates before the next authorized attempt. Keep the same approved target and
release. Preserve any holds, and escalate signing policy or risk changes.

## Plan

Entry: the repository and proposed upstream target are known. Read the previous
rebase's evidence and open follow-ups. Inventory incoming commits and fork
supersession decisions. Check upstream main for fixes newer than the target,
especially fixes for failures found during the last rehearsal. Record whether
each relevant fix is already included, needs a reviewed backport, or changes the
target decision. A moving upstream main is discovery input, never the target.

Record the scope, active-time cap, review/check ownership, approvals for pausing
sync, pinning the mirror and updating resolutions, and the production go gate.
Identify the last verified published rebase and the ordered commits on dev after
it. Assess whether folding related changes, splitting mixed patches or ordering
dependent changes can reduce replay churn while preserving the release
boundaries and independently droppable patches. Record a no-op when there is
no worthwhile compaction. Otherwise record the proposed scope, expected churn
reduction and proof, and ask for a decision unless the user already requested
a candidate. A plan-only request stops before changing workflow state unless
those operations are separately authorized.

Exit with the immutable proposed upstream target, the source dev SHA, the
verified prefix tip, the compaction decision, and the evidence path. Complete
any approved compaction before preparing the upstream replay.

## Compact

Enter only with approval to build a candidate from the recorded source dev.
Freeze that SHA and tree, the verified prefix tip, the incorporated upstream
base, the engine/ledger revision and relevant tags and release anchors. Verify
that the prefix is on the source's first-parent chain and that the incorporated
base agrees with the published rebase. Stop if that boundary cannot be proven.
Keep the verified prefix byte-for-byte, including its commit IDs. Work in an
isolated checkout on the existing base and freeze the ordered suffix inventory.

1. Partition the suffix at every intervening release boundary. Within each
   partition, build one signed commit per independent feature or fix. Fold
   implementation follow-ups, tests and docs into their owning change. Keep
   unrelated patches and independently droppable or partially superseded
   changes separable. Map every source SHA to the commits it contributes to,
   recording hunk provenance for splits, shared files and merge-only changes.
   Give an explicit reason for effects that are absent or canceled. Preserve
   dependency order and inspect the resulting patches and dispositions,
   including deletions.
2. Compare exact tree IDs at each mapped release boundary and at the source tip.
   Keep existing release tags at their original objects. If release-please
   needs a new anchor, first prove the exact tip tree and then isolate the sole
   `release-please-config.json:last-release-sha` substitution in its own commit.
   Bind it to the mapped release boundary. Compare the release-please baseline
   and selected commits using the installed action version, with the original
   release tags both present and absent. Require the same pending release
   changes, allowing the explicit bookkeeping commit.
3. Carry ledger decisions and evidence forward using the
   [engine's supersession rules](../../../docs/upstream/rebase-dev.md#carry-supersession-decisions-forward).
   Recompute affected identities with `commitIdentity`. Account for every old
   row and fail on stale or ambiguous identities or an unintended replay drop
   in `planRebase`. If the ledger needs edits, isolate that delta after the
   tree-equivalent checkpoint and verify exactly which bytes changed.
4. Have an independent reviewer rebuild the signed candidate in a fresh
   checkout from pinned inputs and the builder. Compare mapping, metadata,
   signature validity, release anchors and every commit tree. Record the source
   and candidate counts, candidate checkpoint and final SHAs, exact allowed
   deltas, check results, manifest and builder, and retain a Git bundle of the
   source and candidate with a checksum. If hosted CI is authorized, preflight
   the existing draft-PR trigger against a temporary base at the retained
   prefix and verify the actual merge tree equals the candidate. Keep that PR
   unmerged and record the run, exact tree, and owner of PR and base cleanup.

Hand off the source and candidate SHAs and trees, bundle and checksum, complete
mapping, release and ledger evidence, and independent review result. Stop at
the candidate until the user separately adopts it. Keep live dev, release tags
and workflows untouched during compaction. If dev advances, review and
account for the new source commits before treating any candidate as current.
After the user adopts, verify the exact remote dev SHA/tree and archival
reachability of the former source. Treat adoption and approval of the upstream
rehearsal as separate gates.

## Prepare

Enter with the approved target and rehearsal scope. If compaction is pending
adoption, stop. If adopted, require its verified remote dev readback. If
skipped, use the untouched dev history. Verify the effective fetch URL and the
single effective push URL with `git remote get-url origin` and
`git remote get-url --push --all origin`. Both URLs must point to GitHub
`analogsea/paseo`.

Require no active sync or rebase run before changing workflow state. Complete
the approved mirror pin and sync pause if the plan stage did not already do so.

Read and record the original sync state and mirror SHA. If the plan stage
already paused sync, use its record of the original state and pause ownership.

```sh
gh api repos/analogsea/paseo/actions/workflows/upstream-sync.yml --jq .state
git ls-remote --refs origin refs/heads/upstream/main
```

If the mirror already matches the target, skip dispatch. If the mirror has passed
it, stop for a separately authorized rewind or target change. If the mirror needs
to advance and sync is already disabled, stop and confirm who owns the pause
before changing it. For an authorized advance, dispatch the pinned sync once
while the workflow is enabled.

```sh
gh workflow run upstream-sync.yml -R analogsea/paseo --ref dev -f ref="$UPSTREAM_SHA"
```

Pause active sync immediately after dispatch, or without dispatch when the
mirror is already pinned. If sync is already `disabled_manually`, preserve the
pause and skip the disable command. Require the state readback to be
`disabled_manually`, and record whether this rebase owns the pause. If you
dispatched a run, wait for it to finish successfully. Never cancel another run.

```sh
gh workflow disable upstream-sync.yml -R analogsea/paseo
gh api repos/analogsea/paseo/actions/workflows/upstream-sync.yml --jq .state
```

Freeze the three inputs from the verified GitHub origin after sync is paused
and both sync and rebase are idle. Read back exactly one SHA per ref and require
the mirror SHA to equal the approved `UPSTREAM_SHA`. Record all three SHAs
and the sync run ID, if dispatched. Keep the old resolutions SHA for rollback.

```sh
git ls-remote --refs origin refs/heads/dev refs/heads/upstream/main refs/heads/rebase-resolutions
```

Later stages must reject changed inputs. Review and replay any change before
re-freezing it. Pausing sync freezes only the mirror.
Other approved work can still advance dev. Dry runs need no writer hold.

Run preflight from the clean GitHub-origin checkout, before switching rehearsal
to a frozen local origin. In the instance's exact shell and tool environment,
run:

```sh
mise exec -- node .github/scripts/rebase-preflight.mjs "$UPSTREAM_SHA" "$DEV_SHA" "$RESOLUTIONS_SHA" --environment-only
```

It reports all environment problems together: GitHub origin binding, paused/idle workflows, mirror pin,
Git, signing, GitHub auth, candidate push, clean tree, Mise nounset startup, Node
and npm pins. Run it from a clean committed checkout; keep logs outside it. Fix
all reported problems before a hosted validation. A signed throwaway commit must
show `G cman101202@gmail.com` in that environment. Keep signing and hooks enabled.

Use Git 2.55 or newer and install declared tools/dependencies. If platform proofs
are in scope, resolve Playwright from the selected runner package and check OS
support; on Linux run `ldd` on Electron and its bundled libraries before launch.
Those checks are conditional on the requested proof, not extra platform scope.
Inspect test scripts before adding file arguments: an existing `src` selector
still runs the whole tree. Use an invocation with only the intended test paths.

Exit: frozen SHAs, preflight JSON, tool versions and evidence path are recorded.

## Dry run

Entry: prepare passed for the same frozen inputs. Make a fresh isolated clone;
fetch only those inputs and the release-boundary tags needed by the engine.
Point its origin at an isolated bare repository holding the frozen branch refs
so `rebaseDev()` snapshots the approved inputs. Do not reuse a checkout's rr-cache.
Use the captured dev engine, reviewed rerere pairs and exact-stage deletion
records described in the engine contract. Run `rebaseDev()` with diagnostics and
a deadline; record stops and the count of conflicted paths. In zsh, brace a SHA
before a colon (`"${DEV_SHA}:refs/heads/dev"`): `$DEV_SHA:r` is a modifier that eats the colon and the `r`, so the push fails with a mangled source ref. The instance signing
key can differ from production: pass its public key explicitly for local replay
and label the result as instance-signed. Never copy private keys into evidence.

Before the first shared-system or expensive attempt, walk the whole path: check
real tools, resources, permissions, mutable inputs, leftover files and final-only
gates. Record any human or device dependency and fix blockers together.

An already-incorporated upstream target stops before replay or resolution import; do not retry it. Unknown conflicts stop unattended replay. Review every manual resolution and
supersession with the reviewer, complete rehearsal, then export the completed
rerere pairs into a separate rebase-resolutions checkout. Review deletion records
and target-specific fixups separately. Sweep callers and mocks of every adapted
interface, including tests that import the changed operation indirectly; checking
only its matching test filename can miss a stale module mock. Inspect each complete resolved blob and
net deletions, including bytes outside conflict markers; a helper can silently
truncate an unchanged suffix. Prove exported resolutions with a fresh unattended
replay against the reviewed source tree. Include nontextual breaks: new upstream
docs, inherited workflows, toolchain changes and generated output paths. The
routine workflow's filename inventory rejects temporary workflow files; use the
existing validate-only dispatch instead of adding a proof workflow.

Run the whole routine plan on hosted CI against the clean fresh replay before any
validate-only dispatch. Targeted tests alone missed an indirect CLI mock and two new
platform splits in the first trial, and a disposable instance cannot run the full
plan: the cleanup helper's elevated process scan is GitHub-hosted only, and faking
`GITHUB_ACTIONS` or `RUNNER_ENVIRONMENT` is not a pass. Routine CI has no manual
trigger and checks a pull request's merge tree, so bind the replay to frozen dev
with one signed merge that keeps the replay tree:

```sh
CANDIDATE=$(git -C "$REPLAY_PATH" rev-parse HEAD)
HEAD_SHA=$(git -C "$REPLAY_PATH" commit-tree -S "$CANDIDATE^{tree}" -p "$CANDIDATE" -p "$DEV_SHA" \
  -m "chore(rebase): bind candidate to frozen dev for routine CI (do not merge)")
# The replay's origin is the frozen bare; push from the GitHub-origin checkout.
git fetch "$REPLAY_PATH" "$HEAD_SHA"
# Use a fresh disposable worktree on Linux with zstd, strace, Xvfb, xdotool and browser libraries.
git worktree add --detach "$LOCAL_CHECK_PATH" "$HEAD_SHA"
RUNNER="$PWD/.github/scripts/rebase-local.mjs"
TREE=$(git rev-parse "$HEAD_SHA^{tree}")
(
  cd "$LOCAL_CHECK_PATH" || exit 1
  export PATH="$(mise where npm:npm@12.2.3)/node_modules/.bin:$(mise where node@26.13.1)/bin:$PATH"
  node "$RUNNER" "$DEV_SHA" "$HEAD_SHA" "$TREE"
) >"$LOCAL_CHECK_LOG" 2>&1 || exit 1
git push origin "$HEAD_SHA:refs/heads/rebase-candidate/$NAME"
gh pr create -R analogsea/paseo --draft --base dev --head "rebase-candidate/$NAME" \
  --label do-not-merge --title "chore(rebase): routine CI for candidate (do not merge)" --body "…"
```

Set absolute paths for the new checkout and an external log. Install the pinned
tools with Mise first. This rebase rehearsal runs every portable Routine and Deep
command, including the browser suite. Use an isolated instance with a clean PATH
and no provider credentials. Review the inventory and final passing record for
this base, head and replay tree before pushing. Every changed input requires a
fresh run. On a host with restricted process visibility,
require the marked-child cleanup test in hosted Routine quality. Keep Ubuntu provisioning and elevated scans on hosted Deep and verify
the production Mac launch at release. Local results cannot replace hosted gates.

Frozen dev is then an ancestor of the PR head, so GitHub's merge tree is the replay
tree. Open at most one such draft; never merge it, mark it ready or enable
auto-merge. Watch Routine CI on its first attempt with a deadline; a rerun attempt
does not count. A red lane is a repair input: batch every failure, fix the
resolutions, replay and push a new candidate. Keep the PR open until the last
preflight before dispatch passes: the run lists only open pull requests. Close it
and delete the candidate branch after the production run, or when abandoning the
candidate.

Full preflight then needs the replay path and that run ID:

```sh
mise exec -- node .github/scripts/rebase-preflight.mjs \
  "$UPSTREAM_SHA" "$DEV_SHA" "$RESOLUTIONS_SHA" "$REPLAY_PATH" "$ROUTINE_RUN_ID"
```

It requires a successful first-attempt `pull_request` Routine CI run whose head
merges frozen dev into the clean replay HEAD with the same tree, whose PR base is
frozen dev, and whose jobs are exactly the full lane matrix, all successful; only
the dev-only dependency cache refresh may be skipped. The pull request plan scopes only the
format step to changed files; preflight checks that and runs the whole-repo
`npm run format:check` on the replay, so install dependencies there first.
Environment-only preflight cannot authorize dispatch. A changed resolution SHA or
replay invalidates the run.

If updates are authorized, publish only the accepted resolution diff as a normal
signed descendant of the frozen resolutions SHA. Read back its SHA and tree.
Retain the old SHA for a separately approved rollback. Update the frozen resolutions
SHA to the accepted pushed commit. The replay and its hosted Routine CI run must use
that exact SHA; then run full preflight, as above, on that intentional new tuple.

Run validate-only once even when resolutions did not change, and after **every**
resolutions change:

```sh
gh workflow run rebase-dev.yml -R analogsea/paseo --ref dev -f validate_only=true
```

Compare remote dev, mirror and resolutions with the frozen tuple immediately before
dispatch. After every run, verify the captured tuple in its summary or logs, even
when the run is green. A mismatch is an input change, not a failed validate-only
attempt: review and replay the delta, re-freeze, then redispatch. Missing capture
evidence leaves the gate unverified. Before the stdout capture change is on dev,
use the repository activity API for any SHA available only in the job summary:
`gh api --paginate 'repos/analogsea/paseo/activity?ref=refs/heads/rebase-resolutions&per_page=100'`.
Read every page covering the full run interval. Require the last push before the
run to end at the frozen SHA and no ref change through completion. Preserve the
activity response and interval as the binding evidence; current refs alone do not
prove the captured input. Capture the run ID and its starting SHAs. Require the rebase job, every routine lane and the final
validation job to run successfully with a tested SHA; skipped jobs do not pass. Watch with a deadline and stop on first
failure. Require the actual `validateRebase()` entry point in every lane: it runs the selected routine checks
and asserts the captured candidate SHA stays clean before and afterward. The final validation job must depend on every lane and emit its tested SHA only after a fresh tree check. The Git bundle transports candidate commits and captured refs, never installed dependencies or build output. Running only the checks
misses generated `.artifacts/diff-subscription/` files. Do not ignore a new dirty
path globally; identify its writer and fix the owning rule or producer. Check
newer upstream fixes before treating a failed test as an unexplained flake.

For every failure in a job that ran, keep the failing log, inputs and command.
Before advancing, reproduce it, demonstrate the regression fails before repair
and passes afterward, then pass the required suite. A passing retry alone leaves
the failure open. Use fake clocks for timer behavior and explicit readiness
signals for races. Keep actual performance measurements under controlled load.
For offline prime, exercise the invocation with unrelated module imports blocked.
For failed worktree creation, hold setup open until abort and verify the checkout
disappears while sibling worktrees survive. Track runner allocation separately.

Reassess scope and forecast after the first validate-only result. Two failed
validate-only attempts require a whole-procedure dependency walk before a third.
A green run proves production signing, replay and validation. It does not exercise
the publication App token or atomic push permissions; those remain a known
production-only gap. Unpublished commits also have no GitHub verification
records; verify those after publication. Report any additional production-only
gap immediately.

The publishing run replays and validates its own tree before it pushes. That tree
differs from the hosted candidate only in the generated `last-release-sha`, which
the verifier checks after publication.

Exit: reviewer-accepted resolutions, a clean replay ref/tree, and green
validate-only on the exact frozen dev/target/resolutions. Record platform proofs
separately; this gate does not establish app behavior on every platform. Stop here
unless the user explicitly authorizes production publication.

## Execute

Entry: the user gave a production go naming this repository and target, decided
production writer coordination separately, and dry run passed. Read back dev, mirror, resolutions, sync state and active runs. Require
the same inputs as the accepted validate-only run. Any movement invalidates this
gate. Rerun full preflight immediately before the dispatch and dispatch only on
`readyForDispatch`. Record the user's go and the exact dispatch command before
running it.

```sh
gh workflow run rebase-dev.yml -R analogsea/paseo --ref dev -f validate_only=false
```

Record the run ID, attempt, captured refs, tested SHA and resulting backup ref. Publication refuses if upstream or resolutions moved or disappeared since capture; re-prepare changed inputs rather than retrying the atomic push.
Use a bounded fail-fast watcher; a failure is not permission to rerun. Never
repair publication by directly pushing dev or moving its backup. Close the
candidate draft and delete its branch as soon as the run publishes: merging it
afterwards would bring the old history back onto dev.

Exit: the workflow published atomically and its backup names the frozen dev.
Pass the published SHA, backup ref, clean replay SHA and evidence path to verify.

## Verify

Entry: execute passed, or immutable historical publication inputs are supplied.
The verifier reads immutable SHAs and checks the backup remotely; historical
verification does not require the current dev tip to equal an older publication.
Run from a clone with origin pointing at analogsea/paseo:

```sh
mise exec -- node .github/scripts/rebase-verify.mjs \
  "$BACKUP_REF" "$PUBLISHED_SHA" "$CLEAN_REPLAY_SHA"
```

It compares the ordered commit chains and each intermediate tree, binds the
release boundary to the original backup history, permits only the final
`last-release-sha` byte substitution, verifies signatures with the pinned
production key, and checks the corresponding GitHub verification records. Keep
its JSON output. Any mismatch stops adoption; preserve refs and diagnostics and
report the exact mismatch. Restoring dev is a separate authorized operation.

For a live publication, also read back dev at the published SHA. After successful
verification, re-enable upstream-sync only if this rebase paused an active
workflow or received an explicit handoff authorizing it to resume a preexisting
pause. Apply the same ownership rule on completion or abort of a bounded dry run
after saving its frozen inputs. Leave another owner's pause in place. When
authorized to resume, require the state readback to be `active`. Later execution
must repin and revalidate if the mirror moved. A failed production verification
leaves sync paused until the recovery owner decides how to proceed. Record which
rule applied. Never dispatch an unpinned sync as cleanup.

```sh
gh workflow enable upstream-sync.yml -R analogsea/paseo
gh api repos/analogsea/paseo/actions/workflows/upstream-sync.yml --jq .state
```

Carry the ledger forward after every publication through a reviewed PR that also
refreshes its owning documentation. Map each row through the replay's
original-to-rewritten commit mapping onto the published chain, which the verifier
proved equal position for position. Don't match by subject: every rebase adds
generated commits whose subjects repeat. Recompute each identity with the engine's
`commitIdentity` and add keep rows for new published commits. When a partial row's identity moved only through upstream context or content drift (the engine hashes moved files whole), and `git range-diff` shows the fork's own changes unchanged, move its receipt to the new identity. Cite the resolution SHA, the publishing run and that range-diff in its evidence. If the range-diff shows the fork's own changes moved, leave the receipt stale: the row needs a new source review before the next replay. Prove the result with `planRebase` on published
dev plus the new ledger: no mismatch and no drops. Preparation runs the
engine replayPlan ledger check before rehearsal so stale records fail locally.

Exit: verifier output, live ref readback when applicable, restored sync state,
remaining limits and cleanup are in the evidence record.
