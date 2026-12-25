# Codex remote workspaces

Use a remote workspace to run Codex tools in an existing directory on an
executor while keeping the Codex app-server, account, and conversation state
on the Paseo daemon host. Each workspace binds one executor and one working
directory. Every chat in the workspace inherits that binding. Codex uses the
controller's global instructions and the executor's project instructions.

## Register an executor

Install Codex 0.178.0 or later on the controller and executor. Start native
`codex exec-server` on the executor. Make the endpoint available through
protected ingress. The daemon accepts `wss:` URLs or loopback `ws:` URLs, such
as a port forwarded through an authenticated tunnel. Keep an unauthenticated
executor private. Route all simultaneous connections to a registered URL to
the same executor and filesystem, including attachment transfers alongside
open app-server connections. Replacing the executor behind that URL retains
the workspace binding. Changing the URL for a target ID requires creating a
new workspace.

Set named targets in the daemon's `config.json`:

```json
{
  "daemon": {
    "codexExecutionTargets": {
      "build": { "url": "ws://127.0.0.1:18780" }
    }
  }
}
```

Reload the daemon's configuration and reconnect clients after changing the
target list. Use the controller's existing
Codex account. Remote chats require that the controller has no
`environments.toml` override, enabled controller MCP server, or literal
`shell_environment_policy.set` values. Codex loads its effective settings,
including the active profile, before Paseo checks these conditions.

## Create a workspace

In **New workspace**, choose **Create a remote Codex workspace**, select the
executor, and enter its absolute working directory. To do the same from the CLI,
as a user or from an agent's shell:

```sh
paseo workspace create --target build --path /srv/project
paseo run --workspace <workspace-id> --provider codex 'Run the focused tests'
```

The workspace header names the executor. Open **Remote Codex** in the header's
`•••` menu for the working directory and what is unavailable.

Ask Codex to list its executor skills, or name a skill from
`$HOME/.agents/skills` on the executor in the prompt. Codex lists and reads
these skills through the executor. For a skill checked into the remote
project, ask Codex to read its `SKILL.md` by path. Paseo's slash menu is
unavailable for remote skill discovery.

Upload files and images in chat to give Codex a private copy on the executor.
You can also use `paseo send --attach file:PATH --image IMAGE AGENT PROMPT`.
Reading an existing upload requires workspace read access. Upload the file
again if it predates remote attachment support or has expired.
A prompt can carry up to 100 files and images totaling 50 MiB.

Linux and macOS executors keep chat uploads in a private directory under
their temporary directory. The executor schedules removal after 24 hours.
Copies stay available across a controller restart during that window. If the
executor host loses its cleanup process, its temporary-file policy governs
any remaining copies. The original uploads remain on the controller under its
usual retention policy, including for image previews and downloads.

Use Codex tools for files and commands on the executor. Paseo's host file
browser, text editor, terminals, Git actions, browser automation, and workspace
scripts are unavailable for remote workspaces. Executor image paths are
unavailable for timeline previews. Update older clients before launching chats
or sending prompts to a remote workspace.
