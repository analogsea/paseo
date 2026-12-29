---
name: release-stable
description: Cut a fork (analogsea/paseo) release by merging the release-please PR on `dev`. Use when the user says "release", "cut X.Y.Z", "ship a release", "release stable", "promote", or "/release-stable". Never ship through docs/upstream/release.md, npm `release:*` scripts, a manual tag, or a separate release branch.
---

# Release stable (fork)

The fork releases from `dev` through release-please. `docs/upstream/release.md` and the root
`release:*`, `version:all:*` and `release:publish*` npm scripts are upstream's npm, EAS and store
process; never follow or run them. Follow the steps below and inspect
`.github/workflows/release.yml` for the current release pipeline.

1. Find the release PR and read its version from the title (`chore(dev): release X.Y.Z`):
   `gh pr list -R analogsea/paseo --label "autorelease: pending" --json number,title,url`.
   The version follows the conventional commits since the last `paseo-v*` tag; any `feat` bumps
   the minor. With no open PR, nothing releasable has landed since the last release; say so.
2. If the user named a different version, land a conventional commit on `dev` (through a PR) whose
   body ends with a `Release-As: X.Y.Z` footer, then wait for release-please to retitle the PR.
3. Pin the current `dev` SHA and the pending PR's head SHA and branch. Confirm the PR targets
   `dev` and its head branch is in `analogsea/paseo`. Use
   `git merge-base --is-ancestor <dev-sha> <head-sha>` to check whether the PR already contains
   current `dev`. If it exits 0, skip the rebase and push and go straight to signature verification.
   If it exits 1, inspect the commits on `dev` missing from the PR. Stop on any other exit status.
   If those commits include changes outside `test`, `ci` or `docs`, wait for Release Please to
   update the PR, then re-pin both refs and check again. Use a local signed rebase only when the
   PR is behind and all missing commits are `test`, `ci` or `docs` changes. GitHub's update-branch
   commands can generate unsigned commits.

   For a PR that needs a signed rebase, find the common ancestor with
   `git merge-base --all <dev-sha> <head-sha>`. Proceed only with one
   common ancestor and a linear PR-only history consisting of expected release automation commits.
   Before rebasing, run the laptop checkout's installed pre-push hook in a disposable
   clone without remote-tracking refs so it scans the already-published PR commits.
   Set `hook` to the absolute path from `git rev-parse --path-format=absolute --git-path hooks/pre-push`.
   Use the pinned merge base as the old SHA in the simulated branch update.

   ```sh
   git clone --shared --revision="$head_sha" . "$scan_checkout" &&
     (cd "$scan_checkout" &&
       test "$(git rev-list --count "$head_sha" --not --remotes "$merge_base_sha")" -gt 0 &&
       printf '%s %s %s %s\n' "$head_sha" "$head_sha" "refs/heads/$pr_branch" "$merge_base_sha" |
         "$hook" "$fork_remote" "$push_url")
   ```

   Use the fork's push URL and a fresh temporary path for `scan_checkout`. Stop on any
   failure, including zero commits or a missing hook. Remove the temporary clone afterward.

   Record the clean integration tree from `git merge-tree --write-tree <dev-sha> <head-sha>`. In a
   clean detached checkout at the pinned PR head, run
   `git rebase --gpg-sign --no-update-refs --reapply-cherry-picks --empty=stop --onto <dev-sha> <merge-base-sha>`
   with a GitHub-recognized signing key. Confirm the replayed history is linear on the pinned `dev`,
   has the same commit count and produces the recorded integration tree. Run `git verify-commit`
   on every replayed commit.

   If you prepared a verified signed rebase, obtain explicit approval before replacing the bot's
   branch tip unless the existing release grant already covers that rewrite. Recheck the pending PR and both refs, and confirm the
   push remote targets `analogsea/paseo`. Stop on unexpected history, conflicts, changed content,
   signing failure, ref movement or a rejected push. Use an exact lease for the existing PR branch
   with `git push --force-with-lease=refs/heads/<pr-branch>:<old-head-sha> <fork-remote> <new-head-sha>:refs/heads/<pr-branch>`.
   Confirm the pushed SHA is the PR head.

   Before waiting for checks, require GitHub to report the exact current PR head and every replayed
   commit as verified with
   `gh api repos/analogsea/paseo/commits/<sha> --jq .commit.verification.verified`.
   Wait for checks on that head, including the `deep (*)` lanes, which run only on release PRs.
   Before merging, check out the exact PR head in a fresh checkout and run
   `mise exec -- node scripts/fork-release-config.mjs` and
   `mise exec -- node .github/scripts/release-preflight.mjs`. Confirm the actual
   fork version matches the approved version (the user-named version, or the
   pending release-please PR version). Before a manual dispatch, check the actual workspace
   versions at the pinned release tag and run the preflight with `--signing-only`
   at the current workflow revision on dev. Verify both SHAs on the run. Keep the fresh signed bundle smoke test mandatory.
   Any caller merging the release PR, including `release-and-update-paseo`, must use step 4's
   head and `dev` recheck and guarded squash merge.

4. Merging publishes the release. A request to release (or invoking `/release-stable`) approves
   releasing the current pending release-please PR's version from `dev`. If the user names a
   version ("cut 0.20.0"), the approval applies only to that version. Confirm the preflight and
   required checks passed for the verified PR head and that the head and `dev` still match
   the checked SHAs. Squash-merge with `--match-head-commit <checked-sha>`. Do not bypass
   required checks.
5. Release-please tags `paseo-vX.Y.Z`, opens a draft release and dispatches `release.yml` on `dev`.
   Watch the same run ID with a bounded watcher and confirm the release is published and marked Latest.

   Automation owns a Mac allocation loss from the current attempt when it is the only
   failure. Check the `Retry macOS release job` summary for this run and attempt. While
   a retry is pending, wait for the attempt to advance without rerunning the Mac job by hand.

   If another job failed, an earlier Mac allocation loss still blocks the release, or
   you can verify and resolve the reason automation stopped, inspect the failed jobs
   and the workflow at the original revision. Diagnose real build,
   signing and smoke failures before retrying. Once you understand the cause and confirm
   the run is complete with no retry pending, rerun only a failing or gating job with
   `gh run rerun <run-id> -R analogsea/paseo --job <job-id>`. Check all attempts for jobs
   still blocking the release, including a Mac job left cancelled in an earlier attempt.
   Verify an allocation loss against that job ID using the missing runner, zero steps and
   GitHub's acquisition annotation. Wait for each rerun and refresh the evidence before
   choosing the next job.

   Honor operator cancellations. Never target a successful job or a job that may have uploaded.
   Trace dependents. GitHub may re-evaluate the retry handoff when a dependency is rerun.
   Confirm that no other successful job or job that may have uploaded can run again.
   Wait for any other active or queued release run to finish before rechecking. Before
   each manual retry, confirm the original publishing draft has no assets, the tag still
   points at the frozen source, and its version exceeds Latest. For a dry run, confirm
   its draft does not exist. Never restart the run from scratch or dispatch a new one
   while the source SHA, workflow revision and required artifacts remain valid.
   Pause for approval at six retries (attempt 7), counting manual retries, or if you cannot
   verify the original source SHA, tag, workflow revision or required artifacts.
   A new dispatch always requires explicit approval.
