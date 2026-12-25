import { Argument, Command } from "commander";
import { resolveCliVersion } from "../version.js";

const topics = {
  files: `Files: file ls/cat/write/watch/create/rename/duplicate/rm/download/suggest select a host
root with --workspace or --cwd. rename stays in the parent; duplicate chooses its
new name on the host. write --input <local-file|-> overwrites with concurrent-edit
detection; pass --expected-revision with the revision from the earlier cat --json
to protect that edit. watch returns the next changed version or times out.
cat --json returns base64 bytes; download creates a private local file. upload
sends to the host attachment store and returns its path.
forge search --json returns issue and PR items; save one JSON item and use
send or run --attach forge-item:<json-file> to attach it.
review add/edit/list/discard/send uses an explicit local --draft file. Run
review add --help for diff selection and review send --help for delivery.
Managed terminal create uses the caller's workspace and directory after shell cd.
Pass --cwd "$PWD" to request the shell directory.\n`,
  profiles: `Profiles: profile add <JSON> requires name/provider and generates an ID unless supplied.
profile update <id> <JSON> replaces supplied fields (including featureValues);
profile rm <id> removes it. Writes reject concurrent changes; read again before retrying.
run --profile <id> uses saved defaults; explicit settings win, provider must match,
and fork cannot use a profile. agent update <id> --profile <id> applies the bundle
in one request; provider failures can leave earlier settings applied.\n`,
  config: `Configuration: daemon config get/set/unset --home uses persisted local paths.
With --host it uses effective config paths (usage.enabled, providers.<id>, etc.).
Remote edits exclude agentTools, envOverrides, hostnames, cors, trustedProxies and relay, except relay.keepAwake on macOS hosts. Agent tool switches are tools.enabled and tools.groups.<group>.
Unset removes the saved value and restores the host default. provider enable/disable,
provider add <id> [JSON] (ACP catalog by default), provider rm, and usage on/off
use the connected host. JSON edit output reports the path and operation.

Project setup: project create <name> --mkdir --parent <daemon-path> creates one
new directory under an existing parent and registers it. project config get/set
requires --project <id> or --path <daemon-root>. set takes a full config JSON object;
pass --revision with get's revision JSON to reject stale edits (null for a missing
file). Omitting --revision intentionally replaces against a fresh host read.\n`,
  spend: `Spend: usage spend --json returns this host's recorded API spend by provider,
including trackingSince and carry already included in all-time. --time-zone <iana>
selects daily/monthly boundaries; it defaults to the caller's time zone.\n`,
  discovery: `Discovery: agent import --list [--provider <id>] [--cwd <daemon-path>] lists recent
sessions without importing them. provider features <provider> --cwd <daemon-path>
accepts --mode, --model and --thinking to inspect a draft's feature choices.
skills status/select/reconcile/uninstall manages host-provided skills. Select
exactly --all, --none or names. speech models ls/download/rm manages host speech
models. plugin catalog is read-only.

Host inspection: daemon status --json reports features and supports --latency.
daemon diagnostics collects a host report. daemon logs --tail 100 [-f] reads
local logs. provider refresh [provider] updates discovery.
Discover provider commands with agent commands <id> or provider commands
<provider[/model]> --cwd <host-path> [--mode <id>]. Use agent send <id>
'/command args' to invoke a listed command.
Read a provider-native child with agent subagents timeline <parent> <native-id>
--json. Native child IDs are scoped to their parent.
Use --before epoch:seq for older agent logs pages and --search for locations.
agent ls --attention lists unread agents. agent ack <id...> clears attention.\n`,
  checkout: `Checkout: git and pr commands use the selected host's daemon, with --workspace
or --cwd pointing to a directory on that host. Remote hosts require an explicit
target. --cwd overrides an ambient workspace; --cwd and --workspace conflict.
git merge merges this checkout into base; --from-base reverses the direction.
Destructive operations act directly. git commit generates a message when
--message is omitted and stages all changes unless --no-add-all is passed.
pr check accepts --check-run-id or --workflow-run-id.
workspace recover <id> --inspect checks recovery state; omit --inspect to restore.
workspace refs --query <q> searches refs in a selected checkout; workspace
validate-branch <branch> checks existence without switching branches.\n`,
};

const conventions = `Managed sessions: invoke "$PASEO_CLI" and preserve PASEO_AGENT_ID,
PASEO_AGENT_CWD, and PASEO_HOME. Provider policy and daemon permissions still apply.
Use <command> --help for flags. More topics: prime files|profiles|config|spend|discovery|checkout.

Identity: Paseo agent IDs and provider session IDs are different namespaces.
Use an exact agent ID or a unique agent-ID prefix. Use full provider session
IDs. If a match is ambiguous, choose an exact agent ID.

Launch: run needs --provider <provider[/model]> or --profile <id>. Discover
models and modes with provider models and provider inspect. For a visible worker,
use run --new-workspace local|worktree --project <id> --no-background. Worktree
branch-off accepts --base <ref>. Use --workspace <id> to reuse a workspace.
run and send accept one prompt source: positional text, --prompt, or --prompt-file
(use - for stdin). --attach accepts quoted text:, file:, github-issue:, and
github-pr: values. Repeat --attach for multiple items.

Managed run defaults to subagent in the caller's workspace and detached in a different or new workspace. Use --relationship to override.
agent detach <id> makes an existing subagent independent. Managed run notifies
its caller by default. Send notifies by default for a direct child; use
--notify-on-finish or --no-notify-on-finish to override. When Paseo will notify
you, run/send return early by default. Use --wait to wait for the result.
--wait-timeout and agent fork also default to waiting. --output-schema requires waiting.
For a one-way send, pass --no-notify-on-finish --no-wait.

Retries: use a unique --label task=<key>. After a lost response or launch error,
reconcile with agent ls -a -g --label task=<key> --json before retrying.
If a later heartbeat fails, confirm the agent and retry only the heartbeat.

Output: parse stdout only, keeping stderr separate. Run JSON includes agentId
and the resolved settings. agent status --json returns a snapshot; agent query
--json lists directory entries. agent logs <id> --full shows complete messages.
Use agent subagents <parent> --json for Paseo and provider-native child IDs.

Questions: use permit ls --json to read the request. Answer every question once,
using its header or ID and a string or Codex answer object. Use comma-separated
labels for a multi-select string. Leave an answer blank only if allowed. Example:
permit allow <agent> <req_id> --input '{"answers":{"Question 1":"chosen label or free text"}}'.

Archive: workspace archive checks Paseo-owned worktrees for local changes,
unpushed commits and other running agents. --force skips these checks. Send your
handoff before self-archive. It can stop the invoking shell before the CLI
prints a result. Verify from another session before retrying.
`;

export function createPrimeCommand(): Command {
  return new Command("prime")
    .description("Print offline, version-matched CLI conventions (plain text)")
    .addArgument(
      new Argument("[topic]", "Show conventions for one topic").choices(Object.keys(topics)),
    )
    .addHelpText(
      "after",
      "\nAlways prints a text document; global output-format flags do not change it.",
    )
    .action((topic: keyof typeof topics | undefined, _options, command: Command) => {
      const body = topic ? topics[topic] : conventions;
      command.configureOutput().writeOut!(
        `Paseo CLI ${resolveCliVersion()} conventions\n\n${body}`,
      );
    });
}
