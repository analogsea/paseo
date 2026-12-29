---
title: CLI reference
description: "Paseo CLI reference: manage projects, workspaces, agents, plugins, scripts, schedules, daemons, and permissions from your terminal."
nav: CLI reference
order: 35
category: Orchestration
---

# CLI reference

The Paseo CLI lets you manage agents from your terminal. It's the same interface exposed by the daemon's API, so anything you can do in the app you can do from the command line.

> **Agent orchestration:** You can tell coding agents to use the Paseo CLI to spawn and manage other agents. Paseo recognizes the calling agent, so CLI-created workers inherit caller workspace and parent defaults. See [caller context and native tool policy](/docs/mcp).

Run `paseo prime` for compact conventions matched to the installed CLI version. It works offline and always prints plain text, including with `--json`. In managed sessions, use `"$PASEO_CLI" prime`.

## Quick reference

```bash
paseo run --provider codex "fix the tests"  # Start an agent
paseo ls                             # List running agents
paseo attach <id>                    # Stream agent output
paseo send <id> "also fix linting"   # Send follow-up task
paseo logs <id>                      # View agent timeline
paseo stop <id>                      # Stop an agent
paseo usage                          # Show account quotas and balances
```

## Account usage

Show account quotas and balances from the host's usage sources:

```bash
paseo usage
paseo usage ls --refresh
paseo usage ls --agent <agent-id>
paseo usage inspect <report-id>
paseo usage inspect <report-id> --refresh
```

`paseo usage` is equivalent to `paseo usage ls`. The summary groups windows and balances by account, with report IDs, source and account labels, status, and fetch timestamps. Missing values appear as `-`; unavailable and failed reports include their reasons.

Copy the full report ID from the list into `inspect` to see reset times, balances and units, plan details, supplied forecasts, and login failures with recovery instructions. Report IDs require exact matches.

`--agent` selects the account quota associated with an agent. It does not measure that agent's token consumption or cost. Use the full agent ID or the agent's full session ID, and do not combine `--agent` with `inspect`.

Queries use the host's five-minute cache when available. Add `--refresh` to bypass it. Use `--host` or `--home` to [select a daemon](#select-one-daemon). Hosts without usage-source support return an update message.

For OpenRouter, set `OPENROUTER_API_KEY` in the daemon’s environment to show what the key spent today, this week, and this month in UTC. Set `OPENROUTER_MANAGEMENT_KEY` to show the remaining account credits. Each variable adds its own report to the host’s Usage panel and `paseo usage`.

### Usage in scripts

```bash
paseo usage ls --json
paseo usage inspect <report-id> --json
paseo usage ls --quiet
```

List JSON is always an array, including `[]` when no reports are returned. Inspect JSON is one report entry. Each entry includes `id`, `sourceId`, `sourceLabel`, `account`, `fetchedAt`, and a nested `report`. Read `report.status` before accessing its data:

| Status        | Fields                                                                 |
| ------------- | ---------------------------------------------------------------------- |
| `available`   | `windows`, with optional `planLabel`, `balances`, and `details`        |
| `unavailable` | `problem`, describing expired or rejected credentials or missing quota |
| `error`       | `error`, the failure message                                           |

Entries may also include `loginErrors`. Structured output preserves numeric values and optional fields. Standard `--format yaml`, `--no-headers`, and `--no-color` options are supported; `--quiet` prints full report IDs.

A completed query exits with status `0`, including when individual reports are unavailable or failed. Connection or request failures, unsupported hosts, unknown report IDs, and conflicting selectors exit with status `1` and write the error to stderr. Human output says **No usage reports returned** for an empty result; this does not establish whether account discovery succeeded for every source.

## Connected hosts

`--host` selects the daemon whose saved connections you manage. Registrations use their
`registrationId`, not their label.

```sh
paseo --host localhost:6767 host add 'ssh://deploy@build-box' --label build-box --meta team=infra
paseo --host localhost:6767 host ls --json
paseo --host localhost:6767 host inspect hst_123
paseo --host localhost:6767 host update hst_123 --meta team=tools --remove-meta obsolete
paseo --host localhost:6767 host update hst_123 --connection 'ssh://deploy@new-address'
paseo --host localhost:6767 host disable hst_123
paseo --host localhost:6767 host enable hst_123
paseo --host localhost:6767 host rm hst_123
```

Add accepts TCP/host-and-port, `ws://`/`wss://`, local socket/pipe, SSH, and relay/pairing URLs.
SSH connects to an already running daemon. Add `?password=...` to an SSH URI when that daemon requires a password (`&password=...` after `daemonPort`). Unreachable targets remain saved and retry automatically.
`ls` includes disabled and failed hosts. `inspect` includes safe connection details and recovery guidance.
JSON output never includes connection credentials.

`update --meta` replaces supplied keys; `--remove-meta` removes keys. Replacing a connection retains
the pinned daemon identity. Add `--replace-identity` with `--connection` only after verifying a changed
destination. `rm` removes the saved connection; agents and workspaces on that host keep running.

## Provider diagnostics

Ask the daemon to inspect the provider environment it actually uses:

```bash
paseo provider diagnostic claude
paseo provider diagnostic codex --json
paseo --host devbox:6767 provider diagnostic opencode
```

The diagnostic includes the configured command, daemon `PATH` and shell, matching binaries, resolved path, version, model count, and provider status. Use the global `--host` option for a remote daemon. This is the same diagnostic shown under **Settings → your host → Providers → provider → Diagnostic report**.

## Running agents

Use `paseo run` to start a new agent with a task. `--provider` is required; discover providers and models with `provider ls` and `provider models`:

```bash
paseo run --provider codex "implement user authentication"
paseo run --provider codex "refactor the API layer"
paseo run --provider codex --no-wait "run the focused test suite"
paseo run --provider codex --output-schema schema.json "name this branch"
paseo run --provider codex --new-workspace worktree --worktree-mode branch-off --new-branch feature/x --base origin/main "implement feature X"
paseo run --provider codex --workspace <workspace-id> "review the current diff"
paseo run --provider codex --output-schema schema.json "extract release notes"
paseo run --provider codex --output-schema '{"type":"object","properties":{"summary":{"type":"string"}},"required":["summary"]}' "summarize release notes"
```

From a human shell, a run without explicit workspace placement creates a new local workspace for the current directory. Use `--workspace <id>` to add the agent to an existing workspace, or `--new-workspace local|worktree` to explicitly create a separate workspace for the run.

With `--new-workspace`, use `--project <id>` to choose the project and `--no-background` to make the new workspace visible.

Worktree creation accepts `--worktree-mode branch-off|checkout-branch|checkout-pr` plus the matching `--new-branch`/`--base`, `--branch`, or `--pr-number`/`--forge` options. Use `--worktree-slug` to choose the managed directory slug.

[Asynchronous delegation](#asynchronous-delegation) explains how workspace placement affects parentage in an agent-launched run.

Use `--output-schema` to return only matching JSON output. You can pass a schema file path or an inline JSON schema object. This mode cannot be used with `--no-wait`.

Both `run` and `send` accept one prompt source: positional text, `--prompt <text>`, or `--prompt-file <path>`. Use `--prompt-file -` to read UTF-8 stdin explicitly; stdin is not read automatically. For example, `paseo run --provider codex --prompt-file task.md --no-wait --json`.

See [asynchronous delegation](#asynchronous-delegation) for when `paseo run` and `paseo send` wait and how to override it.

The old `run --background` and `-d` aliases still mean `--no-wait`. They are deprecated, hidden
from help, and print a warning to stderr. Use `--no-wait` in scripts. Workspace visibility is
selected separately with `workspace create --background`; this release does not repurpose
`run --background`.

## Workspace files, forge context, and review

Use `--workspace <id>` to select the checkout. File and forge commands also accept
`--cwd <host-path>`. Use `--host` when the workspace lives on another Paseo host.

```bash
paseo file cat src/config.ts --workspace "$WORKSPACE" --json > opened.json
revision=$(jq -er .revision opened.json)
paseo file write src/config.ts --workspace "$WORKSPACE" --input edited.ts --expected-revision "$revision"
paseo file watch src/config.ts --workspace "$WORKSPACE" --timeout 30000 --json
```

`file cat --json` returns base64 `content`. A stale save exits with status 1 and
error code `FILE_CONFLICT`. Read again to obtain the current bytes and revision.
`file watch` returns the next changed version, including when the file disappears.
Read again to load its content. `file write --input -` accepts bytes on stdin.
Omitting `--expected-revision` uses the revision read just before the write.

`file upload <local-file>` returns the host attachment path used for terminal
drops and composer attachments. `file download <host-path> <local-file>` saves
the complete bytes for opening or sharing, fails if the destination exists, and
uses mode 0600 on POSIX filesystems.

```bash
paseo forge search cache --workspace "$WORKSPACE" --kind issue --json
# Select one item by its URL and save that JSON object in a private directory.
paseo forge search cache --workspace "$WORKSPACE" --json |
  jq --arg url "$ISSUE_URL" '.items[] | select(.url == $url)' > selected-item.json
paseo send "$AGENT" "Investigate this issue" --attach forge-item:selected-item.json --no-wait
```

The JSON search response includes `authState`. Use `--kind pr` for pull or merge
requests. Both `run` and `send` accept the selected item, including its body.

```bash
paseo git diff --workspace "$WORKSPACE" --json
paseo review add src/config.ts --workspace "$WORKSPACE" --side new --line 12 --input comment.txt --draft ./review.json
paseo review list --draft ./review.json
paseo review edit "$COMMENT_ID" --input revised.txt --draft ./review.json
paseo review send "$AGENT" --draft ./review.json
```

Use `review discard <comment-id>` to remove a draft comment. The draft file
contains private comment text and diff excerpts. Keep it outside tracked files.
Draft operations require POSIX ownership, permissions, and no-follow opens.
The selected agent must belong to the draft workspace. If a line or its context
changed, check the diff and select the line again. Drafts are cleared after the
daemon accepts the chat message. If a terminated command leaves a
`<draft>.lock` directory, confirm the command ended before removing that empty
directory. Check the chat before retrying an interrupted send.

## Projects

Register the current directory as a project, then list the projects known to the daemon:

```bash
cd ~/dev/my-app
paseo project create
paseo project ls
```

Find project directories from recent provider sessions with `paseo project discover`.
Use `--provider claude` to search a single provider and `--json` to get its suggested root paths.
To register one of the paths, pass it to `paseo project create`.

Use the project ID from `paseo project ls` to rename, reset, or delete a project:

```bash
paseo project rename <project-id> "My app"
paseo project rename <project-id> --reset
paseo project delete <project-id>
```

`--reset` restores the name derived from the project directory. Deleting a project archives its active workspaces and removes the project from Paseo. It does not delete the project directory.

Upload an image from the machine running the CLI, import one from a URL, or restore
the automatic icon. The project name stays the same. `--url` downloads on the CLI
machine and accepts an image or a website, whose declared icon is used.

```bash
paseo project icon <project-id> --file ./logo.png
paseo project icon <project-id> --url https://example.com
paseo project icon <project-id> --reset
```

For a local daemon, `paseo project create [path]` defaults to the current directory and resolves relative paths on the CLI machine. When you use the global `--host` option or `PASEO_HOST`, provide a path that the target daemon can access:

```bash
paseo --host devbox:6767 project create /srv/repos/api
```

The remote daemon interprets that path on its own machine. See [Workspaces](/docs/workspaces) for how projects group working directories and sessions.

## Workspaces

Create a workspace independently when you want to prepare its files before starting an agent:

```bash
paseo workspace create --isolation local --path ~/dev/my-app --title main

paseo workspace create \
  --isolation worktree \
  --path ~/dev/my-app \
  --mode branch-off \
  --new-branch feature/auth \
  --worktree-slug feature-auth \
  --base origin/main

paseo workspace create \
  --isolation worktree \
  --path ~/dev/my-app \
  --mode checkout-branch \
  --branch feature/existing \
  --worktree-slug existing-copy

paseo workspace create \
  --isolation worktree \
  --path ~/dev/my-app \
  --mode checkout-pr \
  --pr-number 2186
```

`--isolation local` registers the supplied directory without creating a worktree.
Returned `isolation` and `workspace.kind` describe its actual Git classification: an external
linked worktree reports `worktree` even when registered with `local`. Classification does
not establish Paseo ownership.

To reuse a checkout you created in Git, list the repository's checkouts and pass the selected
row's `path` to workspace creation. With `--host`, provide the repository and checkout paths
as seen by that daemon.

```bash
paseo worktree ls --checkout --cwd /srv/repos/api --json
paseo workspace create --isolation local --project <project-id> --path /srv/repos/api-feature
```

On an existing Paseo-owned worktree, use `git base` to read or update the persistent
comparison branch. Pass a full local branch ref or remote-tracking ref to distinguish branches
with the same name. A workspace terminal already supplies its workspace ID.

```bash
paseo git base --workspace <workspace-id>
paseo git base --workspace <workspace-id> refs/remotes/origin/main
```

Add `--background` to hide a workspace from default discovery. Its agents and terminals keep
ordinary history, persistence, hooks, and restart recovery. `--no-background` explicitly overrides
caller-workspace inheritance; omission inherits when run by a Paseo agent and defaults to false
from a human shell. Change an existing workspace with `workspace update --background` or
`workspace update --no-background`.

```bash
paseo workspace create --isolation local --background --path /path/to/repo
paseo run --provider codex --workspace <workspace-id> --no-wait "review the checkout flow"
```

Exact workspace and agent IDs remain accessible regardless of listing visibility.

Then list, use, rename, or archive it:

```bash
paseo workspace ls
paseo workspace ls --background               # Also include background workspaces
paseo run --provider codex --workspace <workspace-id> "implement authentication"
paseo workspace rename <workspace-id> "Auth rework"
paseo workspace rename <workspace-id> --reset   # back to the branch or directory name
paseo workspace archive <workspace-id>
```

Inside an agent session, `PASEO_WORKSPACE_ID` holds the agent's own workspace ID, so an agent can run `paseo workspace rename "$PASEO_WORKSPACE_ID" "Auth rework"` or `paseo workspace archive "$PASEO_WORKSPACE_ID"` even when other workspaces share its directory.

The CLI checks Paseo-owned worktrees for changes, nonignored untracked files, commits absent from remote-tracking refs, and other running agents before archiving. Use `--force` to override the checks. If changes appear after the workspace record is archived, Paseo keeps the directory and reports its path. External directories are preserved.

Add `--forge <name>` to PR checkout when Paseo cannot infer the forge from the source checkout. See [Git worktrees](/docs/worktrees) for setup hooks and services.

### Update workspace settings

```bash
paseo workspace update <workspace-id> --no-background --title "Review" --pin
paseo workspace update <workspace-id> --reset-title --unpin
paseo workspace update <workspace-id> --add-label "Review" --remove-label "Done"
```

Combine options to apply them atomically. Omitted settings stay unchanged. Label options
are repeatable and use existing catalog names, ignoring case and extra whitespace;
unknown additions fail, and removing an absent assignment succeeds. Conflicting options
are rejected before any update. Editing a label's name or color is a separate catalog operation.

These updates require a host with workspace settings support. The existing
notification-only command below continues to work on hosts with notification support.
`workspace rename` remains a shortcut for changing or resetting the title.

### Workspace read state and archives

```bash
paseo workspace mark-unread <workspace-id>
paseo workspace mark-read <workspace-id>
paseo workspace archives --host 127.0.0.1:6768 --also-host 127.0.0.1:6769 --query "review" --limit 20 --json
paseo workspace archives --host 127.0.0.1:6768 --query "review" --limit 20 --cursor <next-cursor>
paseo workspace undo-archive <workspace-id>
```

Marking a workspace read clears attention while leaving pending permission
requests visible. Marking it unread requires an eligible finished agent.

Archive search includes workspaces without agents. It searches the selected
daemons, and any selected daemon failure makes the command fail. Each host
returns its own page and cursor. To continue a page, select that host and keep
the same query and `--background` setting. Background workspaces require
`--background`. Older daemons may support the first page only.

`PASEO_PASSWORD` applies to the primary daemon only. For additional hosts, use
endpoint credentials or the local credential for an endpoint that matches the
selected local daemon.

Undo restores the workspace and the agents archived with it. Use
`paseo workspace recover --inspect <workspace-id>` to check whether a workspace
can be recovered, and `paseo workspace recover <workspace-id>` to recover it.

For individual agents, search their archive and then use the exact agent ID
on the same host.

```bash
paseo agent archives --workspace <workspace-id> --query "review" --json
paseo agent unarchive <agent-id>
```

Agent archive search excludes subagents and includes background workspace
agents only with `--background`. To continue, pass `nextCursor` to `--cursor`
with the same host and filters. An agent's owning workspace must be active
before you unarchive the agent individually.

### Workspace notification policy

```bash
paseo workspace create --isolation local --path /absolute/repo --notifications off
paseo workspace update <workspace-id> --notifications on
paseo workspace ls --json
paseo daemon notifications rules get --json
paseo daemon notifications rules set '<reply-rules-json-array>'
paseo daemon notifications rules clear
paseo daemon notifications test
```

`notifications test` sends a push to every device registered with the host and prints one
result per device. `accepted` means the push service took it, not that the phone showed it.
`disabled` means that device turned notifications off. The command exits 1 if any push fails.

Create a workspace with the desired policy before `run --workspace`; `run` has no notification-policy flag. Listing reports workspace policy. Host reply-rule reads and mutations require daemon read/manage authority respectively; caller identity does not grant host authority.

## Terminals

Use the workspace ID when multiple workspaces share a directory:

```bash
paseo terminal create --workspace <workspace-id> --name Development
paseo terminal ls --workspace <workspace-id> --json
paseo terminal send-keys <terminal-id> -l "echo ready"
paseo terminal send-keys <terminal-id> Enter
paseo terminal capture <terminal-id>
paseo terminal attach <terminal-id>
paseo terminal resize <terminal-id> --rows 32 --cols 100
paseo terminal kill <terminal-id>
```

Creation defaults to the workspace directory. Add `--cwd <absolute-path>` to change the process directory while keeping that workspace as the owner. Unknown and archived workspace IDs fail.

Inside a managed agent session, creation defaults to the caller's scoped directory and workspace, even after the shell changes directory. Request the shell's current directory explicitly with `"$PASEO_CLI" terminal create --cwd "$PWD" --json`; caller directory restrictions still apply.

Outside a managed session, creation without `--workspace` opens the project at `--cwd` or the current directory and reuses its oldest active workspace. Listing without `--workspace` filters by `--cwd` or the current directory and can include multiple workspaces. `ls --all` lists every terminal on the host and cannot be combined with directory or workspace filters.

Use the exact terminal ID for `attach` and `resize`. Attach requires an interactive terminal. It replays the running PTY's screen and scrollback, sends keystrokes to it, and follows changes to your local terminal size. Press Ctrl+] to detach and leave the process running. Attach filters terminal queries and device control sequences, including clipboard requests. Resize accepts dimensions from 1 through 1000 and requires a host that acknowledges the change.

Create and list results include `id`, `name`, `cwd`, and `workspaceId`. Use `--json` for structured output and the global `--host` option to target another daemon. These commands require a host that supports the [workspace terminal API](/docs/sdk/reference#clientterminals); older hosts return an update message.

## Workspace scripts

List, start, and stop the scripts configured in a workspace's `paseo.json`:

```bash
paseo script ls
paseo script start web
paseo script stop web
```

By default, Paseo selects the workspace whose directory is the current directory. Pass `--cwd <path>` to select a different directory, or `--workspace <workspace-id>` when a directory has multiple workspaces. Use the global `--host` option to target another daemon. These commands also accept standard output options such as `--json`.

The output includes each script's lifecycle and supervised terminal ID. Services also include their assigned port, proxy URL, and health. See [Git worktrees](/docs/worktrees#scripts-and-services) for `paseo.json` configuration.

Use the workspace ID and configured service name to manage a running service's tunnel.

```bash
paseo script tunnel providers
paseo script tunnel ls --workspace <workspace-id>
paseo script tunnel open web --workspace <workspace-id> --provider <provider-id> --yes
paseo script tunnel close web --workspace <workspace-id>
```

Check the provider's availability before opening a tunnel. Pass `--yes` to confirm exposure through that provider. Closing the tunnel leaves the script running.

## Plugins

> **Trust every plugin you add.** `paseo plugin add` and `paseo plugin install` mean “I trust this codebase.” Plugin server code and Git preparation commands run unsandboxed with the daemon user's access on the daemon host; client contributions run inside Paseo. Dependencies and future updates are part of that decision. With the global `--host` option, commands run on the remote daemon host.

Create and manage trusted plugins on a daemon:

```bash
paseo plugin init ./plugin
paseo plugin init ./plugin --server-only
paseo plugin install ./plugin
paseo plugin add owner/slug
paseo plugin add git:owner/repository
paseo plugin add https://gitlab.com/group/repository.git --ref main
paseo plugin add git:owner/monorepo:plugins/review
# Browse the plugin gallery
paseo plugin search usage
paseo plugin info <plugin-id>

paseo plugin ls [id]
paseo plugin update my-plugin
paseo plugin update --all
paseo plugin reload my-plugin
paseo plugin logs my-plugin
paseo plugin disable my-plugin
paseo plugin enable my-plugin
paseo plugin remove my-plugin
```

`paseo plugin reload <id>` reports the result of the reload itself: it waits while the daemon stops
and starts the plugin, however long that takes, and it queues behind the daemon's other plugin work.
Cancelling the command or losing the connection does not stop the daemon's work, and no listing or
log entry settles what a cancelled reload did — the [Plugin reference](/docs/plugins/reference)
covers those interim states. Running the reload again is what reports the result: it waits behind the
outstanding one, then stops and starts the plugin once more.

Bare `owner/slug` installs a reviewed registry listing. Use `git:owner/repository` for GitHub
source, or `./plugin` for a local directory. Append `:<directory>` for a plugin in a monorepo.

`paseo plugin ls [id]` does not contact the remote. `paseo plugin logs <id>` returns the
plugin's recent daemon-side stdout and stderr. Add `--json` for structured entries, or run
`paseo --host <target> plugin logs <id>` for another daemon. See the
[Plugin reference](/docs/plugins/reference) for installation, trust, lifecycle, and log-retention
behavior.

## Listing agents

```bash
paseo ls                    # Non-archived agents in active workspaces
paseo ls -a                 # Also include archived and background agents, with a BACKGROUND column
paseo ls -g                 # Non-archived agents across all workspaces
paseo ls -a -g --json       # All agents, including archived, as JSON
paseo ls --background       # Also include background agents and agents in background workspaces
```

Use `agent query` for directory descendants, status sets, limits, and archived activity age, with independent archive/background inclusion:

```bash
paseo agent query --cwd /absolute/repo --status running --status idle --limit 20 --json
paseo agent query --include-archived --include-background --since-hours 48 --json
paseo agent status <exact-agent-id> --json
paseo agent activity <exact-agent-id> --limit 20 --json
```

Query defaults to 50 results and a 48-hour archived activity window; it uses the caller's directory when available. `agent status` returns the full snapshot, including stored-agent fallback, while `inspect` is a display-oriented projection. `agent activity` returns curated activity; `logs` provides timeline filtering and following. Do not treat their JSON shapes as interchangeable. See the [per-command JSON fields and parsing examples](#output-formats).

## Streaming output

Use `paseo attach` to stream an agent's output in real-time:

```bash
paseo attach abc123   # Attach to agent (Ctrl+C to detach)
```

Agent IDs can be shortened, `abc` works if it's unambiguous.

Anywhere a command takes an agent, you can also pass the agent's full session ID: the Claude Code session ID, Codex thread ID, or other provider ID that **Copy session ID** copies in the app. An exact agent ID wins over a session ID. Session IDs must be complete; they are never matched by prefix. When more than one agent holds the same session ID, the command fails and lists their agent IDs so you can pick one. An unknown session ID never imports or resumes a session; use `paseo import` for that. Older daemons may not resolve session IDs for `send`, `wait`, and other commands the daemon resolves.

## Sending messages

Send follow-up tasks to a running or idle agent:

Use the recipient's agent ID from `paseo ls`, or [copy it from the agent's tab](/docs/orchestration-workflows#send-a-prompt-to-another-agent).

```bash
paseo send <id> "now run the tests"
paseo send <id> --image screenshot.png "what's wrong here?"
paseo send <id> --no-wait "run this task"
paseo send <id> --behavior interrupt "stop and do this instead"
```

Leave `--behavior` out unless the message cannot wait. The defaults depend on who sends:

- From an agent (`PASEO_AGENT_ID` set), the default is `queue`. The message waits until the recipient's running turn ends. `--behavior steer` adds the message to the running turn, and `--behavior interrupt` stops the turn and starts a new one with the message. A steer or interrupt also delivers the messages you queued before it, in order.
- From a person, the default is `interrupt`. `--behavior steer` adds the message to the running turn instead.

If the recipient's provider cannot steer, `steer` interrupts the running turn instead. With `--no-wait`, the output says what happened to an agent's message and how to deliver a queued message now.

Switch an existing chat to another provider and send the first message in one step. Attachments use the same options as `send`:

```bash
paseo agent switch-provider <id> codex "Review this mockup" --image mockup.png --attach file:notes.txt
```

## Viewing logs

```bash
paseo logs <id>                  # Full timeline
paseo logs <id> -f               # Follow (streaming)
paseo logs <id> --tail 10        # Last 10 entries
paseo logs <id> --filter tools   # Only tool calls
```

## Waiting for agents

Block until an agent finishes its current task:

```bash
paseo wait <id>
paseo wait <id> --timeout 60   # 60 second timeout
```

Useful in scripts or when one agent needs to wait for another.

## Schedules

Run an agent on a cron schedule. The CLI also accepts simple cadence presets and compiles them to cron. See [Schedules from the CLI](/docs/schedules-cli) for the full reference.

```bash
paseo schedule create --every 30m --cwd ~/dev/my-app "Continue the refactor and leave a note."
paseo schedule ls --all
paseo schedule pause <id>
```

## Permissions

Agents may request permission for certain actions. Manage these from the CLI:

```bash
paseo permit ls                # List pending requests
paseo permit allow <id> --all  # Allow all pending for agent
paseo permit deny <id> --all   # Deny all pending
```

`permit allow <agent-id>` without a request ID allows **every pending request** for that agent. Use `--all` to make the batch selection explicit. `permit deny` requires a request ID or `--all`.

Once selection succeeds, permission responses return one row per selected request, including on failure. Connection, selection, and malformed command arguments still produce command errors. JSON remains an array; each row adds `status` (`confirmed`, `failed`, or `unconfirmed`) and an `error` when unsuccessful. Confirmed rows retain `result: "allowed"` or `"denied"`; unsuccessful rows use `result: "failed"` or `"unconfirmed"`. Human output shows the same status and error. The exit code is 1 if any row is unsuccessful.

`failed` means local validation prevented dispatch; if any selected question is invalid, no responses are sent and every selected request is reported as failed. `unconfirmed` means the response may have applied: transport and opaque daemon errors cannot establish otherwise. The CLI waits for every selected response within the SDK's existing confirmation deadlines and never retries automatically. Run `paseo permit ls --json` before retrying, then retry only requests still pending using their explicit IDs.

For a single request, pass its ID from `permit ls --json`:

```bash
paseo permit allow <agent-id> <request-id> --selected-action-id <action-id>
paseo permit allow <agent-id> <request-id> --updated-permissions '<permissions-json-array>'
paseo permit deny <agent-id> <request-id> --selected-action-id <action-id> --message "Declined"
```

Use the action ID and permission data supplied by the provider. Action selection and updated permission arrays cannot be combined with bulk approval.

## Agent modes

Change an agent's operational mode (provider-specific):

```bash
paseo agent mode <id> --list   # Show available modes
paseo agent mode <id> bypass   # Set bypass mode
paseo agent mode <id> plan     # Set plan mode
paseo agent detach <id>        # Make a subagent top-level
```

Detaching an existing agent is an explicit lifecycle action. The agent keeps running; only its relationship to its parent changes. For a new independent agent, use `run --relationship detached`.

## Profiles and provider discovery

```bash
paseo profile ls --json
paseo provider ls --full --json
paseo provider models <provider> --full --json
paseo provider inspect <provider> --cwd /absolute/repo --json
paseo provider inspect <provider> --model <model> --mode <mode> --thinking <thinking> --json
```

`provider modes <provider>` is an alias for `provider inspect <provider>` and returns the same modes and capabilities.

Read profile notes before delegation. There is no `run --profile` flag: copy `provider`, `model`, `modeId`, `thinkingOptionId`, and `featureValues` into `--provider`, `--model`, `--mode`, `--thinking`, and `--features-json`. Omit absent values. `provider inspect` accepts draft settings and reports capabilities/features; `provider diagnostic` checks installation. `--full --json` on provider/model discovery preserves canonical records rather than the display projection.

### Update a provider

```bash
paseo provider update <provider> --check   # Installed version and available update
paseo provider update <provider>           # Run the provider's own updater on the host
```

The command follows the update until it finishes and prints the updater's output. Running agents keep the old version until restarted.

### Cursor SDK account

```bash
paseo provider cursor-account status
paseo provider cursor-account sign-in            # Print a link and wait until it is used
paseo provider cursor-account sign-in --no-wait  # Return the link immediately
paseo provider cursor-account cancel
paseo provider cursor-account sign-out
```

Open the link in any browser. The host stores the account and ends an unused sign-in after five minutes.

## Agent runtime settings

```bash
paseo run --provider codex --feature fast_mode=true --no-wait "Review this branch"
paseo agent update <id> --model <model> --thinking <thinking> --name "Review"
paseo agent update <id> --clear-model --clear-thinking
paseo send <id> --mode <mode> --no-wait "Continue in this mode"
```

Use only feature IDs and values reported by `provider inspect`. `run`, `agent update`, and `provider inspect` accept repeatable `--feature` assignments, comma-separated assignments, and `--features-json`. These examples show syntax using illustrative feature IDs:

```bash
paseo agent update <id> --feature enabled=true --feature choice=fast
paseo agent update <id> --feature 'enabled=true,choice="a,b"'
paseo agent update <id> --features-json '{"choice":"a,b","count":2,"custom":{"level":2},"empty":""}'
```

The inner double quotes in `'choice="a,b"'` must reach the parser; shell quoting alone around `'choice=a,b'` does not protect the comma. Bare `true`, `false`, and `null` are typed; other values (including numerals) are strings. JSON accepts arbitrary values. Duplicate feature IDs, including across flag and JSON input, fail.

Combined updates apply mode, model, thinking, each feature, then metadata. This is not atomic: an error reports completed, failed, and unattempted steps. Earlier changes may remain, and a lost response can leave the failed step's outcome unknown. Inspect before retrying. `send --mode` sets mode before prompt dispatch; if dispatch fails, the mode change can remain.

## Asynchronous delegation

`run` and `send` return after startup or acceptance when Paseo will notify the caller. Other calls wait by default. Use `--wait` for a foreground result or `--no-wait` to return immediately. When a Paseo agent calls `run`, it creates a subagent in the caller's workspace by default. A different `--workspace` or `--new-workspace` creates a detached agent by default. Use `--relationship detached` or `--relationship subagent` to override either default. The subagent override requires an agent caller.

For a resolved caller, `run` defaults to finish, error, and permission notifications. `send` enables these notifications by default only for direct children of the caller. Use `--notify-on-finish` to subscribe for any recipient or `--no-notify-on-finish` to opt out. A human shell has no parent callback. Use `wait`, `agent status`, or `agent activity` when no callback is available; avoid repeated polling when notifications are enabled.

Use the daemon-provided `"$PASEO_CLI"` inside managed sessions, even when `paseo` is not on `PATH`, and preserve caller/home environment values. Keep the quotes around the executable path. Detached launches already have independent parentage; do not clear parent labels afterward. See [caller context and policy](/docs/mcp#caller-context-and-daemon-selection).

Replace an earlier message, or start over with the same settings:

```bash
paseo agent rewind <id> --to <message-id> --prompt "Use SQLite instead"
paseo agent clear <id> "Start with the failing test"
```

`rewind` with `--prompt` or `--prompt-file` rewinds the chat and then sends the new message. It accepts `--image` and `--attach`. If the send fails, the rewind stays in place and the error says so. `clear` creates a new agent with the same provider, model, mode, and workspace, then archives the old one. The app's `/exit` is `paseo archive`.

## Close, stop, archive, and delete

| Command                  | Effect                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `paseo stop <id>`        | Cancel the current run, keeping the agent available.                                                               |
| `paseo agent close <id>` | Close the runtime and persist its closed snapshot, preserving history. Replaces the former `kill_agent` operation. |
| `paseo archive <id>`     | Remove from active use. Interrupts a running agent; history remains.                                               |
| `paseo delete <id>`      | Hard-delete stored state, interrupting if needed.                                                                  |

Archiving your own agent or workspace can terminate the provider process and invoking shell before the CLI prints its result. A lost response or interrupted shell does not prove archive failed. Send the final handoff first, then have a parent or another external session perform cleanup and verify it with `agent status` or `workspace ls`. Workspace archive closes its agents and terminals; agent archive interrupts a running agent and succeeds without changes if already archived.

## Browser commands

All browser operations are available under `paseo browser`. See the [22-command browser reference](/docs/browser-tools) for tab selection, stale refs, uploads, and screenshot paths.

## Speech

```bash
paseo speech speak "The review is complete"
paseo speech speak --agent <agent-id> "The review is complete" --json
```

Speech uses the resolved caller's active daemon-managed voice session, or the explicit `--agent`. Text must contain 1–4000 non-whitespace characters. Success follows playback completion; interrupting the CLI cancels the request. A missing voice session or playback failure returns an error. This is not an audio-file generation command.

## Daemon management

Define an instance once, then start its saved configuration:

```bash
paseo daemon config set daemon.listen 127.0.0.1:6799 --home ~/paseo-test
paseo daemon config set daemon.relay.enabled false --home ~/paseo-test
paseo daemon start --home ~/paseo-test
paseo project ls --home ~/paseo-test
paseo daemon restart --home ~/paseo-test
paseo daemon stop --home ~/paseo-test
```

`start` runs in the background and reports the actual listening address and supervisor PID. It accepts only home selection and `--timeout <seconds>` (default 600). If waiting times out, the supervisor remains running: use the printed status, log, and stop instructions. A worker that exits before becoming ready makes startup fail.

`restart` requests a replacement worker from the existing supervisor. It rereads the file and retains the supervisor's original environment and arguments. Success confirms a different ready worker, following a changed address for a home target. It never starts a stopped daemon. A timeout reports whether the request was acknowledged; it does not prove why reconnection failed.

To replace the supervisor with the daemon from the CLI installation you invoke, use
`paseo daemon restart --home ~/paseo-test --replace-supervisor`. This local-only operation
checks the installation and saved configuration before stopping the captured daemon,
then starts a new supervisor using that saved configuration. It preserves desktop
management and keeps terminals by default; `--kill-terminals` closes them. Legacy
deployment environment overrides and launch arguments are replaced by managed configuration.
Success confirms a new supervisor and worker, the same server identity, and the invoked
installation's version. It refuses remote endpoints and competing supervisors. A failed
replacement can leave the daemon stopped; inspect `daemon status` and the daemon log
before retrying. This command restarts running work even when an idle upgrade is blocked.

`stop --home` waits for that local supervisor to exit. On POSIX it signals the supervisor without contacting a TCP endpoint. On Windows it uses the ready daemon's shutdown RPC; an unbound instance requires explicit `--force`. `--force` permits forced process-tree cleanup after the graceful timeout (default 15 seconds). `stop --host` only reports **shutdown requested**; remote process exit is not verified. A service manager may start another instance after the captured supervisor exits.

`status` separates local supervisor state, its published endpoint, the configured address, and RPC reachability. A stopped home is never probed at its configured address. An unbound live supervisor is **not ready**. If an authenticated local connection remains open but status details time out, the result stays `reachable` with a note explaining the unavailable details. Worker and provider fields are omitted. An explicit `--host` query still fails when its status request fails.

`reload` validates the file, applies runtime-safe changes, and reports `appliedPaths`, `restartRequiredPaths`, and `overrideControlledPaths`. It never implicitly restarts. Use `--json` or `--format yaml` for structured results. An older host lacking the capability reports that it needs an update.

`update` installs the latest release with npm on the selected host, restarts its worker, and confirms that the new version is running. Terminals stay open. Hosts managed by Paseo Desktop update through the desktop app instead.

```bash
paseo daemon update --host devbox:6767
```

`clients` lists the devices and sessions connected now. `tailscale` shows or changes whether the daemon also accepts Tailscale connections. Turning it off over Tailscale disconnects the CLI, so that requires `--yes`.

```bash
paseo daemon clients
paseo daemon tailscale status
paseo daemon tailscale on
paseo daemon tailscale off
```

`config` with `--host` edits a running daemon's settings, including the switches for agent tools and for keeping a Mac awake for the relay:

```bash
paseo daemon config get tools --host devbox:6767
paseo daemon config set tools.groups.browser true --host devbox:6767
paseo daemon config set relay.keepAwake true --host macbook:6767
```

These paths omit the `daemon.` prefix that `--home` uses. The tool groups are `orchestration`, `schedules`, `changeRequests`, and `browser`; `tools.enabled` is the main switch: turning it off hides every group, and turning it back on keeps each group's own setting. `unset` restores a switch's default.

The root aliases `start`, `status`, `restart`, `reload`, and `pair` use the same commands as `daemon`. Root `run` and `stop` remain agent operations.

### Foreground deployments and migration

Use environment overrides with the foreground deployment command:

```bash
PASEO_LISTEN=127.0.0.1:6799 PASEO_RELAY_ENABLED=false paseo daemon run --home ~/paseo-test
```

Foreground output streams text logs. `daemon run` rejects `--json` and `--format json/yaml`
before launching a process. Use `daemon start --json` or `daemon status --json` for
machine-readable results.

It stays attached until the supervisor exits or you cancel, without a readiness timeout. Worker restart retains these launch inputs. Stop and relaunch the deployment to change them. If the home already has a live supervisor, `run` returns `already_running` without owning or launching a foreground process.

Managed `start` ignores inherited daemon-setting overrides, including `PORT`, `PASEO_LISTEN`, relay, voice, and web UI settings. It preserves provider credentials and executable/runtime controls. `start --foreground` is removed; use `daemon run`. Former start/restart configuration flags such as `--port`, `--no-relay`, and `--web-ui` fail before side effects, with the corresponding `config set` migration. See [configuration edits](/docs/configuration#apply-changes).

### Select one daemon

Every daemon-connected CLI command accepts global `--home` or `--host`, before or after the command. A home selects a local supervisor's published endpoint; a host selects an explicit endpoint. There is no configured-address or default-port fallback.

| Selectors                                  | Result                                                 |
| ------------------------------------------ | ------------------------------------------------------ |
| `--home`                                   | That local home, overriding both environment selectors |
| `--host`                                   | That endpoint, overriding both environment selectors   |
| Both flags, or conflicting duplicate flags | `TARGET_AMBIGUOUS`                                     |
| Only `PASEO_HOME` or only `PASEO_HOST`     | The corresponding target                               |
| Both environment selectors, without a flag | `TARGET_AMBIGUOUS`                                     |
| Neither                                    | Default local home, `~/.paseo`                         |

Local-only `start`, `daemon run`, and `onboard` reject explicit `--host` and ignore `PASEO_HOST`. `daemon config` edits the local persisted file with `--home` and the running daemon's settings with `--host`. `set-password` also ignores `PASEO_HOST`, but `--host` changes the password on that daemon. If it already has a password, give the current one in `PASEO_PASSWORD`. As with every command, a password in the endpoint URL takes precedence. Endpoint operations retain TCP, Unix socket, Windows pipe, SSH, and pairing-offer transports. A host-side CLI controlling a container needs `--host` or `PASEO_HOST`.

Relay pairing connections allow up to 90 seconds for the initial handshake.

## Hub

```bash
paseo hub login [url]          # Approve and store organization-scoped CLI access
paseo hub init                 # Create and optionally deploy a starter trigger here
paseo hub connect [url]        # Enroll this daemon using CLI access
paseo hub projects             # List legacy projects in the authenticated organization
paseo hub status               # Show the current Hub relationship
paseo hub permissions list     # Show what this Hub may do on this daemon
paseo hub permissions grant hub.execute    # Let Hub automations run agents here
paseo hub permissions revoke hub.execute   # Take it back
paseo hub disconnect           # End it
paseo hub deploy               # Validate and install .paseo/triggers/*.yml
paseo hub deploy --dry-run     # Validate without installing
paseo hub deploy -p <project>   # Deploy an existing legacy project bundle
paseo hub run <trigger> [prompt]  # Start a manual.run trigger
paseo hub logout               # Remove the active stored CLI login
```

Run `paseo hub deploy` from the repository root. By default, it reads every direct `.paseo/triggers/*.yml` file in deterministic path order and validates all triggers before installing them one at a time.

If an installation fails after earlier ones succeeded, the error lists the installed files. `--dry-run` validates without creating or activating revisions. Pass `-p, --project <slug>` for an existing legacy project bundle.

`paseo hub login` opens the Hub approval page and stores an organization-scoped CLI credential under `PASEO_HOME`. In an interactive terminal, it offers to connect this daemon (default yes) and separately asks whether to grant `hub.execute` (default no).

`--json` and non-TTY logins never prompt. The stored CLI login stays separate from the daemon relationship created by `connect`.

`paseo hub init` requires a TTY, signs in and connects the daemon as needed, and selects a ready integration (or sends you to **Hub → Apps** if none is ready). It then prompts for an enabled provider on your daemon that exposes both a selectable model and at least one execution mode.

Providers that report zero execution modes (such as Pi) are filtered out by `paseo hub init`, but can still be configured in the Hub dashboard or in `.paseo/triggers/*.yml` and deployed with `paseo hub deploy`.

Setup next asks for the allowed sender identity (GitHub username, Slack member ID, or Discord user ID), validates the trigger against the connected daemon, writes `.paseo/triggers/<provider>-help.yml`, and asks whether to deploy. Replacing an existing starter file requires confirmation while preserving other trigger files. See the [generated starter trigger](/docs/hub/configuration#generated-starter-trigger).

`paseo hub run` starts a trigger that has a `manual.run` event:

```bash
paseo hub run triage
paseo hub run deploy -i environment=staging "ship the hotfix"
RUN_ID=$(paseo hub run triage --prompt-file report.md --quiet)
```

Set declared inputs with `-i name=value`, once per input. A value cannot contain spaces; put free text in the prompt or in `--prompt-file`. Hub receives inputs and prompt as one string, so `${{ paseo.prompt }}` starts with the `name=value` pairs, and pairs at the start of the prompt or prompt file set inputs too. If that text is untrusted, set every declared input with `-i`; Hub rejects a second value. In a terminal, omit the trigger to pick one, and answer for any required input you left out. Non-TTY, `--json`, and `--quiet` runs never prompt.

The command exits `0` when Hub accepts the run. It does not wait for the run to finish; follow it under **Activity** in Hub. In CI, set `PASEO_HUB_URL` and `PASEO_HUB_API_KEY`. The key needs `runs:dispatch`; add `configuration:validate` so `-i` names are checked before the run starts. The sender name is `paseo-cli`; pass `--actor <name>` when the trigger's `filters.from_users` restricts senders. If you don't know whether Hub received a request, retry with the `--delivery-key` from the error so the run starts once. Hub keeps the first request sent with a key, so use a new key when you change anything.

Interactive `paseo hub logout` checks for a daemon connected to the same Hub and asks whether to disconnect it before deleting the login. JSON and non-interactive logouts never prompt or disconnect unless you pass `--disconnect-daemon` (with optional `--force`). If disconnection fails, the login stays intact.

Every Hub command resolves its destination and credentials in order:

- Origin precedence: explicit `[url]` or `--hub`, then `PASEO_HUB_URL`, then the active stored login, then `https://hub.paseo.sh`.
- Credential precedence: `--api-key <secret>`, then `PASEO_HUB_API_KEY`, then a stored login matching the exact resolved origin.
- API keys passed via flags or environment variables are never written to disk, and stored credentials are never sent to another origin.

Human output prints the resolved destination before each action, while `--json` writes machine-readable output including the normalized Hub origin. Diagnostics name file paths without printing contents or credentials.

See [Daemons in Hub](/docs/hub/daemons), [Hub configuration](/docs/hub/configuration), and the [Hub public API](/docs/hub/api).

## Connecting to a remote daemon

The global `--host` option accepts either a local target (`host:port`, a unix socket, or a Windows pipe) or a pairing offer URL, the same `https://app.paseo.sh/#offer=...` link the mobile app uses for QR pairing. With an offer URL the CLI connects through the Paseo relay with end-to-end encryption, so you can drive a daemon on another machine without exposing it to the network.

Get an offer URL from the daemon you want to control:

```bash
paseo daemon pair          # prints the QR and link when relay is enabled
paseo daemon pair --relay  # enables relay without prompting
paseo daemon pair --json   # structured output; never prompts
```

Relay is off for new installations. A disabled relay returns a `RELAY_DISABLED` error; pass `--relay` to provide explicit consent. For a stopped home, pairing is labelled offline; `--relay` saves relay enablement and the offer includes a start instruction. A live but unreachable home never falls back to an offline identity. Relay pairing is end-to-end encrypted. See [Security](/docs/security).

Use it from anywhere:

```bash
paseo --host 'https://app.paseo.sh/#offer=eyJ2IjoyLC...' ls
paseo --host "$OFFER_URL" run --provider codex "fix the failing tests"
```

You can also set it once via `PASEO_HOST` instead of passing `--host` on every command. An explicit flag overrides the environment variable.

## Multi-agent workflows

The CLI is designed to be used by agents themselves. You can instruct an agent to spawn sub-agents for parallel work:

```bash
# Agent A spawns Agent B and waits for it
agent_id=$("$PASEO_CLI" run --provider codex --no-wait --quiet --title api-agent "implement the API")
"$PASEO_CLI" wait "$agent_id"
"$PASEO_CLI" logs "$agent_id" --tail 5
```

Agent B defaults to Agent A's workspace. See [Asynchronous delegation](#asynchronous-delegation) for how to choose a different workspace or relationship.

Simple implement + verify loop:

```bash
# Requires jq
while true; do
  "$PASEO_CLI" run --provider codex "make the tests pass" >/dev/null

  verdict=$("$PASEO_CLI" run --provider claude --output-schema '{"type":"object","properties":{"criteria_met":{"type":"boolean"}},"required":["criteria_met"],"additionalProperties":false}' "ensure tests all pass")
  if echo "$verdict" | jq -e '.criteria_met == true' >/dev/null; then
    echo "criteria met"
    break
  fi
done
```

This pattern enables hierarchical task decomposition, a lead agent can break down work, delegate to specialists, and synthesize results.

## Output formats

Most commands support multiple output formats for scripting:

```bash
paseo ls --json                # JSON output
paseo ls --format yaml         # YAML output
paseo ls -q                    # IDs only (quiet)
```

The JSON shape belongs to the command, not the output format. These existing fields are distinct contracts; scripts should use the command that supplies the data they need:

| Command                                         | JSON shape and fields                                                                                                                                                                                                            |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent run --no-wait --json`                    | Object: `agentId`, `title` (nullable), `provider`, `cwd`, `status`. Includes `guidance` when returning early with a finish notification.                                                                                         |
| `agent ls --json`                               | Array of display summaries: `id`, `shortId`, `name`, `provider`, `thinking`, `status`, `cwd`, `created`. `provider` may include the model, `cwd` may start with `~`, and `created` is relative text.                             |
| `agent query --json`                            | Array of rich directory entries: `id`, `title` (nullable), separate `provider` and `model`, absolute `cwd`, `createdAt`, `updatedAt`, `labels`, and optional attention fields such as `requiresAttention` and `attentionReason`. |
| `agent status <id> --json`                      | Object: `status` and `snapshot`. Read identity and runtime settings from `snapshot.id`, `snapshot.title`, `snapshot.provider`, `snapshot.model`, and `snapshot.cwd`.                                                             |
| `agent inspect <id> --json`                     | Display projection with capitalized fields such as `Id`, `Name`, `Provider`, `Model`, and `Cwd`. Prefer `status` for a full snapshot.                                                                                            |
| `workspace ls --json`                           | Array with `workspaceId`, `name`, `project`, `cwd`, and nested `workspace`; the ID field is not `id`.                                                                                                                            |
| `terminal create --json` / `terminal ls --json` | One object / an array with `id`, `name`, `cwd`, and `workspaceId`.                                                                                                                                                               |

Use `agent query` for model, absolute-path, timestamp, or attention checks rather than parsing display strings. Optional fields may be absent; nullable fields may be `null`. For example:

```bash
paseo agent query --cwd "$PWD" --include-background --json \
  | jq '.[] | {id, title, provider, model, cwd, createdAt, requiresAttention}'
paseo agent status "$agent_id" --json | jq '.snapshot | {id, title, model, cwd}'
paseo workspace ls --json | jq '.[] | {workspaceId, name, cwd}'
```

For launch scripts, parse stdout alone. Workspace notices and diagnostics go to stderr; merging them with `2>&1` makes JSON unparseable. In a managed session:

```bash
"$PASEO_CLI" agent run --provider codex --no-wait --title api-agent \
  --label task=api-agent --json "implement the API" >agent-run.json 2>agent-run.stderr
agent_id=$(jq -er '.agentId' agent-run.json)
```

Check both the launch exit status and the parser exit status before using the ID. A launch may have created an agent even if parsing or a later command fails. Choose a unique task label for each logical launch, then reconcile with `agent ls -a -g --label task=api-agent --json` and `agent status <id> --json` before retrying creation. In a compound launch-and-heartbeat script, a heartbeat failure calls for retrying the heartbeat alone once the agent is confirmed.

## Global options

- `--host <target>`, connect to a different daemon (`host:port`, unix socket, or `https://app.paseo.sh/#offer=...` for relay). See [Connecting to a remote daemon](#connecting-to-a-remote-daemon).
- `--json`, JSON output
- `-q, --quiet`, minimal output
- `--no-color`, disable colors
