import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "../support/fixtures";
import {
  createIdleAgent,
  createMockIdleAgent,
  expectWorkspaceTabVisible,
  fetchAgentArchivedAt,
  openWorkspaceWithAgents,
} from "../support/helpers/archive-tab";
import { expectComposerDraft, fillComposerDraft } from "../support/helpers/composer";
import { clickNewTerminal, gotoWorkspace } from "../support/helpers/launcher";
import { renameModalInput, renameModalSubmit } from "../support/helpers/rename";
import {
  seedWorkspace,
  type SeedDaemonClient,
  type SeededWorkspace,
} from "../support/helpers/seed-client";
import {
  expectTerminalCloseControl,
  terminalTab,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";

async function fetchTerminalTitle(
  workspace: SeededWorkspace,
  terminalId: string,
): Promise<string | null> {
  const result = await workspace.client.listTerminals(workspace.repoPath, undefined, {
    workspaceId: workspace.workspaceId,
  });
  const terminal = result.terminals.find((entry) => entry.id === terminalId);
  return terminal?.title ?? null;
}

async function waitForCreatedTerminalId(workspace: SeededWorkspace): Promise<string> {
  await expect
    .poll(
      async () => {
        const result = await workspace.client.listTerminals(workspace.repoPath, undefined, {
          workspaceId: workspace.workspaceId,
        });
        return result.terminals.map((entry) => entry.id);
      },
      { timeout: 30_000 },
    )
    .toHaveLength(1);
  const result = await workspace.client.listTerminals(workspace.repoPath, undefined, {
    workspaceId: workspace.workspaceId,
  });
  const terminal = result.terminals[0];
  if (!terminal) {
    throw new Error("Expected one created terminal");
  }
  return terminal.id;
}

async function cleanupTerminal(
  workspace: SeededWorkspace,
  terminalId: string | null,
): Promise<void> {
  if (terminalId) {
    await workspace.client.killTerminal(terminalId).catch(() => undefined);
  }
  await workspace.cleanup();
}

async function readClipboard(page: Page): Promise<string> {
  return page.evaluate(() => navigator.clipboard.readText());
}

async function copyTerminalId(page: Page, terminalId: string): Promise<void> {
  const tab = terminalTab(page, terminalId);
  await expect(tab).toBeVisible({ timeout: 15_000 });
  await tab.click({ button: "right" });
  const copy = page.getByRole("menuitem", { name: /^Copy terminal id/ });
  await expect(copy).toBeVisible({ timeout: 10_000 });
  await copy.click();
}

async function renameTerminalTab(page: Page, terminalId: string, title: string): Promise<void> {
  const tab = terminalTab(page, terminalId);
  await expect(tab).toBeVisible({ timeout: 15_000 });
  await tab.click({ button: "right" });
  const rename = page.getByRole("menuitem", { name: "Rename", exact: true });
  await expect(rename).toBeVisible({ timeout: 10_000 });
  await rename.click();

  const modalPrefix = `workspace-tab-rename-modal-terminal-${terminalId}`;
  const input = renameModalInput(page, modalPrefix);
  await expect(input).toBeVisible({ timeout: 10_000 });
  await input.fill(title);
  await renameModalSubmit(page, modalPrefix).click();
  await expect(input).toHaveCount(0, { timeout: 15_000 });
}

async function fetchAgentTitle(client: SeedDaemonClient, agentId: string): Promise<string | null> {
  const result = await client.fetchAgents({ scope: "active" });
  return result.entries.find((entry) => entry.agent.id === agentId)?.agent.title ?? null;
}

test("agent and terminal tabs support right-click rename, ID copy, and close-control reset", async ({
  context,
  page,
}) => {
  test.setTimeout(120_000);
  const workspace = await seedWorkspace({ repoPrefix: "workspace-tab-rename-" });
  let terminalId: string | null = null;

  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const initialAgentTitle = `agent-rename-${randomUUID().slice(0, 8)}`;
    const agent = await createIdleAgent(workspace.client, {
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: initialAgentTitle,
    });

    await gotoWorkspace(page, workspace.workspaceId);
    await waitForWorkspaceTabsVisible(page);
    await expectWorkspaceTabVisible(page, agent.id);

    await test.step("right-click rename persists the agent title and updates its tab label", async () => {
      const agentTab = page.getByTestId(`workspace-tab-agent_${agent.id}`).first();
      await expect(agentTab).toContainText(initialAgentTitle, { timeout: 15_000 });
      await agentTab.click({ button: "right" });
      await expect(page.getByTestId(`workspace-tab-context-agent_${agent.id}`)).toBeVisible({
        timeout: 10_000,
      });
      await page.getByTestId(`workspace-tab-context-agent_${agent.id}-rename`).click();

      const modalPrefix = `workspace-tab-rename-modal-agent-${agent.id}`;
      const input = renameModalInput(page, modalPrefix);
      await expect(input).toBeVisible({ timeout: 10_000 });
      await expect(input).toHaveValue(initialAgentTitle);

      const renamedAgent = "My Renamed Agent";
      await input.fill(renamedAgent);
      await renameModalSubmit(page, modalPrefix).click();

      await expect(input).toHaveCount(0, { timeout: 15_000 });
      await expect(agentTab).toContainText(renamedAgent, { timeout: 15_000 });
      await expect.poll(() => fetchAgentTitle(workspace.client, agent.id)).toBe(renamedAgent);
    });

    await clickNewTerminal(page);
    const createdTerminalId = await waitForCreatedTerminalId(workspace);
    terminalId = createdTerminalId;

    await test.step("hovering the tab reveals its close button", async () => {
      await terminalTab(page, createdTerminalId).hover();
      await expectTerminalCloseControl(page, createdTerminalId, "shown");
    });

    const newTitle = "ci";
    await test.step("rename the tab and verify that the close button hides", async () => {
      await renameTerminalTab(page, createdTerminalId, newTitle);
      await expectTerminalCloseControl(page, createdTerminalId, "hidden");
    });

    await test.step("verify the displayed and saved title", async () => {
      await expect(terminalTab(page, createdTerminalId)).toContainText(newTitle, {
        timeout: 15_000,
      });
      await expect.poll(() => fetchTerminalTitle(workspace, createdTerminalId)).toBe(newTitle);
    });

    await test.step("copy the terminal ID from its tab", async () => {
      await copyTerminalId(page, createdTerminalId);
      await expect.poll(() => readClipboard(page)).toBe(createdTerminalId);
    });
  } finally {
    await cleanupTerminal(workspace, terminalId);
  }
});

test("inactive agent tabs refresh presentation and close the current right-hand roster", async ({
  page,
}) => {
  const workspace = await seedWorkspace({ repoPrefix: "workspace-tab-live-menu-" });
  try {
    const create = (title: string) =>
      createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title,
      });
    const alpha = await create("Alpha");
    const pivot = await create("Pivot");
    const moved = await create("Moved");
    const spare = await create("Spare");
    await openWorkspaceWithAgents(page, [alpha, pivot]);
    await openWorkspaceWithAgents(page, [moved, spare]);

    const rail = page.getByTestId("workspace-tabs-scroll").filter({ visible: true }).first();
    const tab = (agentId: string) => rail.getByTestId(`workspace-tab-agent_${agentId}`);
    const tabOrder = () =>
      rail
        .locator('[data-testid^="workspace-tab-agent_"]')
        .evaluateAll((chips) =>
          chips.map((chip) =>
            chip.getAttribute("data-testid")?.replace("workspace-tab-agent_", ""),
          ),
        );
    await expect.poll(tabOrder).toEqual([alpha.id, pivot.id, moved.id, spare.id]);

    await tab(moved.id).click();
    await fillComposerDraft(page, "Draft in the moved tab");
    await tab(pivot.id).click();
    await fillComposerDraft(page, "Draft in the menu's tab");

    await workspace.client.updateAgent(moved.id, { name: "Updated" });
    await expect(tab(moved.id)).toContainText("Updated");
    await expect(tab(moved.id)).toHaveAttribute("aria-selected", "false");
    await workspace.client.sendAgentMessage(
      moved.id,
      "Withhold synthetic user message until interrupted.",
    );
    const running = tab(moved.id).locator('[aria-label="Agent running"]');
    await expect(running).toBeVisible();
    await workspace.client.cancelAgent(moved.id);
    await expect(running).toHaveCount(0);

    const from = await tab(moved.id).boundingBox();
    const to = await tab(pivot.id).boundingBox();
    if (!from || !to) throw new Error("Expected both reorderable tab chips");
    const y = from.y + from.height / 2;
    await page.mouse.move(from.x + from.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2 - 18, y, { steps: 4 });
    await page.mouse.move(to.x + to.width * 0.2, y, { steps: 16 });
    await page.mouse.up();
    await expect.poll(tabOrder).toEqual([alpha.id, moved.id, pivot.id, spare.id]);

    await tab(pivot.id).click({ button: "right" });
    const closeRight = page.getByTestId(`workspace-tab-context-agent_${pivot.id}-close-right`);
    await expect(closeRight).toBeEnabled();
    const confirmation = page.waitForEvent("dialog").then(async (dialog) => {
      const message = dialog.message();
      await dialog.accept();
      return message;
    });
    await closeRight.click();
    await expect(confirmation).resolves.toContain("Close tabs to the right?");
    await expect.poll(tabOrder).toEqual([alpha.id, moved.id, pivot.id]);
    await expect.poll(() => fetchAgentArchivedAt(workspace.client, spare.id)).not.toBeNull();
    await expect.poll(() => fetchAgentArchivedAt(workspace.client, moved.id)).toBeNull();

    await tab(moved.id).click();
    await expectComposerDraft(page, "Draft in the moved tab");
    await tab(pivot.id).click();
    await expectComposerDraft(page, "Draft in the menu's tab");
  } finally {
    await workspace.cleanup();
  }
});
