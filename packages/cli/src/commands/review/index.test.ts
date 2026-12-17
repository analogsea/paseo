import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runReview } from "./index.js";
import type { connectToDaemon } from "../../utils/client.js";

const file = {
  path: "example.txt",
  isNew: false,
  isDeleted: false,
  additions: 1,
  deletions: 1,
  hunks: [
    {
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 1,
      lines: [
        { type: "header", content: "@@ -1 +1 @@" },
        { type: "remove", content: "before" },
        { type: "add", content: "after" },
      ],
    },
  ],
};

it("keeps local drafts private, survives rejected sends and clears admitted feedback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cli-review-"));
  const input = join(directory, "input");
  const draft = join(directory, "draft.json");
  const options = {
    draft,
    input,
    workspace: "ws",
    line: "1",
    side: "new",
    daemonTarget: { kind: "endpoint", endpoint: "ws://mock" },
  } as const;
  const client = {
    getLastServerInfoMessage: vi.fn().mockReturnValue({ serverId: "host" }),
    fetchWorkspaces: vi
      .fn()
      .mockResolvedValue({ entries: [{ id: "ws", workspaceDirectory: "/fixture" }] }),
    getCheckoutDiff: vi.fn().mockResolvedValue({ files: [file], error: null }),
    fetchAgent: vi.fn().mockResolvedValue({ agent: { id: "recipient", workspaceId: "ws" } }),
    sendAgentMessage: vi.fn().mockResolvedValue({ messageId: "message" }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const connect = vi.fn().mockResolvedValue(client) as unknown as typeof connectToDaemon;
  try {
    await writeFile(input, "private first draft");
    if (process.platform === "win32") {
      await expect(runReview("add", file.path, options, connect)).rejects.toMatchObject({
        code: "REVIEW_DRAFT_PRIVACY_UNSUPPORTED",
      });
      await expect(stat(draft)).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    const added = await runReview("add", file.path, options, connect);
    expect((await stat(draft)).mode & 0o777).toBe(0o600);
    const id = String(added.data.id);
    const discarded = await runReview("add", file.path, { ...options, side: "old" }, connect);
    await runReview("discard", String(discarded.data.id), options, connect);
    await writeFile(input, "private revised draft");
    await runReview("edit", id, options, connect);
    const list = await runReview("list", "", options, connect);
    expect(list.data.comments).toMatchObject([
      { id, filePath: file.path, lineNumber: 1, side: "new" },
    ]);
    expect(JSON.stringify(list)).not.toContain("private");
    const saved = await readFile(draft, "utf8");
    client.fetchAgent.mockResolvedValueOnce({ agent: { id: "recipient", workspaceId: "other" } });
    await expect(runReview("send", "recipient", options, connect)).rejects.toMatchObject({
      code: "INVALID_REVIEW_RECIPIENT",
    });
    expect(client.sendAgentMessage).not.toHaveBeenCalled();
    client.getCheckoutDiff.mockResolvedValueOnce({ files: [], error: null });
    await expect(runReview("send", "recipient", options, connect)).rejects.toMatchObject({
      code: "STALE_REVIEW_SELECTION",
    });
    client.sendAgentMessage.mockRejectedValueOnce(new Error("permission denied"));
    await expect(runReview("send", "recipient", options, connect)).rejects.toThrow(
      "permission denied",
    );
    expect(await readFile(draft, "utf8")).toBe(saved);
    const result = await runReview("send", "recipient", options, connect);
    expect(result.data).toMatchObject({ messageId: "message", commentCount: 1 });
    expect(client.sendAgentMessage).toHaveBeenLastCalledWith(
      "recipient",
      "Please address this code review.",
      {
        attachments: [
          expect.objectContaining({
            type: "review",
            cwd: "/fixture",
            mode: "uncommitted",
            comments: [
              expect.objectContaining({
                body: "private revised draft",
                context: expect.objectContaining({
                  targetLine: {
                    oldLineNumber: null,
                    newLineNumber: 1,
                    content: "after",
                    type: "add",
                  },
                }),
              }),
            ],
          }),
        ],
      },
    );
    expect(JSON.parse(await readFile(draft, "utf8")).comments).toEqual([]);
    const alias = join(directory, "alias");
    await symlink(draft, alias);
    await expect(
      runReview("list", "", { ...options, draft: alias }, connect),
    ).rejects.toMatchObject({ code: "ELOOP" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
