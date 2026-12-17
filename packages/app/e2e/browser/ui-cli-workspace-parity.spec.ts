import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { expect, test } from "../support/fixtures";
import { expectAgentIdle } from "../support/helpers/agent-stream";
import { gotoAppShell } from "../support/helpers/app";
import { openFileExplorer, openFileFromExplorer } from "../support/helpers/file-explorer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { cli, cliJson } from "../support/helpers/parity-cli";
import { connectSeedClient, seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { createTempGitRepo } from "../support/helpers/workspace";
import {
  archiveFromRowButton,
  expectDirectoryPresence,
  workspaceRow,
} from "../support/helpers/workspace-archive-undo";
import {
  openChangesPanel,
  openChangesTreePanel,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

// Keep final screenshots for every case and retain action/DOM traces on failure.
test.use({ trace: { mode: "retain-on-failure", screenshots: false } });

test.describe("workspace actions", () => {
  test("shares the exact workspace comparison ref between Changes and the CLI", async ({
    page,
  }) => {
    const repo = await createTempGitRepo("parity-comparison-");
    const client = await connectSeedClient();
    try {
      const { workspace, error } = await client.createWorkspace({
        source: {
          kind: "worktree",
          cwd: repo.path,
          worktreeSlug: "parity-branch",
          baseBranch: "main",
        },
      });
      if (!workspace) throw new Error(error ?? "Missing worktree fixture");
      const cwd = workspace.workspaceDirectory;
      const workspaceId = workspace.id;
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      await writeFile(path.join(cwd, "parity-marker.ts"), "export const parity = true;\n");
      git("add", "parity-marker.ts");
      git("commit", "-m", "Add parity comparison marker");
      const head = git("rev-parse", "HEAD");
      git("branch", "parity-release");

      await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
      await waitForWorkspaceTabsVisible(page);
      await openChangesPanel(page);
      const tree = page.getByTestId("changes-tree-panel").filter({ visible: true });
      const picker = tree.getByTestId("workspace-base-branch-trigger");
      const marker = tree.getByText("parity-marker.ts", { exact: true });
      await expect(marker).toBeVisible();
      await picker.click();
      await page.getByRole("option", { name: "parity-release", exact: true }).click();
      await expect(picker).toContainText("parity-release");
      await expect(marker).toHaveCount(0);

      const readBase = () => cli({ cwd }, "git", "base", "--workspace", workspaceId);
      expect(await readBase()).toMatchObject({ workspaceId, baseRef: "refs/heads/parity-release" });
      expect(
        await cliJson(
          { cwd },
          ["git", "base", "refs/heads/nonexistent", "--workspace", workspaceId],
          { exitCode: 1 },
        ),
      ).toMatchObject({ message: expect.stringContaining("refs/heads/nonexistent") });
      expect(await readBase()).toMatchObject({ baseRef: "refs/heads/parity-release" });
      expect(
        await cli({ cwd }, "git", "base", "refs/heads/main", "--workspace", workspaceId),
      ).toMatchObject({ workspaceId, baseRef: "refs/heads/main" });

      await page.reload();
      await waitForWorkspaceTabsVisible(page);
      await openChangesTreePanel(page);
      await expect(picker).toContainText("main");
      await expect(marker).toBeVisible();
      expect(git("rev-parse", "HEAD")).toBe(head);
    } finally {
      try {
        await client.close();
      } finally {
        await repo.cleanup();
      }
    }
  });

  test("finds and undoes an empty workspace archived from the sidebar", async ({ page }) => {
    const title = "Parity empty workspace";
    const session = await seedWorkspace({ repoPrefix: "parity-empty-", title, git: false });
    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      const row = workspaceRow(page, session.workspaceId);
      await expect(row).toBeVisible();
      await archiveFromRowButton(page, session.workspaceId);

      const listArchives = () =>
        cliJson(
          { cwd: session.repoPath },
          ["workspace", "archives", "--query", title, "--limit", "20"],
          { localHome: true },
        );
      await expect.poll(listArchives).toEqual({
        hosts: [
          expect.objectContaining({
            serverId: getServerId(),
            nextCursor: null,
            workspaces: [expect.objectContaining({ workspaceId: session.workspaceId, agents: [] })],
          }),
        ],
      });
      expect(
        await cliJson(
          { cwd: session.repoPath },
          ["workspace", "undo-archive", session.workspaceId],
          {
            localHome: true,
          },
        ),
      ).toMatchObject({ workspaceId: session.workspaceId, status: "restored" });
      await expect(row).toBeVisible();
      expect(await listArchives()).toMatchObject({ hosts: [{ workspaces: [], nextCursor: null }] });
      await expectDirectoryPresence(session.repoPath, true);
    } finally {
      await session.cleanup();
    }
  });

  test("rejects a stale CLI revision after an editor save and refreshes after a fresh write", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "parity-file-" });
    const cwd = workspace.repoPath;
    const target = "parity.ts";
    const file = path.join(cwd, target);
    const initial = "export const original = true;\n";
    const uiText = "export const fromUi = true;\n";
    const cliText = "export const fromCli = true;\n";
    await writeFile(file, initial);
    await workspace.navigateTo();
    await openFileExplorer(page);
    await openFileFromExplorer(page, target);
    const editor = page
      .getByTestId("file-source-editor")
      .filter({ visible: true })
      .locator(".cm-content");
    await expect(editor).toContainText(initial.trim());

    const scope = ["--workspace", workspace.workspaceId];
    const readRevision = async () =>
      z.object({ revision: z.string() }).parse(await cli({ cwd }, "file", "cat", target, ...scope))
        .revision;
    const writeArgs = (revision: string) => [
      "file",
      "write",
      target,
      "--input",
      "-",
      "--expected-revision",
      revision,
      ...scope,
    ];

    const earlier = await readRevision();
    await editor.click();
    await editor.press("ControlOrMeta+A");
    await page.keyboard.insertText(uiText);
    await expect.poll(() => readFile(file, "utf8")).toBe(uiText);

    expect(
      await cliJson({ cwd }, writeArgs(earlier), { input: cliText, exitCode: 1 }),
    ).toMatchObject({
      code: "FILE_CONFLICT",
    });
    expect(await readFile(file, "utf8")).toBe(uiText);

    const fresh = await readRevision();
    expect(fresh).not.toBe(earlier);
    expect(await cliJson({ cwd }, writeArgs(fresh), { input: cliText })).toMatchObject({
      status: "written",
    });
    await expect(editor).toContainText(cliText.trim());
    expect(await readFile(file, "utf8")).toBe(cliText);
  });

  test("triggers the same fixture heartbeat through its chat track and the CLI", async ({
    page,
  }) => {
    const response = "Heartbeat turn reached the mock provider.";
    const subject = await seedMockAgentWorkspace({
      repoPrefix: "parity-heartbeat-",
      title: "Parity heartbeat",
      featureValues: { mockAssistantResponse: response },
    });
    const name = "Parity cadence";
    const prompt = "Heartbeat parity delivery marker.";
    let heartbeatId: string | undefined;
    try {
      // Pick a month six months away, so only a manual trigger can deliver this prompt.
      const month = ((new Date().getUTCMonth() + 6) % 12) + 1;
      const created = await subject.client.scheduleCreate({
        name,
        prompt,
        cadence: { type: "cron", expression: `0 0 1 ${month} *` },
        target: { type: "agent", agentId: subject.agentId },
      });
      if (!created.schedule) throw new Error(created.error ?? "Missing heartbeat fixture");
      heartbeatId = created.schedule.id;
      await openAgentRoute(page, subject);
      const delivered = page.getByTestId("assistant-message").filter({ hasText: response });
      const args = ["heartbeat", "run-once", heartbeatId];
      const readHeartbeatMessages = async () => {
        const { entries } = z
          .object({ entries: z.array(z.object({ item: z.unknown() })) })
          .parse(await cli(subject, "agent", "logs", subject.agentId, "--full"));
        const heartbeat = z.object({
          type: z.literal("tool_call"),
          name: z.literal("heartbeat"),
          detail: z.object({ type: z.literal("plain_text"), text: z.string() }),
        });
        return entries.flatMap(({ item }) => {
          const parsed = heartbeat.safeParse(item);
          return parsed.success ? [parsed.data.detail.text] : [];
        });
      };
      const expectHeartbeatMessages = async (count: number) => {
        const messages = await readHeartbeatMessages();
        expect(messages).toHaveLength(count);
        for (const message of messages) {
          const [heading, ...body] = message.split("\n");
          expect(heading).toContain(`Schedule "${name}" fired (id=${heartbeatId}, run=`);
          expect(body.join("\n")).toBe(prompt);
        }
      };
      const other = await subject.client.createAgent({
        provider: "mock",
        cwd: subject.cwd,
        workspaceId: subject.workspaceId,
        model: "e2e-fast-stream",
        modeId: "load-test",
        title: "Other heartbeat caller",
      });
      expect(await cliJson(subject, args, { callerAgentId: other.id, exitCode: 1 })).toMatchObject({
        code: "schedule_request_failed",
        message: expect.stringContaining(`does not belong to caller ${other.id}`),
      });
      await expect(delivered).toHaveCount(0);
      await expectHeartbeatMessages(0);

      await page.getByTestId("agent-heartbeats").click();
      await page
        .getByTestId("agent-heartbeats-panel")
        .getByRole("button", { name: `Run now ${name}` })
        .click();
      await expect(delivered).toHaveCount(1);
      await expectAgentIdle(page);
      const caller = { callerAgentId: subject.agentId };
      await expect
        .poll(() => cliJson(subject, ["heartbeat", "ls"], caller))
        .toEqual([expect.objectContaining({ id: heartbeatId, lastRunAt: expect.any(String) })]);
      await expectHeartbeatMessages(1);

      const completed = expect.objectContaining({ agentId: subject.agentId, status: "succeeded" });
      expect(await cliJson(subject, args, caller)).toMatchObject({
        id: heartbeatId,
        schedule: {
          target: { type: "agent", agentId: subject.agentId },
          runs: [completed, completed],
        },
      });
      await expect(delivered).toHaveCount(2);
      await expectAgentIdle(page);
      await expectHeartbeatMessages(2);
    } finally {
      try {
        if (heartbeatId) await subject.client.scheduleDelete({ id: heartbeatId });
      } finally {
        await subject.cleanup();
      }
    }
  });
});
