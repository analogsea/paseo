import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { expect as testExpect } from "@playwright/test";
import { promisify } from "node:util";
import electronPath from "electron";
import { build } from "esbuild";

const execFileAsync = promisify(execFile);

function signalProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function processGroupHasLiveMembers(pid) {
  if (!signalProcessGroup(pid, 0)) return false;
  // A reparented zombie has already stopped and may remain in the group until reaped.
  const { stdout } = await execFileAsync("ps", ["-axo", "pgid=,stat="], { timeout: 5_000 });
  return stdout.split("\n").some((line) => {
    const [group, state] = line.trim().split(/\s+/);
    return Number(group) === pid && !state.startsWith("Z");
  });
}

async function verifyForcedStop(pid, hasLiveMembers, forceStop) {
  if (!(await hasLiveMembers())) return;
  forceStop();
  await testExpect
    .poll(hasLiveMembers, {
      timeout: 5_000,
      message: "Process group " + pid + " survived SIGKILL",
    })
    .toBe(false);
}

// The launcher can exit without stopping a detached group it started.
export async function stopElectronTestGroup(pid) {
  await verifyForcedStop(
    pid,
    () => processGroupHasLiveMembers(pid),
    () => signalProcessGroup(pid, "SIGKILL"),
  );
}

export async function stopElectronTestProcess(child) {
  const pid = child?.pid;
  if (!pid) return;
  const leaderRunning = () => child.exitCode === null && child.signalCode === null;
  const windows = process.platform === "win32";
  const exited = leaderRunning()
    ? once(child, "exit", { signal: AbortSignal.timeout(5_000) })
    : null;
  if (windows) {
    if (leaderRunning()) child.kill("SIGTERM");
  } else {
    signalProcessGroup(pid, "SIGTERM");
  }
  try {
    await exited;
  } catch (error) {
    if (error.name !== "AbortError") throw error;
  }
  if (windows) {
    await verifyForcedStop(pid, leaderRunning, () => child.kill("SIGKILL"));
  } else {
    await stopElectronTestGroup(pid);
  }
}

export async function runAdaptiveThemeRegression(artifactDir) {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../../app", import.meta.url)),
      contents: `
        import { createElement } from "react";
        import { createRoot } from "react-dom/client";
        import { StyleSheet, UnistylesRuntime, withUnistyles } from "react-native-unistyles";
        StyleSheet.configure({
          themes: {
            dark: { foreground: "#fafafa", background: "#181b1a" },
            light: { foreground: "#1a1a1e", background: "#ffffff" },
          },
          settings: { adaptiveThemes: true },
        });
        const Message = withUnistyles(({ color }) =>
          createElement("p", { style: { color } }, "Theme-reactive message"));
        createRoot(document.getElementById("root")).render(createElement(Message, {
          style: { margin: 0 },
          uniProps: theme => ({ color: theme.foreground }),
        }));
        window.readThemeForTest = () => UnistylesRuntime.themeName;
      `,
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    alias: { "react-native": "react-native-web" },
    define: { __DEV__: "false" },
    resolveExtensions: [".web.js", ".js", ".json"],
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-adaptive-theme-"));
  let child;
  try {
    await fs.writeFile(path.join(directory, "renderer.js"), outputFiles[0].text);
    const playwright = createRequire(import.meta.url).resolve("@playwright/test");
    await fs.writeFile(
      path.join(directory, "main.cjs"),
      "(" + electronRegression.toString() + ")(" + JSON.stringify(playwright) + ")",
    );
    // A separate process avoids Playwright's focus emulation, which keeps hidden pages visible.
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const args = [
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      path.join(directory, "main.cjs"),
      artifactDir,
    ];
    const command = process.platform === "linux" ? "xvfb-run" : electronPath;
    const commandArgs =
      process.platform === "linux"
        ? ["-a", "--server-args=-screen 0 1280x800x24", electronPath, ...args]
        : args;
    child = spawn(command, commandArgs, {
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8_000);
    });
    const [code, signal] = await once(child, "exit", { signal: AbortSignal.timeout(30_000) });
    if (code !== 0) {
      throw new Error(`Adaptive theme Electron exited (${code ?? signal})\n${stderr}`);
    }
    return JSON.parse(await fs.readFile(path.join(artifactDir, "adaptive-theme.json"), "utf8"));
  } finally {
    await stopElectronTestProcess(child);
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function electronRegression(playwright) {
  const { app, BrowserWindow, nativeTheme } = require("electron");
  const assert = require("node:assert/strict");
  const files = require("node:fs");
  const paths = require("node:path");
  const { expect } = require(playwright);
  app.setPath("userData", paths.join(__dirname, "profile"));
  app.on("window-all-closed", () => {});
  // Electron keeps Linux's --no-sandbox in argv; the artifact directory is always last.
  const artifactDir = process.argv.at(-1);
  let window;
  const observations = [];
  const colors = {
    dark: { foreground: "rgb(250, 250, 250)", background: "rgb(24, 27, 26)" },
    light: { foreground: "rgb(26, 26, 30)", background: "rgb(255, 255, 255)" },
  };
  async function read(expression) {
    return window.webContents.executeJavaScript(expression);
  }
  async function expectValue(expression, expected) {
    await expect
      .poll(() => read(expression), {
        timeout: 2500,
        intervals: [50],
        message: expression,
      })
      .toBe(expected);
  }
  try {
    await app.whenReady();
    if (process.platform === "darwin") {
      app.setActivationPolicy("accessory");
      app.dock.hide();
    }
    for (const [from, to] of [
      ["dark", "light"],
      ["light", "dark"],
    ]) {
      nativeTheme.themeSource = from;
      window = new BrowserWindow({ width: 600, height: 200, show: false, skipTaskbar: true });
      await window.loadURL(
        "data:text/html," +
          encodeURIComponent(`<!doctype html>
        <style>body { background: var(--background); } p { font: 20px system-ui; }</style>
        <div id="root"></div>`),
      );
      await read(files.readFileSync(paths.join(__dirname, "renderer.js"), "utf8"));
      window.showInactive();
      const foreground =
        "document.querySelector('p') && getComputedStyle(document.querySelector('p')).color";
      const background = "getComputedStyle(document.body).backgroundColor";
      await expectValue(foreground, colors[from].foreground);
      await expectValue(background, colors[from].background);
      window.hide();
      await expectValue("document.visibilityState", "hidden");
      nativeTheme.themeSource = to;
      await expectValue(`matchMedia('(prefers-color-scheme: ${to})').matches`, true);
      // Reading the public runtime while hidden must not consume the pending theme notification.
      assert.equal(await read("window.readThemeForTest()"), to);
      window.showInactive();
      await expectValue("document.visibilityState", "visible");
      await expectValue(background, colors[to].background);
      try {
        await expectValue(foreground, colors[to].foreground);
      } finally {
        files.writeFileSync(
          paths.join(artifactDir, `theme-${from}-to-${to}.png`),
          (await window.webContents.capturePage()).toPNG(),
        );
      }
      observations.push({
        from,
        to,
        foreground: await read(foreground),
        background: await read(background),
      });
      window.destroy();
      window = undefined;
    }
    files.writeFileSync(
      paths.join(artifactDir, "adaptive-theme.json"),
      JSON.stringify(observations, null, 2),
    );
    app.exit(0);
  } catch (error) {
    console.error(error);
    window?.destroy();
    app.exit(1);
  }
}
