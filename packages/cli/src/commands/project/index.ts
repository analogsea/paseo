import { projectConfigCommand } from "./config.js";
import { Command } from "commander";
import { withOutput } from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { runCreateCommand } from "./create.js";
import { runDeleteCommand } from "./delete.js";
import { runDiscoverCommand } from "./discover.js";
import { runIconCommand } from "./icon.js";
import { runLsCommand } from "./ls.js";
import { runRenameCommand } from "./rename.js";

export function createProjectCommand(): Command {
  const project = new Command("project").description("Manage projects");

  addJsonAndDaemonHostOptions(
    project
      .command("create")
      .description("Register a project directory")
      .argument("[path]", "Project directory (or new directory name with --mkdir)")
      .option("--mkdir", "Create one directory and register it")
      .option("--parent <daemon-path>", "Existing daemon-side parent directory for --mkdir"),
  ).action(withOutput(runCreateCommand));

  addJsonAndDaemonHostOptions(project.command("ls").description("List projects")).action(
    withOutput(runLsCommand),
  );

  addJsonAndDaemonHostOptions(
    project
      .command("discover")
      .description("Discover unregistered projects from recent provider sessions")
      .option("--provider <id>", "Search only this provider")
      .allowExcessArguments(false),
  ).action(withOutput(runDiscoverCommand));

  addJsonAndDaemonHostOptions(
    project
      .command("icon")
      .description("Set or reset a project's icon")
      .argument("<project-id>", "Project id")
      .option("--file <path>", "Upload an image file from the CLI machine")
      .option("--url <url>", "Download an image, or a website's icon, on the CLI machine")
      .option("--reset", "Restore the automatic icon")
      .allowExcessArguments(false),
  ).action(withOutput(runIconCommand));

  addJsonAndDaemonHostOptions(
    project
      .command("rename")
      .description("Set a project's user-visible name")
      .argument("<project-id>", "Project id")
      .argument("[name]", "New project name")
      .option("--reset", "Clear the custom name and use the directory name")
      .allowExcessArguments(false),
  ).action(withOutput(runRenameCommand));

  addJsonAndDaemonHostOptions(
    project
      .command("delete")
      .description("Delete a project and its workspaces")
      .argument("<project-id>", "Project id"),
  ).action(withOutput(runDeleteCommand));

  project.addCommand(projectConfigCommand());
  return project;
}
