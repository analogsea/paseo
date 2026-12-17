import { Command, Option } from "commander";
import { runWorkspaceReadCommand, runUndoArchiveCommand } from "./archive-actions.js";
import { runWorkspaceArchives } from "./archives.js";
import { withOutput } from "../../output/index.js";
import { addJsonAndDaemonHostOptions, collectMultiple } from "../../utils/command-options.js";
import { runArchiveCommand } from "./archive.js";
import { runCreateCommand } from "./create.js";
import { runInspectCommand } from "./inspect.js";
import { createWorkspaceLabelCommand } from "./label.js";
import { runRefsCommand, runValidateBranchCommand } from "./refs.js";
import { runRecoverCommand } from "./recover.js";
import { runLsCommand } from "./ls.js";
import { runRenameCommand } from "./rename.js";
import { runSetupCommand } from "./setup.js";
import { runUpdateCommand } from "./update.js";

export function createWorkspaceCommand(): Command {
  const workspace = new Command("workspace").description("Manage workspaces");

  addJsonAndDaemonHostOptions(
    workspace
      .command("setup")
      .description("Allow and run setup for a workspace")
      .argument("<workspace-id>", "Workspace id")
      .option("--status", "Read setup status without running setup"),
  ).action(withOutput(runSetupCommand));

  addJsonAndDaemonHostOptions(
    workspace
      .command("create")
      .description("Create a workspace")
      .option(
        "--isolation <local|worktree>",
        "Register a local directory or create a managed worktree",
      )
      .addHelpText(
        "after",
        "\n--isolation local registers --path without creating a worktree. Returned isolation and workspace.kind reflect the directory's actual Git classification: an external linked worktree reports worktree even when registered with local. Classification does not establish Paseo ownership.",
      )
      .option("--target <id>", "Daemon-approved Codex execution target")
      .option("--path <path>", "Local directory, source checkout, or absolute remote cwd")
      .option("--project <id>", "Existing project id")
      .option("--title <title>", "Workspace title")
      .addOption(
        new Option("--notifications <on|off>", "Workspace notifications").choices(["on", "off"]),
      )
      .option(
        "--mode <mode>",
        "Worktree mode: branch-off, checkout-branch, or checkout-pr (default: branch-off)",
      )
      .option("--worktree-slug <slug>", "Managed worktree path slug")
      .option("--new-branch <name>", "New branch name (--mode branch-off)")
      .option(
        "--base <ref>",
        "Base ref (--mode branch-off). A bare branch resolves remote-first; use refs/heads/<name> for local commits",
      )
      .option("--branch <name>", "Existing branch (--mode checkout-branch)")
      .option("--pr-number <n>", "Pull request or change request number (--mode checkout-pr)")
      .option("--forge <forge>", "Forge for --mode checkout-pr (default: source checkout)")
      .option("--background", "Create a background workspace")
      .option("--no-background", "Create a visible workspace instead of inheriting background"),
  ).action(withOutput(runCreateCommand));

  addJsonAndDaemonHostOptions(
    workspace
      .command("inspect")
      .description("Inspect a workspace descriptor")
      .argument("<workspace-id>", "Exact workspace id"),
  ).action(withOutput(runInspectCommand));

  addJsonAndDaemonHostOptions(
    workspace
      .command("ls")
      .description("List active workspaces")
      .option("--background", "Include background workspaces"),
  ).action(withOutput(runLsCommand));

  addJsonAndDaemonHostOptions(
    workspace
      .command("rename")
      .description("Set a workspace's user-visible title")
      .argument("[workspace-id]", "Workspace id")
      .argument("[title]", "New workspace title")
      .option("--reset", "Clear the title and revert to the branch or directory name")
      .option("--current", "Rename the current agent's workspace")
      // Commander 12 accepts excess positionals by default, which would rename to
      // the first word of an unquoted multi-word title and silently drop the rest.
      .allowExcessArguments(false),
  ).action(withOutput(runRenameCommand));

  addJsonAndDaemonHostOptions(
    workspace
      .command("update")
      .description("Update workspace settings atomically")
      .argument("<workspace-id>", "Workspace id")
      .addOption(
        new Option("--notifications <on|off>", "Workspace notifications").choices(["on", "off"]),
      )
      .option("--background", "Hide from normal discovery")
      .option("--no-background", "Show in normal discovery")
      .addOption(new Option("--title <title>", "Workspace title").conflicts("resetTitle"))
      .addOption(
        new Option("--reset-title", "Restore the branch or directory name").conflicts("title"),
      )
      .addOption(new Option("--pin", "Pin the workspace").conflicts("unpin"))
      .addOption(new Option("--unpin", "Unpin the workspace").conflicts("pin"))
      .option("--add-label <name>", "Assign an existing label (repeatable)", collectLabels)
      .option("--remove-label <name>", "Remove a label assignment (repeatable)", collectLabels)
      .allowExcessArguments(false),
  ).action(withOutput(runUpdateCommand));

  addJsonAndDaemonHostOptions(
    workspace
      .command("archive")
      .description("Archive a workspace and everything it owns")
      .option(
        "--force",
        "Archive even if the worktree has local changes, unpushed commits, or running agents",
      )
      .addHelpText(
        "after",
        "\nArchive removes a Paseo-owned worktree only when it has no local changes, untracked non-ignored files, unpushed commits, or other running agents. --force overrides these checks. External directories are preserved.\n\nArchiving your own workspace can terminate the invoking shell before a result is printed. Send the handoff first; use an external session for cleanup and verification.",
      )
      .argument("<workspace-id>", "Workspace id"),
  ).action(withOutput(runArchiveCommand));

  addJsonAndDaemonHostOptions(
    workspace
      .command("archives")
      .description("Search archived workspaces on selected hosts")
      .option("--query <text>", "Match workspace, project, branch, or agent title")
      .option("--background", "Include background workspaces")
      .option("--limit <n>", "Limit per host (1-200; default: 50)")
      .option("--cursor <cursor>", "Continue one host using its next cursor")
      .option(
        "--also-host <endpoint>",
        "Search an additional explicit daemon endpoint (repeatable)",
        collectMultiple,
        [],
      )
      .allowExcessArguments(false),
  ).action(withOutput(runWorkspaceArchives));

  for (const [name, description, read] of [
    ["mark-read", "Clear workspace attention", true],
    ["mark-unread", "Mark a workspace unread", false],
  ] as const) {
    addJsonAndDaemonHostOptions(
      workspace
        .command(name)
        .description(description)
        .argument("<workspace-id>", "Exact workspace id")
        .allowExcessArguments(false),
    ).action(
      withOutput(
        (
          workspaceId: string,
          options: Parameters<typeof runWorkspaceReadCommand>[1],
          _command: Command,
        ) => runWorkspaceReadCommand(workspaceId, options, read),
      ),
    );
  }

  addJsonAndDaemonHostOptions(
    workspace
      .command("undo-archive")
      .description("Undo a workspace's latest archive and restore the agents it archived")
      .argument("<workspace-id>", "Exact workspace id")
      .allowExcessArguments(false),
  ).action(
    withOutput(
      (
        workspaceId: string,
        options: Parameters<typeof runUndoArchiveCommand>[1],
        _command: Command,
      ) => runUndoArchiveCommand(workspaceId, options),
    ),
  );

  workspace.addCommand(createWorkspaceLabelCommand());
  addJsonAndDaemonHostOptions(
    workspace
      .command("recover")
      .allowExcessArguments(false)
      .description("Restore a recoverable workspace")
      .argument("<workspace-id>")
      .option("--inspect", "Read recovery availability without restoring"),
  ).action(withOutput(runRecoverCommand));
  addJsonAndDaemonHostOptions(
    workspace
      .command("refs")
      .allowExcessArguments(false)
      .description("Search branches and pull requests; forge is inferred from checkout")
      .option("--path <cwd>", "Checkout directory on the host (default: current)")
      .option("--query <query>", "Search query")
      .addOption(
        new Option("--kind <kind>", "Search only branches or pull requests").choices([
          "pr",
          "branch",
        ]),
      ),
  ).action(withOutput(runRefsCommand));
  addJsonAndDaemonHostOptions(
    workspace
      .command("validate-branch")
      .allowExcessArguments(false)
      .description("Validate an existing branch without switching it")
      .argument("<branch>")
      .option("--path <cwd>", "Checkout directory on the host (default: current)"),
  ).action(withOutput(runValidateBranchCommand));
  return workspace;
}

function collectLabels(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}
