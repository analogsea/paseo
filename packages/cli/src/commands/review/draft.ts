import { constants } from "node:fs";
import { mkdir, open, rmdir } from "node:fs/promises";
import { z } from "zod";
import { ReviewAttachmentCommentSchema } from "@getpaseo/protocol/messages";
import { writePrivateFile } from "../../utils/private-file.js";

const schema = z.strictObject({
  version: z.literal(1),
  serverId: z.string().min(1),
  workspaceId: z.string().min(1),
  cwd: z.string().min(1),
  mode: z.enum(["uncommitted", "base", "all"]),
  baseRef: z.string().optional(),
  ignoreWhitespace: z.boolean(),
  comments: z.array(z.strictObject({ id: z.uuid(), comment: ReviewAttachmentCommentSchema })),
});
export type Draft = z.infer<typeof schema>;

export async function readDraft(path: string): Promise<Draft | null> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!file) return null;
  try {
    const status = await file.stat();
    if (
      !status.isFile() ||
      (status.mode & 0o077) !== 0 ||
      status.nlink !== 1 ||
      (process.getuid && status.uid !== process.getuid())
    ) {
      throw {
        code: "UNSAFE_REVIEW_DRAFT",
        message: "Use a private, caller-owned regular draft file",
      };
    }
    const raw = await file.readFile("utf8");
    let input: unknown;
    try {
      input = JSON.parse(raw);
    } catch {
      throw { code: "INVALID_REVIEW_DRAFT", message: "Invalid review draft file" };
    }
    const draft = schema.safeParse(input);
    if (!draft.success)
      throw { code: "INVALID_REVIEW_DRAFT", message: "Invalid review draft file" };
    return draft.data;
  } finally {
    await file.close();
  }
}

export async function writeDraft(path: string, draft: Draft, replace: boolean): Promise<void> {
  await writePrivateFile(path, JSON.stringify(draft) + "\n", replace, true);
}

export async function withDraftLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  if (typeof process.getuid !== "function" || !constants.O_NOFOLLOW) {
    throw {
      code: "REVIEW_DRAFT_PRIVACY_UNSUPPORTED",
      message: "Review drafts require POSIX file ownership, permissions, and no-follow opens",
    };
  }
  const lock = path + ".lock";
  await mkdir(lock, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST")
      throw {
        code: "REVIEW_DRAFT_BUSY",
        message: "The draft has a lock from another review operation",
      };
    throw error;
  });
  try {
    return await action();
  } finally {
    await rmdir(lock);
  }
}
