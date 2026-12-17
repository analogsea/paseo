import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runForgeSearch } from "./index.js";
import { prepareAttachments, resolveAttachments } from "../../utils/agent-attachments.js";
import type { connectToDaemon } from "../../utils/client.js";

const issue = {
  kind: "issue",
  forge: "gitlab",
  number: 7,
  title: "Stale file revision",
  url: "https://git.example.invalid/group/work/-/issues/7",
  state: "open",
  body: "Issue body",
  labels: [],
  projectPath: "group/work",
};
const pr = {
  ...issue,
  kind: "change_request",
  number: 8,
  title: "Protect saved edits",
  url: "https://git.example.invalid/group/work/-/merge_requests/8",
  baseRefName: "main",
  headRefName: "conditional-save",
};
const options = {
  workspace: "ws",
  daemonTarget: { kind: "endpoint", endpoint: "ws://mock" },
} as const;

function fixture() {
  const client = {
    searchForge: vi
      .fn()
      .mockResolvedValue({ authState: "authenticated", error: null, items: [issue, pr] }),
    fetchWorkspaces: vi
      .fn()
      .mockResolvedValue({ entries: [{ id: "ws", workspaceDirectory: "/fixture" }] }),
    getLastServerInfoMessage: vi.fn().mockReturnValue({ features: { forgeSearch: true } }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  return {
    client,
    connect: vi.fn().mockResolvedValue(client) as unknown as typeof connectToDaemon,
  };
}

describe("forge composer context", () => {
  it("searches the selected workspace and attaches neutral context from a chosen result", async () => {
    const { client, connect } = fixture();
    const result = await runForgeSearch("protect", { ...options, kind: "pr" }, connect);
    expect(client.searchForge).toHaveBeenCalledExactlyOnceWith({
      cwd: "/fixture",
      query: "protect",
      kinds: ["change_request"],
      limit: 50,
    });
    expect(result.data).toMatchObject({ authState: "authenticated", items: [pr] });
    const directory = await mkdtemp(join(tmpdir(), "cli-forge-"));
    try {
      const context = join(directory, "selected.json");
      await writeFile(context, JSON.stringify(result.data.items[0]));
      const prepared = await prepareAttachments([`forge-item:${context}`]);
      const resolved = await resolveAttachments(client, prepared, "/fixture");
      expect(resolved).toMatchObject([
        {
          type: "forge_change_request",
          forge: "gitlab",
          url: pr.url,
          title: pr.title,
          body: pr.body,
          baseRefName: "main",
          headRefName: "conditional-save",
        },
      ]);
      expect(client.searchForge).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports unavailability and does not query the forge for a remote executor", async () => {
    const { client, connect } = fixture();
    client.searchForge.mockResolvedValueOnce({
      authState: "unauthenticated",
      error: null,
      items: [],
    });
    expect((await runForgeSearch("", { ...options, kind: "issue" }, connect)).data).toMatchObject({
      authState: "unauthenticated",
      items: [],
    });
    client.fetchWorkspaces.mockResolvedValueOnce({
      entries: [{ id: "ws", workspaceDirectory: "/fixture", execution: { targetId: "executor" } }],
    });
    await expect(runForgeSearch("", options, connect)).rejects.toMatchObject({
      code: "REMOTE_WORKSPACE_UNSUPPORTED",
    });
    expect(client.searchForge).toHaveBeenCalledOnce();
  });
});
