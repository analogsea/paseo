import { randomUUID } from "node:crypto";
import { Command, Option } from "commander";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ReviewAttachment } from "@getpaseo/protocol/messages";
import { buildReviewComment } from "@getpaseo/protocol/review-context";
import { withOutput, type CommandOptions, type OutputSchema } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { requireFeature, resolveLocalGitWorkspaceCwd } from "../git/run.js";
import { inputBytes } from "../file/run.js";
import { readDraft, withDraftLock, writeDraft, type Draft } from "./draft.js";

interface Options extends CommandOptions {
  draft: string;
  workspace?: string;
  side?: "old" | "new";
  line?: string;
  input?: string;
  mode?: Draft["mode"];
  base?: string;
  ignoreWhitespace?: boolean;
}

type Operation = "add" | "list" | "edit" | "discard" | "send";
type Result = Record<string, unknown>;
const schema: OutputSchema<Result> = {
  idField: (data) => String(data.id ?? data.agentId ?? ""),
  columns: [{ header: "RESULT", field: (data) => JSON.stringify(data) }],
  renderHuman: (result) => (result.type === "single" ? JSON.stringify(result.data, null, 2) : ""),
};

async function getDiff(client: DaemonClient, draft: Draft) {
  if (draft.mode === "all") requireFeature(client, "checkoutDiffAll");
  const diff = await client.getCheckoutDiff(draft.cwd, {
    mode: draft.mode,
    baseRef: draft.baseRef,
    ignoreWhitespace: draft.ignoreWhitespace,
  });
  if (diff.error) throw { code: "REVIEW_DIFF_FAILED", message: diff.error.message };
  return diff.files;
}

async function resolveDraftScope(client: DaemonClient, options: Options, draft: Draft | null) {
  const workspaceId = options.workspace ?? draft?.workspaceId ?? process.env.PASEO_WORKSPACE_ID;
  if (!workspaceId)
    throw { code: "MISSING_TARGET", message: "Pass --workspace when creating a review draft" };
  const cwd = await resolveLocalGitWorkspaceCwd(client, workspaceId);
  const serverId = client.getLastServerInfoMessage()?.serverId;
  if (!serverId)
    throw {
      code: "HOST_ID_UNAVAILABLE",
      message: "The selected host did not provide its identity",
    };
  const next: Draft = {
    version: 1,
    serverId,
    workspaceId,
    cwd,
    mode: options.mode ?? draft?.mode ?? "uncommitted",
    baseRef: options.base ?? draft?.baseRef,
    ignoreWhitespace: options.ignoreWhitespace ?? draft?.ignoreWhitespace ?? false,
    comments: draft?.comments ?? [],
  };
  const scopeFields = [
    "serverId",
    "workspaceId",
    "cwd",
    "mode",
    "baseRef",
    "ignoreWhitespace",
  ] as const;
  if (draft && scopeFields.some((key) => draft[key] !== next[key])) {
    throw {
      code: "REVIEW_SCOPE_MISMATCH",
      message: "Use a separate draft file for another review scope",
    };
  }

  return next;
}

async function addComment(
  client: DaemonClient,
  path: string,
  body: string,
  options: Options,
  draft: Draft | null,
) {
  const next = await resolveDraftScope(client, options, draft);
  const lineNumber = Number(options.line);
  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1 || !options.side)
    throw {
      code: "INVALID_OPTIONS",
      message: "Choose --side old|new and a positive --line number",
    };
  const comment = buildReviewComment(
    { filePath: path, side: options.side, lineNumber, body },
    await getDiff(client, next),
  );
  if (!comment)
    throw {
      code: "REVIEW_SELECTION_NOT_FOUND",
      message: "The selected line is absent from the workspace diff",
    };
  const id = randomUUID();
  next.comments.push({ id, comment });
  await writeDraft(options.draft, next, draft !== null);
  return { id, filePath: path, side: comment.side, lineNumber };
}

async function sendReview(client: DaemonClient, agentId: string, draft: Draft, draftPath: string) {
  if (client.getLastServerInfoMessage()?.serverId !== draft.serverId)
    throw {
      code: "REVIEW_SCOPE_MISMATCH",
      message: "Select the host where this draft was created",
    };
  const cwd = await resolveLocalGitWorkspaceCwd(client, draft.workspaceId);
  if (cwd !== draft.cwd)
    throw { code: "REVIEW_SCOPE_MISMATCH", message: "The draft workspace directory changed" };
  const recipient = (await client.fetchAgent({ agentId }))?.agent;
  if (
    recipient?.id !== agentId ||
    recipient.workspaceId !== draft.workspaceId ||
    recipient.archivedAt
  )
    throw {
      code: "INVALID_REVIEW_RECIPIENT",
      message: "Choose an active agent ID in the draft workspace",
    };
  if (!draft.comments.length)
    throw { code: "EMPTY_REVIEW_DRAFT", message: "Add a comment before sending review feedback" };
  const files = await getDiff(client, draft);
  const comments = draft.comments.map(({ id, comment }) => {
    const current = buildReviewComment(comment, files);
    if (!current || JSON.stringify(current.context) !== JSON.stringify(comment.context)) {
      throw {
        code: "STALE_REVIEW_SELECTION",
        message: `Review selection ${id} changed. Verify the diff and select the line again.`,
      };
    }
    return current;
  });
  const attachment: ReviewAttachment = {
    type: "review",
    mimeType: "application/paseo-review",
    cwd: draft.cwd,
    mode: draft.mode,
    baseRef: draft.baseRef ?? null,
    comments,
  };
  const receipt = await client.sendAgentMessage(agentId, "Please address this code review.", {
    attachments: [attachment],
  });
  try {
    await writeDraft(draftPath, { ...draft, comments: [] }, true);
  } catch {
    throw {
      code: "REVIEW_SENT_DRAFT_RETAINED",
      message: "The agent accepted the review, but the local draft could not be cleared",
      details: { agentId, messageId: receipt.messageId },
    };
  }
  return {
    agentId,
    messageId: receipt.messageId,
    status: receipt.deliveryStatus ?? "sent",
    commentCount: comments.length,
  };
}

export async function runReview(
  operation: Operation,
  target: string,
  options: Options,
  connect: typeof connectToDaemon = connectToDaemon,
) {
  let body = "";
  if (operation === "add" || operation === "edit") {
    if (!options.input) throw { code: "INVALID_OPTIONS", message: "Pass --input <file|->" };
    body = new TextDecoder("utf-8", { fatal: true }).decode(await inputBytes(options.input)).trim();
    if (!body) throw { code: "INVALID_OPTIONS", message: "The comment must be nonempty" };
  }
  const data = await withDraftLock(options.draft, async (): Promise<Result> => {
    const draft = await readDraft(options.draft);
    if (!draft && operation !== "add")
      throw { code: "REVIEW_DRAFT_NOT_FOUND", message: "The selected review draft does not exist" };
    if (operation === "list") {
      const { serverId, workspaceId, mode, comments } = draft!;
      return {
        serverId,
        workspaceId,
        mode,
        comments: comments.map(({ id, comment }) => ({
          id,
          filePath: comment.filePath,
          side: comment.side,
          lineNumber: comment.lineNumber,
        })),
      };
    }
    if (operation === "edit" || operation === "discard") {
      const current = draft!;
      const entry = current.comments.find(({ id }) => id === target);
      if (!entry)
        throw {
          code: "REVIEW_COMMENT_NOT_FOUND",
          message: "The comment ID is absent from this draft",
        };
      if (operation === "edit") entry.comment.body = body;
      else current.comments = current.comments.filter(({ id }) => id !== target);
      await writeDraft(options.draft, current, true);
      return { id: target, status: operation === "edit" ? "edited" : "discarded" };
    }
    const client = await connect({ target: options.daemonTarget });
    try {
      if (operation === "add") return await addComment(client, target, body, options, draft);
      return await sendReview(client, target, draft!, options.draft);
    } finally {
      await client.close().catch(() => undefined);
    }
  });
  return { type: "single" as const, data, schema };
}

export function createReviewCommand(): Command {
  const review = new Command("review").description(
    "Draft feedback on diff lines and send it to an agent",
  );
  const subcommand = (name: string, description: string) =>
    addJsonAndDaemonHostOptions(review.command(name).description(description))
      .allowExcessArguments(false)
      .requiredOption("--draft <path>", "Private local draft file");

  subcommand("add <path>", "Draft a comment on a workspace diff line")
    .option("--workspace <id>", "Target workspace ID")
    .addOption(
      new Option("--side <side>", "Select the old or new side of the diff")
        .choices(["old", "new"])
        .makeOptionMandatory(),
    )
    .requiredOption("--line <n>", "Line number on the selected side")
    .requiredOption("--input <file>", "UTF-8 comment file, or - for stdin")
    .addOption(
      new Option("--mode <mode>", "Diff comparison").choices(["uncommitted", "base", "all"]),
    )
    .option("--base <ref>", "Base branch for the comparison")
    .option("--ignore-whitespace", "Ignore whitespace in the diff")
    .action(
      withOutput<Result, [string]>(async (path, options) =>
        runReview("add", path, options as Options),
      ),
    );
  subcommand("list", "List draft comment IDs and selections").action(
    withOutput<Result, []>(async (options) => runReview("list", "", options as Options)),
  );
  subcommand("edit <id>", "Replace the text of a draft comment")
    .requiredOption("--input <file>", "UTF-8 comment file, or - for stdin")
    .action(
      withOutput<Result, [string]>(async (id, options) =>
        runReview("edit", id, options as Options),
      ),
    );
  subcommand("discard <id>", "Discard a draft comment").action(
    withOutput<Result, [string]>(async (id, options) =>
      runReview("discard", id, options as Options),
    ),
  );
  subcommand("send <agent-id>", "Send the draft to an agent in the same workspace").action(
    withOutput<Result, [string]>(async (agentId, options) =>
      runReview("send", agentId, options as Options),
    ),
  );
  return review;
}
