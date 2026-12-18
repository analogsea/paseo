import {
  agentLaunchSettingsMismatches,
  resolvedAgentLaunchSettings,
} from "@getpaseo/protocol/agent-launch-settings";
import { readAgentProfile, withProfileDefaults } from "../../utils/agent-profile.js";
import {
  mergeAttachments,
  collectAttachment,
  prepareAttachments,
  resolveAttachments,
} from "../../utils/agent-attachments.js";
import { prepareAgentFork, validateAgentForkBoundary } from "./fork.js";
import type {
  CreateAgentRequestOptions,
  CreateWorkspaceRequestOptions,
} from "@getpaseo/client/internal/daemon-client";
import { Command, Option } from "commander";
import type { AgentSnapshotPayload, WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import { finishNotificationGuidance } from "../../utils/finish-notification.js";
import { resolveCallerAgent } from "../../utils/caller-agent.js";
import { connectToDaemon } from "../../utils/client.js";
import { toCommandError } from "../../output/index.js";
import type {
  CommandOptions,
  SingleResult,
  OutputSchema,
  CommandError,
} from "../../output/index.js";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { lookup } from "mime-types";
import { parseDuration } from "../../utils/duration.js";
import { collectMultiple } from "../../utils/command-options.js";
import { resolveProviderAndModel } from "../../utils/provider-model.js";
import { parseFeatureValues } from "../../utils/feature-values.js";
import { resolvePromptInput } from "../../utils/prompt-input.js";
import {
  assertWorkspacePlacement,
  buildWorkspaceSource,
  guardWorktreeAction,
} from "../workspace/create.js";
import { warnAboutAliasedProject } from "../workspace/alias-warning.js";
import { assertModeBeforeWorkspaceCreate } from "./run-mode-check.js";

export { resolveProviderAndModel } from "../../utils/provider-model.js";

class IdleCreationOption extends Option {
  override attributeName(): string {
    return "noPrompt";
  }

  constructor() {
    super("--no-prompt", "Create an idle agent without starting a turn");
    this.negate = false;
  }
}

export function addRunOptions(cmd: Command, { fork = false }: { fork?: boolean } = {}): Command {
  if (!fork) cmd.addOption(new IdleCreationOption());
  return (
    cmd
      .description("Create and start an agent with a task")
      .argument("[prompt]", "The task/prompt for the agent")
      .option(
        "--attach <kind:value>",
        "Attach text:<text>, file:<local-path>, github-issue:<url>, github-pr:<url>, or forge-item:<json-file> (repeatable)",
        collectAttachment,
        [],
      )
      .option("--prompt <text>", "Provide the task/prompt inline as a flag")
      .option("--prompt-file <path>", "Read the task/prompt from a UTF-8 text file (- for stdin)")
      .option("--wait", "Wait for completion even when the caller will be notified")
      .option("--no-wait", "Return immediately without waiting for completion")
      // COMPAT(backgroundRunFlag): --background was the documented spelling of
      // --no-wait. Added in v0.2.0; remove after 2027-04-01.
      .addOption(new Option("-d, --background", "Legacy alias for --no-wait").hideHelp())
      // COMPAT(detachRunFlag): --detach used to mean background execution, not
      // ownership transfer. Added in v0.2.0; remove after 2027-01-17.
      .addOption(new Option("--detach", "Legacy alias for --no-wait").hideHelp())
      .option("--title <title>", "Assign a title to the agent and any newly created workspace")
      .addOption(new Option("--name <name>", "Hidden alias for --title").hideHelp())
      .option(
        "--provider <provider>",
        "Agent provider or provider/model; required without --profile (discover with paseo provider ls/models)",
      )
      .option("--profile <id>", "Saved profile ID; explicit settings override its defaults")
      .option(
        "--model <model>",
        "Model to use (e.g., claude-sonnet-4-20250514, claude-3-5-haiku-20241022)",
      )
      .option("--thinking <id>", "Thinking option ID to use for this run")
      .option("--mode <mode>", "Provider-specific mode (e.g., plan, default, bypass)")
      .option(
        "--feature <id=value>",
        "Set provider feature values (repeatable or comma-separated; use true, false, null, or strings)",
        collectMultiple,
        [],
      )
      .option("--features-json <object>", "Set provider feature values from a JSON object")
      .addOption(
        new Option(
          "--relationship <relationship>",
          fork
            ? "Set the new agent relationship"
            : "Agent callers default to subagent in their own workspace and detached in a different or new workspace",
        ).choices(["subagent", "detached"]),
      )
      .option("--notify-on-finish", "Notify the calling agent when this agent finishes")
      .option("--no-notify-on-finish", "Do not notify the calling agent when this agent finishes")
      .addOption(
        new Option(
          "--notifications <policy>",
          "Set notifications for a newly created workspace",
        ).choices(["on", "off"]),
      )
      .option("--new-workspace <local|worktree>", "Create a separate local or worktree workspace")
      .option("--project <id>", "Place a new workspace in this project")
      .option("--no-background", "Create a visible workspace instead of inheriting background")
      .addOption(new Option("--worktree <name>", "Legacy workspace isolation alias").hideHelp())
      .option(
        "--worktree-mode <mode>",
        "Worktree mode: branch-off, checkout-branch, or checkout-pr",
      )
      .option("--worktree-slug <slug>", "Managed worktree path slug")
      .option("--new-branch <name>", "New branch name for branch-off mode")
      .option(
        "--base <ref>",
        "Base ref for branch-off mode. A bare branch resolves remote-first; use refs/heads/<name> for local commits",
      )
      .option("--branch <name>", "Existing branch for checkout-branch mode")
      .option("--pr-number <n>", "Pull request or change request number for checkout-pr mode")
      .option("--forge <forge>", "Forge for checkout-pr mode")
      .option(
        "--workspace <id>",
        "Run in an existing workspace (defaults to the caller workspace when agent-scoped)",
      )
      .option(
        "--image <path>",
        "Attach image(s) to the initial prompt (can be used multiple times)",
        collectMultiple,
        [],
      )
      .option("--cwd <path>", "Working directory (default: current)")
      .option(
        "--env <key=value>",
        "Set environment variable(s) for the agent process (can be used multiple times)",
        collectMultiple,
        [],
      )
      .option(
        "--label <key=value>",
        "Add label(s) to the agent (can be used multiple times)",
        collectMultiple,
        [],
      )
      .option(
        "--wait-timeout <duration>",
        "Maximum time to wait for agent to finish (e.g., 30s, 5m, 1h, 1d). Default: no limit",
      )
      .option(
        "--output-schema <schema>",
        "Output JSON matching the provided schema file path or inline JSON schema",
      )
  );
}

/** Result type for agent run command */
export interface AgentRunResult {
  agentId: string;
  status: "created" | "running" | "completed" | "timeout" | "permission" | "error";
  provider: string;
  cwd: string;
  title: string | null;
  guidance?: string;
  workspaceId?: string;
  projectId?: string;
  isolation?: "local" | "worktree" | "remote";
  execution?: WorkspaceDescriptorPayload["execution"];
  background?: boolean;
  model?: string | null;
  thinkingOptionId?: string | null;
  currentModeId?: string | null;
}

/** Schema for agent run output */
export const agentRunSchema: OutputSchema<AgentRunResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId", width: 12 },
    { header: "STATUS", field: "status", width: 10 },
    { header: "PROVIDER", field: "provider", width: 10 },
    { header: "CWD", field: "cwd", width: 30 },
    { header: "TITLE", field: "title", width: 20 },
  ],
};

export interface AgentRunOptions extends CommandOptions {
  forkSource?: { agentId: string; boundaryMessageId?: string };
  noPrompt?: boolean;
  prompt?: string;
  promptFile?: string;
  wait?: boolean;
  background?: boolean;
  detach?: boolean;
  title?: string;
  name?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  mode?: string;
  feature?: string[];
  featuresJson?: string;
  relationship?: "subagent" | "detached";
  notifyOnFinish?: boolean;
  notifications?: "on" | "off";
  newWorkspace?: string;
  project?: string;
  worktree?: string;
  worktreeMode?: string;
  worktreeSlug?: string;
  newBranch?: string;
  base?: string;
  branch?: string;
  prNumber?: string;
  forge?: string;
  workspace?: string;
  image?: string[];
  attach?: string[];
  cwd?: string;
  env?: string[];
  label?: string[];
  waitTimeout?: string;
  outputSchema?: string;
  profile?: string;
}

function resolveNewWorkspaceKind(options: AgentRunOptions): string | undefined {
  return options.newWorkspace ?? (options.worktree ? "worktree" : undefined);
}

function shouldUseExplicitRuntimeCwd(
  options: AgentRunOptions,
  callerAgentId: string | undefined,
): boolean {
  return (
    options.cwd !== undefined &&
    !resolveNewWorkspaceKind(options) &&
    Boolean(options.workspace?.trim() || process.env.PASEO_WORKSPACE_ID?.trim() || callerAgentId)
  );
}

function buildRunWorkspaceSource(options: AgentRunOptions, cwd: string) {
  const newWorkspace = resolveNewWorkspaceKind(options) ?? "local";
  return buildWorkspaceSource({
    daemonTarget: options.daemonTarget,
    isolation: newWorkspace,
    path:
      newWorkspace === "worktree" && options.project && options.cwd === undefined ? undefined : cwd,
    project: options.project,
    mode: options.worktreeMode,
    worktreeSlug: options.worktreeSlug ?? options.worktree,
    newBranch: options.newBranch,
    base: options.base,
    branch: options.branch,
    prNumber: options.prNumber,
    forge: options.forge,
  });
}

function workspaceIsolation(
  kind: WorkspaceDescriptorPayload["workspaceKind"] | undefined,
): AgentRunResult["isolation"] {
  if (!kind) return undefined;
  return kind === "worktree" ? "worktree" : "local";
}

function toRunResult(
  agent: AgentSnapshotPayload,
  statusOverride?: AgentRunResult["status"],
  workspace?: Pick<RunWorkspace, "isolation" | "background" | "execution">,
): AgentRunResult {
  const settings = resolvedAgentLaunchSettings(agent);
  return {
    agentId: agent.id,
    status: statusOverride ?? (agent.status === "running" ? "running" : "created"),
    provider: agent.provider,
    cwd: workspace?.execution?.cwd ?? agent.cwd,
    ...(workspace?.execution ? { execution: workspace.execution } : {}),
    title: agent.title,
    workspaceId: agent.workspaceId,
    projectId: agent.projectId,
    isolation: workspace?.execution
      ? "remote"
      : (workspace?.isolation ?? workspaceIsolation(agent.workspaceKind)),
    background: workspace?.background ?? agent.workspaceBackground ?? agent.background ?? false,
    model: settings.model,
    thinkingOptionId: settings.thinkingOptionId,
    currentModeId: settings.modeId,
  };
}

function loadOutputSchema(value: string): Record<string, unknown> {
  const trimmed = value.trim();
  if (!trimmed) {
    const error: CommandError = {
      code: "INVALID_OUTPUT_SCHEMA",
      message: "--output-schema cannot be empty",
      details: "Provide a JSON schema file path or inline JSON object",
    };
    throw error;
  }

  let source = trimmed;
  if (!trimmed.startsWith("{")) {
    try {
      source = readFileSync(resolve(trimmed), "utf8");
    } catch (err) {
      if (err && typeof err === "object" && "code" in err) throw err;
      const message = err instanceof Error ? err.message : String(err);
      const error: CommandError = {
        code: "INVALID_OUTPUT_SCHEMA",
        message: `Failed to read output schema file: ${trimmed}`,
        details: message,
      };
      throw error;
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "INVALID_OUTPUT_SCHEMA",
      message: "Failed to parse output schema JSON",
      details: message,
    };
    throw error;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const error: CommandError = {
      code: "INVALID_OUTPUT_SCHEMA",
      message: "Output schema must be a JSON object",
    };
    throw error;
  }

  return parsed as Record<string, unknown>;
}

class StructuredRunStatusError extends Error {
  readonly kind: "timeout" | "permission" | "error" | "empty";

  constructor(kind: "timeout" | "permission" | "error" | "empty", message: string) {
    super(message);
    this.name = "StructuredRunStatusError";
    this.kind = kind;
  }
}

async function fetchStructuredOutput(
  caller: (structuredPrompt: string) => Promise<string>,
  prompt: string,
  outputSchema: ReturnType<typeof loadOutputSchema>,
  native: boolean,
): Promise<Record<string, unknown>> {
  const { getStructuredAgentResponse, StructuredAgentResponseError } =
    await import("@getpaseo/server/agent-response");
  try {
    return await getStructuredAgentResponse<Record<string, unknown>>({
      caller,
      prompt,
      schema: outputSchema,
      schemaName: "RunOutput",
      native,
    });
  } catch (err) {
    if (err instanceof StructuredRunStatusError) {
      throw {
        code: "OUTPUT_SCHEMA_FAILED",
        message: err.message,
      } satisfies CommandError;
    }
    if (err instanceof StructuredAgentResponseError) {
      throw {
        code: "OUTPUT_SCHEMA_FAILED",
        message: "Agent response did not match the required output schema",
        details:
          err.validationErrors.length > 0
            ? err.validationErrors.join("\n")
            : err.lastResponse || "No response",
      } satisfies CommandError;
    }
    throw err;
  }
}

type ConnectedDaemonClient = Awaited<ReturnType<typeof connectToDaemon>>;

export interface StructuredResponseTimelineClient {
  fetchAgentTimeline: ConnectedDaemonClient["fetchAgentTimeline"];
}

export async function resolveStructuredResponseMessage(options: {
  client: StructuredResponseTimelineClient;
  agentId: string;
  lastMessage: string | null;
}): Promise<string | null> {
  const direct = options.lastMessage?.trim();
  if (direct) {
    return direct;
  }

  try {
    const timeline = await options.client.fetchAgentTimeline(options.agentId, {
      direction: "tail",
      limit: 200,
    });
    for (let index = timeline.entries.length - 1; index >= 0; index -= 1) {
      const entry = timeline.entries[index];
      if (!entry || entry.item.type !== "assistant_message") {
        continue;
      }
      const text = entry.item.text.trim();
      if (text.length > 0) {
        return text;
      }
    }
  } catch {
    // Leave empty; caller will surface a consistent structured-output failure message.
  }

  return null;
}

function structuredRunSchema(output: Record<string, unknown>): OutputSchema<AgentRunResult> {
  return {
    ...agentRunSchema,
    serialize: () => output,
  };
}

function validateRunWorkspaceOptions(options: AgentRunOptions): void {
  const newWorkspace = resolveNewWorkspaceKind(options);
  if (
    options.newWorkspace &&
    options.newWorkspace !== "local" &&
    options.newWorkspace !== "worktree"
  ) {
    throw {
      code: "INVALID_OPTIONS",
      message: `Unsupported new workspace kind: ${options.newWorkspace}`,
      details: "Use --new-workspace local or --new-workspace worktree",
    } satisfies CommandError;
  }

  if (options.newWorkspace && options.worktree) {
    throw {
      code: "INVALID_OPTIONS",
      message: "--new-workspace and --worktree cannot be combined",
      details: "Use --new-workspace worktree and the supported worktree options",
    } satisfies CommandError;
  }

  if ((options.project !== undefined || options.background === false) && !newWorkspace) {
    throw {
      code: "INVALID_OPTIONS",
      message: "--project and --no-background require --new-workspace",
    } satisfies CommandError;
  }

  const hasWorktreeCreationOptions = [
    options.worktreeMode,
    options.worktreeSlug,
    options.newBranch,
    options.base,
    options.branch,
    options.prNumber,
    options.forge,
  ].some((value) => value !== undefined);
  if (hasWorktreeCreationOptions && newWorkspace !== "worktree") {
    throw {
      code: "INVALID_OPTIONS",
      message: "Worktree options require --new-workspace worktree",
      details: "Usage: paseo run --new-workspace worktree [worktree options] <prompt>",
    } satisfies CommandError;
  }

  if (newWorkspace === "worktree") {
    try {
      buildRunWorkspaceSource(options, options.cwd ?? process.cwd());
    } catch (error) {
      throw {
        code: "INVALID_OPTIONS",
        message: error instanceof Error ? error.message : String(error),
      } satisfies CommandError;
    }
  }

  if (options.newWorkspace && options.workspace) {
    throw {
      code: "INVALID_OPTIONS",
      message: "--new-workspace and --workspace cannot be combined",
      details: "Select an existing workspace or explicitly create a new one",
    } satisfies CommandError;
  }

  // COMPAT(worktreeRunFlag): --worktree implies a new worktree-isolated workspace.
  // Added in v0.2.0; remove after 2027-01-17.
  if (options.worktree && options.workspace) {
    throw {
      code: "INVALID_OPTIONS",
      message: "--worktree and --workspace cannot be combined",
      details: "Use --new-workspace worktree instead of the legacy --worktree flag",
    } satisfies CommandError;
  }
}

function validateRunOptions(options: AgentRunOptions, outputSchema: unknown): void {
  if (options.background) {
    console.error("Warning: --background (-d) is deprecated. Use --no-wait instead.");
  }

  validateRunWorkspaceOptions(options);

  if (outputSchema && !waitsForFinish(options)) {
    throw {
      code: "INVALID_OPTIONS",
      message: "--output-schema cannot be used with --no-wait",
      details: "Structured output requires waiting for the agent to finish",
    } satisfies CommandError;
  }
}

function validateRunCreateIntent(
  options: AgentRunOptions,
  callerAgentId: string | undefined,
  runtimeCwdRequested: boolean,
  orchestrationParityAvailable: boolean,
): void {
  if (options.relationship === "subagent" && !callerAgentId) {
    throw {
      code: "INVALID_OPTIONS",
      message: "--relationship subagent requires a calling agent context",
    } satisfies CommandError;
  }
  if (
    (options.relationship !== undefined ||
      options.notifyOnFinish !== undefined ||
      callerAgentId ||
      runtimeCwdRequested) &&
    !orchestrationParityAvailable
  ) {
    throw {
      code: "INVALID_OPTIONS",
      message: "Update the host to use agent orchestration parity options.",
    } satisfies CommandError;
  }
  if (
    options.notifications !== undefined &&
    !resolveNewWorkspaceKind(options) &&
    (options.workspace?.trim() || process.env.PASEO_WORKSPACE_ID?.trim() || callerAgentId)
  ) {
    throw {
      code: "INVALID_OPTIONS",
      message: "--notifications can only be set when creating a workspace",
    } satisfies CommandError;
  }
}

async function resolveRunCreateIntent(client: ConnectedDaemonClient, options: AgentRunOptions) {
  const caller = await resolveCallerAgent(client);
  const callerAgentId = caller?.id;
  const runtimeCwdRequested = shouldUseExplicitRuntimeCwd(options, callerAgentId);
  validateRunCreateIntent(
    options,
    callerAgentId,
    runtimeCwdRequested,
    client.getLastServerInfoMessage()?.features?.agentOrchestrationParity === true,
  );

  let relationship = options.relationship;
  if (caller && !options.forkSource && relationship === undefined) {
    const explicitWorkspaceId = options.workspace?.trim();
    if (explicitWorkspaceId && !caller.workspaceId) {
      throw {
        code: "WORKSPACE_NOT_FOUND",
        message:
          "Could not determine the calling agent's workspace. Pass --relationship explicitly.",
      } satisfies CommandError;
    }
    if (
      resolveNewWorkspaceKind(options) ||
      (explicitWorkspaceId && explicitWorkspaceId !== caller.workspaceId)
    ) {
      relationship = "detached";
    }
  }
  return { callerAgentId, relationship, runtimeCwdRequested };
}

export function waitsForFinish(
  options: Pick<AgentRunOptions, "wait" | "background" | "detach" | "forkSource">,
  defaultWait = true,
): boolean {
  return (
    (options.wait ?? (Boolean(options.forkSource) || defaultWait)) &&
    !options.background &&
    !options.detach
  );
}

function parseWaitTimeoutOption(waitTimeout: string | undefined): number {
  if (!waitTimeout) return 0;
  try {
    const ms = parseDuration(waitTimeout);
    if (ms <= 0) {
      throw new Error("Timeout must be positive");
    }
    return ms;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw {
      code: "INVALID_TIMEOUT",
      message: "Invalid wait timeout value",
      details: message,
    } satisfies CommandError;
  }
}

function loadRunImages(
  imagePaths: string[] | undefined,
): Array<{ data: string; mimeType: string }> | undefined {
  if (!imagePaths || imagePaths.length === 0) return undefined;
  return imagePaths.map((imagePath) => {
    const resolvedPath = resolve(imagePath);
    try {
      const imageData = readFileSync(resolvedPath);
      const mimeType = lookup(resolvedPath) || "application/octet-stream";
      if (!mimeType.startsWith("image/")) {
        throw new Error(`File is not an image: ${imagePath} (detected type: ${mimeType})`);
      }
      return {
        data: imageData.toString("base64"),
        fileName: basename(resolvedPath),
        mimeType,
      };
    } catch (err) {
      if (err && typeof err === "object" && "code" in err) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to read image ${imagePath}: ${message}`, { cause: err });
    }
  });
}

function parseRunLabels(labelFlags: string[] | undefined): Record<string, string> {
  return parseKeyValueFlags(labelFlags, {
    flagName: "--label",
    code: "INVALID_LABEL",
    noun: "label",
    pluralNoun: "Labels",
  });
}

function parseRunEnv(envFlags: string[] | undefined): Record<string, string> {
  return parseKeyValueFlags(envFlags, {
    flagName: "--env",
    code: "INVALID_ENV",
    noun: "environment variable",
    pluralNoun: "Environment variables",
  });
}

function parseKeyValueFlags(
  flags: string[] | undefined,
  options: {
    flagName: string;
    code: CommandError["code"];
    noun: string;
    pluralNoun: string;
  },
): Record<string, string> {
  const labels: Record<string, string> = {};
  if (!flags) return labels;
  for (const labelStr of flags) {
    const eqIndex = labelStr.indexOf("=");
    if (eqIndex === -1) {
      throw {
        code: options.code,
        message: `Invalid ${options.noun} format: ${labelStr}`,
        details: `${options.pluralNoun} must be in key=value format`,
      } satisfies CommandError;
    }
    const key = labelStr.slice(0, eqIndex);
    labels[key] = labelStr.slice(eqIndex + 1);
  }
  return labels;
}

// A workspace is the explicit home of a run: it owns the directory the agent
// runs in. The CLI resolves one before creating any agent, so no run leans on
// createAgent's legacy cwd->workspace fallback.
interface RunWorkspace {
  execution?: WorkspaceDescriptorPayload["execution"];
  modelValidationWarning?: string;
  modelPreflight?: Pick<CreateAgentRequestOptions, "agentId" | "modelPreflightKey">;
  background?: boolean;
  isolation?: AgentRunResult["isolation"];
  id?: string;
  cwd: string;
}

interface CreatedRunWorkspace {
  id: string;
  preserveCheckout: boolean;
}

export interface RunWorkspaceLookupClient {
  fetchWorkspaces(options: { filter: { query: string }; page: { limit: number } }): Promise<{
    entries: Array<{
      id: string;
      workspaceDirectory: string;
      execution?: WorkspaceDescriptorPayload["execution"];
      workspaceKind?: WorkspaceDescriptorPayload["workspaceKind"];
      background?: boolean;
    }>;
    pageInfo: { nextCursor: string | null };
  }>;
}

export async function resolveExistingRunWorkspace(
  client: RunWorkspaceLookupClient,
  workspaceId: string,
): Promise<RunWorkspace> {
  const result = await client.fetchWorkspaces({
    filter: { query: workspaceId },
    page: { limit: 200 },
  });
  const workspace = result.entries.find((entry) => entry.id === workspaceId);
  if (workspace) {
    return {
      id: workspace.id,
      cwd: workspace.workspaceDirectory,
      execution: workspace.execution,
      ...(workspace.background === undefined ? {} : { background: workspace.background }),
      ...(workspace.workspaceKind
        ? { isolation: workspace.workspaceKind === "worktree" ? "worktree" : "local" }
        : {}),
    };
  }

  throw {
    code: "WORKSPACE_NOT_FOUND",
    message: `Workspace not found: ${workspaceId}`,
  } satisfies CommandError;
}

// Workspace policy for `paseo run`. Precedence:
//   1. --workspace <id>            -> run in that existing workspace
//   2. caller agent                -> daemon resolves the caller's workspace
//   3. $PASEO_WORKSPACE_ID         -> exported by workspace terminals
//   4. --new-workspace <kind>      -> mint a new workspace explicitly
//   5. bare run                    -> mint a new local-backed workspace for cwd
async function resolveRunWorkspace(
  client: ConnectedDaemonClient,
  options: AgentRunOptions,
  cwd: string,
  callerAgentId: string | undefined,
  naming: Pick<CreateWorkspaceRequestOptions, "title" | "firstAgentContext">,
  onWorkspaceCreated: (workspace: CreatedRunWorkspace) => void,
): Promise<RunWorkspace> {
  const newWorkspace = resolveNewWorkspaceKind(options);
  if (!newWorkspace) {
    // An explicit ID always wins; a managed caller otherwise uses its daemon workspace.
    const explicit = options.workspace?.trim();
    if (!explicit && callerAgentId) return { cwd: options.cwd !== undefined ? resolve(cwd) : cwd };
    const workspaceId = explicit || process.env.PASEO_WORKSPACE_ID?.trim();
    if (workspaceId) {
      console.error(`Using workspace ${workspaceId}`);
      const workspace = await resolveExistingRunWorkspace(client, workspaceId);
      if (workspace.execution) {
        if (options.cwd !== undefined) {
          throw new Error("--cwd cannot change the execution directory of a remote workspace.");
        }
        console.error(
          `Remote execution on ${workspace.execution.targetId} at ${workspace.execution.cwd} · Uses controller Codex global instructions`,
        );
      }
      return options.cwd !== undefined ? { ...workspace, cwd: resolve(cwd) } : workspace;
    }
  }

  return createRunWorkspace(client, options, cwd, callerAgentId, naming, onWorkspaceCreated);
}

async function createRunWorkspace(
  client: ConnectedDaemonClient,
  options: AgentRunOptions,
  cwd: string,
  callerAgentId: string | undefined,
  naming: Pick<CreateWorkspaceRequestOptions, "title" | "firstAgentContext">,
  onWorkspaceCreated: (workspace: CreatedRunWorkspace) => void,
): Promise<RunWorkspace> {
  const { provider, model } = resolveProviderAndModel(options);
  await assertModeBeforeWorkspaceCreate(client, provider, options.mode);

  const source = buildRunWorkspaceSource(options, cwd);
  const recordWorkspace = (id: string) =>
    onWorkspaceCreated({ id, preserveCheckout: source.kind === "directory" });
  const result = await client.createWorkspace({
    source,
    ...guardWorktreeAction(client, source),
    launchModel:
      model && !options.env?.length ? { provider, model, agentId: randomUUID() } : undefined,
    callerAgentId,
    notifications: options.notifications,
    ...naming,
    background: options.background === false ? false : undefined,
    onEvent: ({ workspace }) => {
      if (workspace) recordWorkspace(workspace.id);
    },
  });

  if (result.workspace) recordWorkspace(result.workspace.id);
  if (!result.workspace || result.error) {
    throw {
      code: result.errorCode === "UNKNOWN_MODEL" ? result.errorCode : "WORKSPACE_CREATE_FAILED",
      message: result.error ?? "Failed to create workspace for this run",
    } satisfies CommandError;
  }

  const modelValidationWarning = reportModelValidationWarning(
    result.creation?.modelValidationWarning,
  );

  assertWorkspacePlacement(
    result.workspace,
    {
      isolation: resolveNewWorkspaceKind(options),
      project: options.project,
      background: options.background === false ? false : undefined,
    },
    options.cwd !== undefined && source.kind === "directory" ? source.path : undefined,
  );
  const branch = result.workspace.gitRuntime?.currentBranch;
  const label = branch ? `${result.workspace.name} (${branch})` : result.workspace.name;
  console.error(`Created workspace ${result.workspace.id} - ${label}`);
  await warnAboutAliasedProject({
    client,
    daemonTarget: options.daemonTarget,
    workspaceId: result.workspace.id,
    projectId: result.workspace.projectId,
  });
  if (result.setupSkippedReason) console.error(result.setupSkippedReason);
  console.error(
    "Tip: pass --workspace <id> (or set PASEO_WORKSPACE_ID) to run in an existing workspace.",
  );
  return {
    id: result.workspace.id,
    modelValidationWarning,
    modelPreflight: workspaceModelPreflight(result.creation),
    cwd: result.workspace.workspaceDirectory ?? cwd,
    isolation: result.workspace.workspaceKind === "worktree" ? "worktree" : "local",
    background: result.workspace.background ?? false,
  };
}

interface StructuredRunRequest {
  client: ConnectedDaemonClient;
  onAgentCreated: (agent: AgentSnapshotPayload) => void;
  attachments?: CreateAgentRequestOptions["attachments"];
  prompt: string;
  outputSchema: ReturnType<typeof loadOutputSchema>;
  provider: string;
  model: string | undefined;
  mode: string | undefined;
  title: string | undefined;
  thinkingOptionId: string | undefined;
  featureValues: Record<string, unknown>;
  hasFeatureValues: boolean;
  env: Record<string, string> | undefined;
  labels: Record<string, string>;
  images: Array<{ data: string; mimeType: string }> | undefined;
  workspaceId: string | undefined;
  workspace: RunWorkspace;
  verifyLaunchSettings: boolean;
  visible: boolean;
  cwd: string;
  callerAgentId: string | undefined;
  relationship: AgentRunOptions["relationship"];
  notifyOnFinish: boolean | undefined;
  runtimeCwd: string | undefined;
  waitTimeoutMs: number;
  runOptions: Pick<AgentRunOptions, "wait" | "background" | "detach" | "forkSource" | "noPrompt">;
}

function assertAgentSettings(
  request: Omit<StructuredRunRequest, "outputSchema">,
  agent: AgentSnapshotPayload,
): void {
  const mismatches = agentLaunchSettingsMismatches(
    { model: request.model, thinkingOptionId: request.thinkingOptionId, modeId: request.mode },
    agent,
  );
  if (request.workspaceId && request.workspaceId !== agent.workspaceId) {
    mismatches.unshift(
      `workspace: requested ${request.workspaceId}, got ${agent.workspaceId ?? "unset"}`,
    );
  }
  if (request.visible && agent.background) mismatches.push("background: requested false, got true");
  if (!mismatches.length) return;
  throw {
    code: "AGENT_SETTINGS_MISMATCH",
    message: `Agent ${agent.id} was created with different settings.`,
    details: mismatches.join("; "),
  } satisfies CommandError;
}

function agentCreateOptions(
  request: Omit<StructuredRunRequest, "outputSchema">,
  initialPrompt: string,
): CreateAgentRequestOptions {
  return {
    provider: request.provider,
    cwd: request.cwd,
    workspaceId: request.workspaceId,
    callerAgentId: request.callerAgentId,
    relationship: request.relationship,
    ...(request.notifyOnFinish !== undefined || request.callerAgentId
      ? { notifyOnFinish: request.notifyOnFinish ?? true }
      : {}),
    ...(request.runtimeCwd !== undefined ? { runtimeCwd: request.runtimeCwd } : {}),
    title: request.title,
    modeId: request.mode,
    model: request.model,
    thinkingOptionId: request.thinkingOptionId,
    ...(request.verifyLaunchSettings ? { verifyLaunchSettings: true } : {}),
    ...(request.visible ? { background: false } : {}),
    ...(request.hasFeatureValues ? { featureValues: request.featureValues } : {}),
    ...(request.runOptions.noPrompt ? {} : { initialPrompt }),
    images: request.images,
    attachments: request.attachments,
    env: request.env,
    labels: Object.keys(request.labels).length > 0 ? request.labels : undefined,
  };
}

function workspaceModelPreflight(
  snapshot: Awaited<ReturnType<ConnectedDaemonClient["createWorkspace"]>>["creation"],
): RunWorkspace["modelPreflight"] {
  return snapshot?.launchModel?.agentId
    ? { agentId: snapshot.launchModel.agentId, modelPreflightKey: snapshot.idempotencyKey }
    : undefined;
}

function reportModelValidationWarning(warning: string | undefined): string | undefined {
  if (warning) console.error(`Warning: ${warning}`);
  return warning;
}

async function createRunAgent(
  request: Omit<StructuredRunRequest, "outputSchema">,
  options: CreateAgentRequestOptions,
): Promise<AgentSnapshotPayload> {
  let warning = request.workspace.modelValidationWarning;
  const agent = await request.client.createAgent({
    ...options,
    ...request.workspace.modelPreflight,
    onEvent: ({ agent: readyAgent, modelValidationWarning }) => {
      if (readyAgent) request.onAgentCreated(readyAgent);
      if (modelValidationWarning && warning !== modelValidationWarning) {
        warning = reportModelValidationWarning(modelValidationWarning);
      }
    },
  });
  request.onAgentCreated(agent);
  return agent;
}

async function runStructuredAgent(
  request: StructuredRunRequest,
): Promise<SingleResult<AgentRunResult>> {
  let structuredAgent: AgentSnapshotPayload | null = null;
  const callStructuredTurn = async (structuredPrompt: string): Promise<string> => {
    if (!structuredAgent) {
      structuredAgent = await createRunAgent(request, {
        ...agentCreateOptions(request, structuredPrompt),
        outputSchema: request.outputSchema,
      });
    } else {
      await request.client.sendMessage(structuredAgent.id, structuredPrompt);
    }

    assertAgentSettings(request, structuredAgent);
    const state = await request.client.waitForFinish(structuredAgent.id, request.waitTimeoutMs);
    if (state.status === "timeout") {
      throw new StructuredRunStatusError("timeout", "Timed out waiting for structured output");
    }
    if (state.status === "permission") {
      throw new StructuredRunStatusError(
        "permission",
        "Agent is waiting for permission before producing structured output",
      );
    }
    if (state.status === "error") {
      throw new StructuredRunStatusError(
        "error",
        state.error ?? "Agent failed before producing structured output",
      );
    }

    const lastMessage = await resolveStructuredResponseMessage({
      client: request.client,
      agentId: structuredAgent.id,
      lastMessage: state.lastMessage,
    });
    if (!lastMessage) {
      throw new StructuredRunStatusError(
        "empty",
        "Agent finished without a structured output message",
      );
    }

    return lastMessage;
  };

  const output = await fetchStructuredOutput(
    callStructuredTurn,
    request.prompt,
    request.outputSchema,
    request.client
      .getLastServerInfoMessage()
      ?.features?.nativeStructuredOutputProviders?.includes(request.provider) === true,
  );
  if (!structuredAgent) {
    throw {
      code: "OUTPUT_SCHEMA_FAILED",
      message: "Agent finished without a structured output message",
    } satisfies CommandError;
  }

  await request.client.close();
  return {
    type: "single",
    data: toRunResult(structuredAgent, "completed", request.workspace),
    schema: structuredRunSchema(output),
  };
}

async function runStandardAgent(
  request: Omit<StructuredRunRequest, "outputSchema">,
): Promise<SingleResult<AgentRunResult>> {
  const agent = await createRunAgent(request, agentCreateOptions(request, request.prompt));

  assertAgentSettings(request, agent);
  const willNotify = Boolean(
    request.callerAgentId &&
    request.notifyOnFinish !== false &&
    (request.prompt?.trim() || request.images?.length || request.attachments?.length),
  );
  if (
    !request.runOptions.noPrompt &&
    waitsForFinish(request.runOptions, !willNotify || request.waitTimeoutMs > 0)
  ) {
    const state = await request.client.waitForFinish(agent.id, request.waitTimeoutMs);
    await request.client.close();

    const finalAgent = state.final ?? agent;
    const status: AgentRunResult["status"] = state.status === "idle" ? "completed" : state.status;
    return {
      type: "single",
      data: toRunResult(
        {
          ...finalAgent,
          projectId: finalAgent.projectId ?? agent.projectId,
          workspaceKind: finalAgent.workspaceKind ?? agent.workspaceKind,
          workspaceBackground: finalAgent.workspaceBackground ?? agent.workspaceBackground,
        },
        status,
        request.workspace,
      ),
      schema: agentRunSchema,
    };
  }

  await request.client.close();
  return {
    type: "single",
    data: {
      ...toRunResult(agent, undefined, request.workspace),
      ...(willNotify ? { guidance: finishNotificationGuidance } : {}),
    },
    schema: willNotify
      ? {
          ...agentRunSchema,
          columns: [...agentRunSchema.columns, { header: "GUIDANCE", field: "guidance" }],
        }
      : agentRunSchema,
  };
}

function shouldVerifyLaunchSettings(
  client: ConnectedDaemonClient,
  settings: Array<string | undefined>,
): boolean {
  return (
    settings.some((value) => value !== undefined) &&
    client.getLastServerInfoMessage()?.features?.verifyAgentLaunchSettings === true
  );
}

async function resolveRunPrompt(promptArgument: string | undefined, options: AgentRunOptions) {
  if (
    options.noPrompt &&
    ([
      promptArgument,
      options.prompt,
      options.promptFile,
      options.outputSchema,
      options.waitTimeout,
      options.forkSource,
    ].some((value) => value !== undefined) ||
      options.attach?.length ||
      options.image?.length ||
      options.wait === true)
  ) {
    throw {
      code: "CONFLICTING_PROMPT_INPUT",
      message:
        "--no-prompt cannot be used with a prompt, attachments, fork, output schema or waiting.",
    } satisfies CommandError;
  }
  return options.noPrompt
    ? ""
    : await resolvePromptInput({
        promptArgument,
        promptOption: options.prompt,
        promptFile: options.promptFile,
      });
}

export async function runRunCommand(
  promptArgument: string | undefined,
  options: AgentRunOptions,
  _command: Command,
): Promise<SingleResult<AgentRunResult>> {
  validateRunProfileOptions(options);
  validateAgentForkBoundary(options);
  const prompt = await resolveRunPrompt(promptArgument, options);
  const preparedAttachments = await prepareAttachments(options.attach);
  const outputSchema = options.outputSchema ? loadOutputSchema(options.outputSchema) : undefined;

  validateRunOptions(options, outputSchema);
  const waitTimeoutMs = parseWaitTimeoutOption(options.waitTimeout);
  validateRunProviderOptions(options);

  const client = await connectToDaemon({ target: options.daemonTarget });
  let createdWorkspace: CreatedRunWorkspace | undefined;
  let createdAgent: AgentSnapshotPayload | undefined;

  try {
    if (options.profile)
      options = withProfileDefaults(options, await readAgentProfile(client, options.profile));
    const forkAttachments = await prepareAgentFork(client, options);
    const resolvedProviderModel = resolveProviderAndModel(options);
    const resolvedTitle = options.title ?? options.name;
    // Resolve working directory
    const cwd = options.cwd ?? process.cwd();
    const thinkingOptionId = options.thinking?.trim();
    if (options.thinking !== undefined && !thinkingOptionId) {
      const error: CommandError = {
        code: "INVALID_THINKING_OPTION",
        message: "--thinking cannot be empty",
        details:
          'Provide a thinking option ID. Use "paseo provider models <provider> --thinking" to list valid IDs.',
      };
      throw error;
    }

    const images = loadRunImages(options.image);

    const labels = parseRunLabels(options.label);
    const env = parseRunEnv(options.env);
    const featureValues = parseFeatureValues(options.feature, options.featuresJson);
    const hasFeatureValues = Boolean(options.feature?.length) || options.featuresJson !== undefined;
    const requestEnv = Object.keys(env).length > 0 ? env : undefined;

    const verifyLaunchSettings = shouldVerifyLaunchSettings(client, [
      resolvedProviderModel.model,
      thinkingOptionId,
      options.mode,
    ]);
    const { callerAgentId, relationship, runtimeCwdRequested } = await resolveRunCreateIntent(
      client,
      options,
    );
    const workspace = await resolveRunWorkspace(
      client,
      options,
      cwd,
      callerAgentId,
      resolvedTitle !== undefined
        ? { title: resolvedTitle }
        : { firstAgentContext: { prompt: prompt.trim() } },
      (created) => {
        createdWorkspace = created;
      },
    );
    const workspaceId = workspace.id;
    const runCwd = workspace.cwd;
    const explicitAttachments = await resolveAttachments(client, preparedAttachments, runCwd);
    const attachments = mergeAttachments(explicitAttachments, forkAttachments);
    const runtimeCwd = runtimeCwdRequested ? runCwd : undefined;

    const request = {
      client,
      onAgentCreated: (agent: AgentSnapshotPayload) => {
        createdAgent = agent;
      },
      attachments,
      prompt,
      provider: resolvedProviderModel.provider,
      model: resolvedProviderModel.model,
      mode: options.mode,
      title: resolvedTitle,
      thinkingOptionId,
      featureValues,
      hasFeatureValues,
      env: requestEnv,
      labels,
      images,
      workspaceId,
      workspace,
      verifyLaunchSettings,
      visible: options.background === false,
      cwd: runCwd,
      callerAgentId,
      relationship,
      notifyOnFinish: options.notifyOnFinish,
      runtimeCwd,
      waitTimeoutMs,
      runOptions: options,
    };
    return outputSchema
      ? await runStructuredAgent({ ...request, outputSchema })
      : await runStandardAgent(request);
  } catch (error) {
    throw await runFailure(client, error, createdWorkspace, createdAgent);
  }
}

async function runFailure(
  client: ConnectedDaemonClient,
  error: unknown,
  workspace: CreatedRunWorkspace | undefined,
  agent: AgentSnapshotPayload | undefined,
): Promise<CommandError> {
  const failure =
    error && typeof error === "object" && "code" in error
      ? toCommandError(error)
      : {
          code: "AGENT_CREATE_FAILED",
          message: `Failed to create agent: ${error instanceof Error ? error.message : String(error)}`,
        };

  try {
    if (workspace && (!agent || (agent.workspaceId && agent.workspaceId !== workspace.id))) {
      const archive = await client.archiveWorkspace(workspace.id, undefined, {
        onlyIfEmpty: { preserveCheckout: workspace.preserveCheckout },
      });
      if (archive.error || !archive.archivedAt) {
        throw new Error(archive.error ?? "Workspace archive did not return an archive timestamp.");
      }
      if (archive.directoryLeftBehind) {
        throw new Error(
          `Worktree kept at ${archive.directoryLeftBehind.path}. ${archive.directoryLeftBehind.reason}`,
        );
      }
    }
    return failure;
  } catch (cleanupError) {
    const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    console.error(`Workspace ${workspace?.id} needs cleanup after the failed launch. ${message}`);
    return { ...failure, workspaceId: workspace?.id };
  } finally {
    await client.close().catch(() => {});
  }
}

function validateRunProfileOptions(options: AgentRunOptions): void {
  if (options.profile && options.forkSource)
    throw new Error("--profile cannot be combined with fork");
}

function validateRunProviderOptions(options: AgentRunOptions): void {
  if (!options.forkSource && !options.profile) resolveProviderAndModel(options);
}
