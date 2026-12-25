import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";

test.use({
  e2eDaemonConfig: {
    daemon: {
      codexExecutionTargets: {
        build: { url: "ws://127.0.0.1:9" },
        review: { url: "ws://127.0.0.1:10" },
      },
    },
  },
});

test("selects one advertised executor and shows its cwd and instruction source", async ({
  page,
  e2eWorkerClient,
}, testInfo) => {
  await gotoAppShell(page);
  await page.getByRole("button", { name: "Create a remote Codex workspace" }).click();
  const form = page.getByTestId("remote-workspace-form");
  await form.getByRole("button", { name: "review", exact: true }).click();
  await form.getByRole("textbox", { name: "Remote working directory" }).fill("/test/repository");
  await expect(form.getByText("Uses the controller’s global Codex instructions.")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("remote-selection.png") });
  await form.getByRole("button", { name: "Create remote workspace" }).click();

  const marker = page.getByTestId("workspace-header-remote").filter({ visible: true });
  const details = page.getByTestId("workspace-remote-execution");
  const expectDetailsInMenu = async () => {
    await expect(marker).toHaveText("Remote on review");
    await expect(details).toHaveCount(0);
    await page.getByTestId("workspace-header-menu-trigger").filter({ visible: true }).click();
    await page.getByTestId("workspace-header-remote-execution").click();
    await expect(details).toContainText("/test/repository");
    await expect(details).toContainText("Uses the controller’s global Codex instructions.");
    await expect(details).toContainText("browser automation are unavailable here.");
  };
  await expect(marker).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("remote-workspace.png") });
  await expect(page.getByRole("button", { name: "Terminal", exact: true })).toHaveCount(0);
  await expect(page.getByText("Terminal profiles", { exact: true })).toHaveCount(0);
  await expectDetailsInMenu();
  await page.screenshot({ path: testInfo.outputPath("remote-workspace-menu.png") });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(marker).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("remote-workspace-compact.png") });
  await expectDetailsInMenu();
  await page.screenshot({ path: testInfo.outputPath("remote-workspace-compact-menu.png") });

  const workspace = (await e2eWorkerClient.fetchWorkspaces()).entries.find(
    (entry) => entry.name === "/test/repository",
  );
  expect(workspace).toMatchObject({
    execution: {
      targetId: "review",
      cwd: "/test/repository",
      controllerGlobalInstructions: true,
    },
  });
  expect(workspace?.workspaceDirectory).not.toBe("/test/repository");
  if (workspace) await e2eWorkerClient.removeProject(workspace.projectId);
});
