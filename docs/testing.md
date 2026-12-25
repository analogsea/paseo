# Testing

## Full workspace run on macOS

Use the locked workspace dependencies and install Chromium for the app's Vitest
browser project. The full run also needs working `claude`, `codex`, and
`opencode` executables on `PATH`. The CLI tests exercise provider catalogs and
create agents through a real daemon. To use the same pinned executables as CI,
run these commands from the repository root:

```bash
(cd .github/deep-providers && npm ci)
export PATH="$PWD/.github/deep-providers/node_modules/.bin:$PATH"
node .github/scripts/check-provider-versions.mjs
```

If you use Mise, put the directory containing your installed Git executable
ahead of the shims on `PATH`. On macOS, `/usr/bin/git` is the system Git.
Use a real Bash executable on `PATH` as well. CLI tests replace `HOME` and
remove the Mise shim directory from their child `PATH`, so executables must
remain reachable after that change.

From the repository root, with the required tools on `PATH`, run:

```bash
npm run build:server
npm run build:app-deps
npm test
```

From a managed agent shell, give the test command a separate `PASEO_HOME`
from any running daemon. The server and CLI harnesses clear inherited
daemon and agent identities so the fixtures can start independent daemons.

The workspace run includes the app's Chromium component tests. The separate
Playwright end-to-end and real-provider lanes are listed in
[upstream testing](upstream/testing.md#running-tests-locally).

## Human actions in the UI and CLI

When you add or change a human action, record its UI entry point and CLI
assessment in the [action inventory](ui-cli-parity.md). Name the matching
registered command or record the gap, client-local behavior, or intentional
guard. Include the evidence and any limits in the PR. For a regression across
the two surfaces, use the existing deep browser journey with an isolated daemon.
Run it from the repository root at the commit under test.

```bash
node .github/scripts/ci-deep.mjs browser "$(git rev-parse HEAD)"
```

The journey compares the saved Git base, empty workspace archive and undo,
file revision conflicts, and manual heartbeat delivery. It starts the web
app and invokes the built CLI against the same fixture daemon.

Run the Electron browser device comparison separately. It selects a preset in
the actual browser pane, switches the same guest between fixed and responsive
viewports with the CLI, and checks that a sibling workspace cannot resize it.
Use a disposable home, the locked dependencies, and the repository Electron
binary. Keeping this in the existing desktop browser regression avoids a second
app startup in the required deep lane.

```bash
npm run build:server
PASEO_DESKTOP_BROWSER_E2E_BROWSER_ONLY=1 npm run test:e2e:browser-tabs --workspace=@getpaseo/desktop
```

New IDs in `packages/app/src/core-actions/internal/actions.ts` are review cues for
registered actions. UI controls can also call app code directly, as queue
withdrawal does in `packages/app/src/agent-queue/model.ts`. Review the changed
entry points even when the registry stays the same.

## Test clocks

Tests never wait in real time, however short the wait. `paseo/no-test-sleep` rejects sleeps in
every test file. `.oxlintrc.json` lists the older files that still have them; remove a file from
that list when you convert it, and never add one.

When the code under test owns a timer, control its clock. For a debounce test,
call `vi.useFakeTimers()`, trigger the debounce, then advance through its
deadline with `vi.advanceTimersByTimeAsync()` before checking the result.
Restore real timers in cleanup. Use Playwright's `page.clock` for browser app
timers or inject a clock when the test needs to control one component.

When a process or service owns the work, wait for an explicit signal or
observable state. For example, wait for a PTY to render a sentinel before taking
a screenshot.

After sending a message that has no reply, such as a heartbeat, `await client.ping()`: the daemon
reads a socket in order, so the pong means it has read the message. To poll a process or a file,
use `vi.waitFor`. To test a daemon deadline over real sockets, fake only the timer functions
that own it, for example `vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })`.
`websocket-server.liveness.e2e.test.ts` shows the pattern.

When the deadline belongs to a process the test starts, such as the supervisor, daemon or terminal
worker, use `createProcessClock()` from `test-utils/process-clock.ts`. It loads a small preload into
those processes so the test can fire one timer or move the date one process reads.
`terminal-worker-lifecycle.e2e.test.ts` shows the pattern.

Routine CI runs every `*.e2e.test.ts` in `packages/server` except `.real`, `.local` and the files
named in `.github/e2e-excluded.json`, each with a reason.

The checkout tests that create and delete a private repository on the signed-in GitHub account run
only with `PASEO_GITHUB_E2E=1`.

Agents reach the daemon through native tools or the CLI. In a test, call the tools with
`daemon.nativeTools(callerAgentId)`.

Use wall-clock timeouts only as generous hang guards. For example, give the PTY
30 seconds to reach the sentinel before reporting a hang. Assert on behavior
after advancing the clock or observing the signal. For a negative timer assertion,
advance past the deadline before checking that the effect is absent. For
performance tests, prefer counting work or measuring CPU time when either
captures the property under test.

Convert a listed file when you work on it. Convert upstream-owned tests when
you touch them or fix a flake in them. Keeping the conversions with related
changes reduces conflict during rebases onto upstream.
