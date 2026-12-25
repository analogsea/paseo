import { installNixRuntime, setDaemonUpgrade } from "./support/nix-runtime";
import { expect, test } from "../../app/e2e/support/fixtures";
import { gotoAppShell, openSettings } from "../../app/e2e/support/helpers/app";
import { getServerId } from "../../app/e2e/support/helpers/server-id";
import {
  openHostSection,
  openSettingsSection,
  openSettingsHost,
  seedSavedSettingsHosts,
} from "../../app/e2e/support/helpers/settings";
import {
  loadRealDaemonState,
  installDesktopRuntime,
  openDesktopAboutSettings,
  openDesktopSettings,
  expectUpdateBanner,
  clickCheckForUpdates,
  expectPendingUpdateCheckResult,
  expectReadyUpdateCheckResult,
  clickInstallUpdate,
  expectInstallInProgress,
  advanceDesktopInstall,
  interceptDaemonManagementConfirmDialog,
  interceptDaemonStopConfirmDialog,
  toggleDaemonManagement,
  expectDaemonManagementConfirmDialog,
  expectDaemonManagementEnabled,
  expectDaemonManagementDisabled,
  expectDaemonStatusPid,
  expectDaemonStatusLogPath,
  expectDaemonStatusVersion,
} from "./support/runtime";

// These renderer cases use the Desktop bridge fixture. Actual Electron ownership
// and native confirmation journeys live in daemon-lifecycle.e2e.mjs.
test.describe("Desktop updates", () => {
  test("a remote desktop-managed daemon explains ownership without a fake update action", async ({
    page,
    desktopManagedOutdatedDaemon,
  }) => {
    await seedSavedSettingsHosts(page, [desktopManagedOutdatedDaemon]);
    await page.reload();
    await openSettings(page);
    await openSettingsHost(page, desktopManagedOutdatedDaemon.serverId);
    await openHostSection(page, desktopManagedOutdatedDaemon.serverId, "daemon");

    const updateCard = page.getByTestId("host-page-update-card");
    await expect(updateCard).toBeVisible();
    await expect(updateCard).toContainText(
      "This daemon is managed by Paseo Desktop. Update Paseo Desktop on the host.",
    );
    await expect(page.getByTestId("host-page-update-button")).toHaveCount(0);
  });

  test("clicking install shows the installing state on the callout", async ({ page }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      updateAvailable: true,
      latestVersion: "1.2.3",
      slowInstall: true,
    });
    await gotoAppShell(page);

    await expectUpdateBanner(page, "1.2.3");
    await clickInstallUpdate(page);
    await expectInstallInProgress(page);
    await advanceDesktopInstall(page);
  });

  test("About offers Retry when the fork update is waiting for idle", async ({ page }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      updateAvailable: true,
      latestVersion: "1.2.3",
      updateMode: "notify",
      confirmShouldAccept: true,
      waitForIdleOnFirstInstall: true,
    });
    await gotoAppShell(page);
    await openDesktopAboutSettings(page);

    const detail = page.getByTestId("settings-detail-scroll-body");
    await detail.getByRole("button", { name: "Download v1.2.3", exact: true }).click();
    await expect(
      detail.getByText("Fork update is waiting for active agents to finish.", { exact: true }),
    ).toBeVisible();
    const retry = detail.getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(
      detail.getByText("App update installed. Restart required.", { exact: true }),
    ).toBeVisible();
  });

  test("manual check reports a found update while it downloads", async ({ page }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      updateAvailable: true,
      latestVersion: "1.2.3",
      updateReadyToInstall: false,
    });
    await gotoAppShell(page);
    await openDesktopAboutSettings(page);

    await clickCheckForUpdates(page);

    await expectPendingUpdateCheckResult(page, "1.2.3");
  });

  test("manual update remains available after the automatic rollout recheck", async ({ page }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      latestVersion: "1.2.3",
      manualUpdateBypassesRollout: true,
    });
    const recheckMs = 10_000;
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    try {
      await gotoAppShell(page);
      await openDesktopAboutSettings(page);
      await page.evaluate((delay) => {
        const setInterval = window.setInterval;
        window.setInterval = (...args) => {
          if (args[1] === delay) window.__pendingUpdateRecheckArmed = true;
          return setInterval.apply(window, args);
        };
        window.__restoreUpdateInterval = () => {
          window.setInterval = setInterval;
          delete window.__pendingUpdateRecheckArmed;
          delete window.__restoreUpdateInterval;
        };
      }, recheckMs);
      const now = await page.evaluate(() => Date.now());
      await page.clock.pauseAt(now + 1_000);
      await clickCheckForUpdates(page);
      await expectPendingUpdateCheckResult(page, "1.2.3");
      const isRecheckArmed = () => page.evaluate(() => window.__pendingUpdateRecheckArmed);
      await expect.poll(isRecheckArmed, { timeout: 10_000 }).toBe(true);
      const checksBeforeRecheck = await page.evaluate(() => window.__capturedUpdateChecks ?? []);

      await page.clock.runFor(recheckMs - 1);
      expect(await page.evaluate(() => window.__capturedUpdateChecks ?? [])).toEqual(
        checksBeforeRecheck,
      );
      await expectPendingUpdateCheckResult(page, "1.2.3");

      await page.clock.runFor(1);
      await expectReadyUpdateCheckResult(page, "1.2.3");
      expect(await page.evaluate(() => window.__capturedUpdateChecks?.at(-1)?.intent)).toBe(
        "automatic",
      );
    } finally {
      try {
        await page.evaluate(() => window.__restoreUpdateInterval?.());
      } finally {
        await page.clock.resume();
      }
    }
  });

  test("off mode skips automatic update checks until Check is clicked", async ({ page }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      updateMode: "off",
      updateAvailable: true,
      latestVersion: "1.2.3",
    });
    await gotoAppShell(page);
    await openDesktopAboutSettings(page);

    await expect(
      page.getByText("Never check automatically. Only check when you click Check"),
    ).toBeVisible();
    await expect(page.getByTestId("update-callout")).toHaveCount(0);
    const automaticChecks = await page.evaluate(() => window.__capturedUpdateChecks ?? []);
    expect(automaticChecks).toEqual([]);

    await clickCheckForUpdates(page);
    await expect(page.getByText(/Update available: v1\.2\.3/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Download v1.2.3" })).toBeEnabled();
  });

  test("notify mode shows Download and live download progress", async ({ page }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      updateMode: "notify",
      updateAvailable: true,
      latestVersion: "1.2.3",
      downloadProgressSteps: [42, 78],
    });
    await gotoAppShell(page);

    const callout = page.getByTestId("update-callout");
    await expect(callout).toBeVisible({ timeout: 15_000 });
    await expect(callout).toContainText("v1.2.3 is available to download.");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    await expect(callout).toContainText("Downloading v1.2.3... 42%");
    await expect(callout.getByRole("progressbar")).toBeVisible();
    await advanceDesktopInstall(page);
    await expect(callout).toContainText("Downloading v1.2.3... 78%");
    await advanceDesktopInstall(page);
  });

  test("starting download in About updates the sidebar callout and disables its action", async ({
    page,
  }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      updateMode: "notify",
      updateAvailable: true,
      latestVersion: "1.2.3",
      downloadProgressSteps: [55],
      confirmShouldAccept: true,
    });
    await gotoAppShell(page);
    await expect(page.getByTestId("update-callout")).toBeVisible({ timeout: 15_000 });

    await openDesktopAboutSettings(page);
    await page.getByRole("button", { name: "Download v1.2.3" }).click();
    await expect(
      page.getByTestId("settings-detail-scroll-body").getByText("Downloading v1.2.3... 55%"),
    ).toBeVisible();

    await page.getByRole("button", { name: "Back" }).click();
    const callout = page.getByTestId("update-callout");
    await expect(callout).toContainText("Downloading v1.2.3... 55%");
    await expect(callout.getByRole("button", { name: "Downloading..." })).toBeDisabled();
    await advanceDesktopInstall(page);
  });
});

test.describe("Desktop daemon management", () => {
  test("cancelling the management confirmation preserves the enabled daemon", async ({ page }) => {
    const serverId = getServerId();
    await installDesktopRuntime(page, {
      serverId,
      manageBuiltInDaemon: true,
      ownedByDesktop: true,
      confirmShouldAccept: false,
    });
    await gotoAppShell(page);
    await openDesktopSettings(page, serverId);

    const dialogArgs = await interceptDaemonManagementConfirmDialog(page);
    expectDaemonManagementConfirmDialog(dialogArgs);

    await expectDaemonManagementEnabled(page);
  });

  test("confirming the dialog disables built-in daemon management", async ({ page }) => {
    const serverId = getServerId();
    await installDesktopRuntime(page, {
      serverId,
      manageBuiltInDaemon: true,
      ownedByDesktop: true,
      confirmShouldAccept: true,
    });
    await gotoAppShell(page);
    await openDesktopSettings(page, serverId);

    await toggleDaemonManagement(page, "disable");

    await expectDaemonManagementDisabled(page);
  });

  test("daemon status panel renders version, PID, and log path from the real daemon", async ({
    page,
  }) => {
    const serverId = getServerId();
    const realState = await loadRealDaemonState();
    await installDesktopRuntime(page, {
      serverId,
      manageBuiltInDaemon: false,
      daemonPid: realState.pid,
      daemonVersion: realState.version,
      daemonLogPath: realState.logPath,
    });
    await gotoAppShell(page);
    await openDesktopSettings(page, serverId);

    await expectDaemonStatusVersion(page, realState.version);
    await expectDaemonStatusPid(page, realState.pid);
    await expectDaemonStatusLogPath(page, realState.logPath);
  });

  for (const confirmShouldAccept of [false, true]) {
    test(`${confirmShouldAccept ? "confirming" : "cancelling"} Stop identifies the owned daemon`, async ({
      page,
    }) => {
      const serverId = getServerId();
      const realState = await loadRealDaemonState();
      const daemonHome = process.env.E2E_PASEO_HOME!;
      await installDesktopRuntime(page, {
        serverId,
        daemonPid: realState.pid,
        daemonHome,
        ownedByDesktop: true,
        confirmShouldAccept,
      });
      await gotoAppShell(page);
      await openDesktopSettings(page, serverId);

      const dialog = await interceptDaemonStopConfirmDialog(page);
      expect(dialog).toEqual({
        title: "Stop local daemon?",
        message: [
          "This daemon was launched by this Desktop session.",
          `Home: ${daemonHome}`,
          `Supervisor PID: ${realState.pid}`,
          "Running agent work will be interrupted.",
        ].join("\n"),
      });
      await expectDaemonStatusPid(page, confirmShouldAccept ? null : realState.pid);
    });
  }
});

test.describe("Nix app and local host update status", () => {
  test("a daemon waiting for idle has its own live host status and never requests another app restart", async ({
    page,
  }, testInfo) => {
    const serverId = getServerId();
    await installNixRuntime(page, serverId);
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsSection(page, "about");
    await expect(page.getByTestId("nix-desktop-update-status")).toContainText("Up to date");
    await expect(page.getByTestId("nix-desktop-update-status")).toContainText("v0.23.0");
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByTestId("sidebar-update")).toHaveCount(0);
    await openSettings(page);
    await openSettingsSection(page, "about");

    await expect(page.getByTestId("sidebar-update")).toHaveCount(0);
    const appUpdate = page.getByTestId("nix-desktop-update-status").locator("..").locator("..");
    await expect(appUpdate.getByRole("button", { name: "Restart", exact: true })).toHaveCount(0);
    await expect(page.getByTestId(`about-host-${serverId}`)).toContainText(
      "Waiting for agents to finish",
    );
    await page.getByTestId(`about-host-${serverId}`).click();
    await expect(
      page
        .getByTestId("host-daemon-upgrade-status")
        .getByText("Waiting for agents to finish", { exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("host-daemon-upgrade-version")).toHaveText("v0.22.0 → v0.23.0");
    await expect(
      page.getByText("App and daemon versions don't match.", { exact: false }),
    ).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("daemon-waiting-desktop.png"),
      fullPage: true,
    });
    await setDaemonUpgrade(page, "failed");
    await expect(
      page
        .getByTestId("host-daemon-upgrade-status")
        .getByText("Daemon update failed", { exact: true }),
    ).toBeVisible();
    await page.getByTestId("host-daemon-upgrade-retry").click();
    await setDaemonUpgrade(page, "upgrading");
    await expect(
      page.getByTestId("host-daemon-upgrade-status").getByText("Updating daemon", { exact: true }),
    ).toBeVisible();
    await setDaemonUpgrade(page, null, "0.23.0");
    await expect(
      page.getByTestId("host-daemon-upgrade-status").getByText("Daemon version", { exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("host-daemon-upgrade-version")).toHaveText("v0.23.0");
    const commands = await page.evaluate(
      () => (window as unknown as { __updateCommands: string[] }).__updateCommands,
    );
    expect(commands).toContain("start_desktop_daemon");
    expect(commands).not.toContain("stop_desktop_daemon");
    expect(commands).not.toContain("restart_desktop_daemon");
    expect(commands).not.toContain("nix_update_restart");
    await setDaemonUpgrade(page, "waiting", "0.22.0");
    await expect(
      page
        .getByTestId("host-daemon-upgrade-status")
        .getByText("Waiting for agents to finish", { exact: true }),
    ).toBeVisible();
    await toggleDaemonManagement(page, "disable");
    await expectDaemonManagementDisabled(page);
    await openSettingsSection(page, "about");
    await expect(page.getByTestId(`about-host-${serverId}`)).toContainText("View host overview");
    await expect(page.getByTestId(`about-host-${serverId}`)).not.toContainText(
      "Waiting for agents to finish",
    );
  });

  test("first mount during a stopped update failure keeps local host recovery reachable", async ({
    page,
  }) => {
    const serverId = getServerId();
    await installNixRuntime(page, serverId, "0.23.0", "failed");
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, serverId);
    await expect(
      page
        .getByTestId("host-daemon-upgrade-status")
        .getByText("Daemon update failed", { exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("host-daemon-upgrade-retry")).toBeVisible();
  });

  test("an actual pending app restart remains visible independently of the daemon", async ({
    page,
  }) => {
    await installNixRuntime(page, getServerId(), "0.24.0");
    await gotoAppShell(page);
    await expect(page.getByTestId("sidebar-update")).toBeVisible();
    await openSettings(page);
    await openSettingsSection(page, "about");
    await expect(page.getByRole("button", { name: "Restart", exact: true })).toBeVisible();
    await expect(page.getByTestId("nix-desktop-update-status")).toContainText("v0.24.0");
  });
});
