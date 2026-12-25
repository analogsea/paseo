#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { expect } from "@playwright/test";
import { hideDeveloperToasts } from "../../app/e2e/support/developer-ui.mjs";
import { mockOnlyProviderOverrides } from "../../app/e2e/support/mock-provider-overrides.mjs";
import { runAppearanceFontSizeRegression } from "./appearance-font-size.electron.mjs";
import { runAdaptiveThemeRegression } from "./appearance-theme.electron.mjs";
import { runSettingsScrollRegression } from "./settings-scroll.electron.mjs";
import { buildFillFixture, verifyReactFormFill } from "./browser-fill.electron.mjs";
import { runSettingsMemoryRegression } from "./settings-memory.electron.mjs";

import { seedPluginLinks, runPluginLinksRegression } from "./plugin-links.electron.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const rootDir = path.resolve(desktopDir, "../..");
const devRunner = path.join(desktopDir, "scripts", "dev-runner.mjs");
const workspaceIds = [
  "desktop-browser-original",
  "desktop-browser-evict-one",
  "desktop-browser-evict-two",
  "desktop-browser-evict-three",
];
const timeoutMs = 90_000;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function reservePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => {
        if (error) return reject(error);
        if (!address || typeof address === "string") {
          return reject(new Error("Failed to reserve a local port"));
        }
        resolve(address.port);
      });
    });
  });
}

async function waitForPort(port, label, processInfo) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (
      processInfo &&
      (processInfo.child.exitCode !== null || processInfo.child.signalCode !== null)
    ) {
      throw new Error(
        `${label} process exited before opening its port; see ${processInfo.logPath}`,
      );
    }
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      socket.setTimeout(500);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("timeout", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => resolve(false));
    });
    if (connected) return;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label} on port ${port}`);
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function captureStartupDiagnostics(page, artifactDir, label, rendererConsole, pageErrors) {
  const diagnostic = {
    url: null,
    title: null,
    bodyText: null,
    screenshotError: null,
    console: rendererConsole.slice(-30),
    pageErrors: pageErrors.slice(-30),
  };
  try {
    const pageDetails = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      bodyText: (document.body?.innerText ?? "").slice(0, 4_000),
    }));
    Object.assign(diagnostic, pageDetails);
  } catch (error) {
    diagnostic.pageError = String(error).slice(0, 500);
  }
  try {
    await page.screenshot({ path: path.join(artifactDir, `${label}.png`) });
  } catch (error) {
    diagnostic.screenshotError = String(error).slice(0, 500);
  }
  try {
    writeJson(path.join(artifactDir, `${label}.json`), diagnostic);
  } catch (error) {
    console.warn(`Failed to write ${label} renderer diagnostics: ${String(error).slice(0, 500)}`);
  }
}

function seedPaseoHome(paseoHome, listen, workspaceRoot) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const projects = workspaceIds.map((workspaceId, index) => {
    const cwd = path.join(workspaceRoot, `workspace-${index + 1}`);
    fs.mkdirSync(cwd, { recursive: true });
    return {
      projectId: `project-${workspaceId}`,
      rootPath: cwd,
      kind: "non_git",
      displayName: `Desktop browser project ${index + 1}`,
      customName: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
    };
  });
  const workspaces = workspaceIds.map((workspaceId, index) => ({
    workspaceId,
    projectId: projects[index].projectId,
    cwd: projects[index].rootPath,
    kind: "directory",
    displayName: `Desktop browser workspace ${index + 1}`,
    title: `Desktop browser workspace ${index + 1}`,
    branch: null,
    baseBranch: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    pinnedAt: null,
  }));

  writeJson(path.join(paseoHome, "config.json"), {
    version: 1,
    agents: { providers: mockOnlyProviderOverrides },
    daemon: {
      listen,
      relay: { enabled: false },
      agentTools: { enabled: true },
      browserTools: { enabled: true },
      cors: { allowedOrigins: ["*"] },
    },
  });
  writeJson(path.join(paseoHome, "projects", "projects.json"), projects);
  writeJson(path.join(paseoHome, "projects", "workspaces.json"), workspaces);
}

function spawnLogged(name, command, args, options, logDir) {
  const logPath = path.join(logDir, `${name}.log`);
  const log = fs.createWriteStream(logPath, { flags: "a" });
  const child = spawn(command, args, {
    ...options,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  let openStreams = 2;
  const closeLogStream = () => {
    openStreams -= 1;
    if (openStreams === 0) log.end();
  };
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  child.stdout.once("end", closeLogStream);
  child.stderr.once("end", closeLogStream);
  return { child, logPath };
}

function stopProcess(child) {
  if (!child?.pid || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") child.kill("SIGTERM");
    else process.kill(-child.pid, "SIGTERM");
  } catch {
    // The process may exit between the liveness check and signal delivery.
  }
}

async function waitForAppPage(browser, expoPort, cdpPort) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        if (page.url().includes(`localhost:${expoPort}`)) return page;
      }
    }
    await delay(250);
  }
  const pages = browser.contexts().flatMap((context) => context.pages().map((page) => page.url()));
  const targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
    .then((response) => response.json())
    .catch(() => []);
  throw new Error(
    `Timed out waiting for the real Electron app renderer: ${JSON.stringify({ pages, targets })}`,
  );
}

async function waitForAppTarget(cdpPort, expoPort) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
      .then((response) => response.json())
      .catch(() => []);
    if (
      targets.some(
        (target) => target.type === "page" && target.url.includes(`localhost:${expoPort}`),
      )
    ) {
      return;
    }
    await delay(250);
  }
  throw new Error("Timed out waiting for Electron to publish the app CDP target");
}

async function waitForDesktopStatus(page) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const status = await page.evaluate(async () => {
        if (typeof window.paseoDesktop?.invoke !== "function") return null;
        return await window.paseoDesktop.invoke("desktop_daemon_status");
      });
      if (typeof status?.serverId === "string") return status;
    } catch (error) {
      // Metro may replace the renderer execution context during its initial load.
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(
    `Timed out waiting for the Electron desktop bridge${lastError ? `: ${String(lastError)}` : ""}`,
  );
}

async function settleDesktopStartup(page) {
  await expect(
    page.getByRole("button", { name: "Desktop browser workspace 1", exact: true }),
  ).toBeVisible({ timeout: timeoutMs });
  // The dev launcher supplies its package directory as an open-project request.
  // Before the local host connects, that request opens the connection prompt.
  // Finish startup before exercising the unrelated Settings/browser workflows.
  const connectionPrompt = page.getByTestId("add-host-method-modal");
  if (await connectionPrompt.isVisible()) {
    await connectionPrompt.getByRole("button", { name: "Close", exact: true }).click();
    await expect(connectionPrompt).toBeHidden();
  }
}

const CSP_PAGE_PATH = "/csp-no-eval";

async function startTargetPage() {
  const fillFixture = await buildFillFixture();
  const server = createServer((request, response) => {
    if (request.url === "/react-fill") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(fillFixture);
      return;
    }
    if (request.url === CSP_PAGE_PATH) {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'self'; script-src 'self'",
      });
      response.end("<!doctype html><title>CSP page</title><h1>CSP page heading</h1>");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html>
      <html>
        <head><title>Desktop browser target</title>
          <style>body { min-height: 100vh; background: rgb(255, 0, 0); }</style>
          <script>
            window.frameCount = 0;
            function tick() { window.frameCount++; requestAnimationFrame(tick); }
            requestAnimationFrame(tick);
          </script>
        </head>
        <body>
          <button id="bridge-target" onclick="this.textContent = 'Clicked'">Bridge target</button>
          <label for="typing-target">Typing target</label>
          <input id="typing-target" />
        </body>
      </html>`);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string", "Target page did not bind a TCP port");
  return { server, url: `http://127.0.0.1:${address.port}/` };
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

// browser_logs must report what the server answered: a 404 may not look like a 200.
async function verifyNetworkLogsReportStatus(client) {
  const server = createServer((request, response) => {
    response.writeHead(request.url === "/missing" ? 404 : 200, {
      "content-type": "text/html; charset=utf-8",
    });
    response.end("<!doctype html><title>Status page</title><h1>Status page heading</h1>");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string", "Status page did not bind a TCP port");
  let browserId = null;
  try {
    const created = await callBrowserTool(client, "browser_new_tab", {
      url: `http://127.0.0.1:${address.port}/`,
    });
    browserId = created.browserId;
    assert(
      typeof browserId === "string",
      "browser_new_tab returned no browserId for the status page",
    );
    await callBrowserTool(client, "browser_wait", {
      browserId,
      text: "Status page heading",
      timeoutMs: 15_000,
    });
    const fetched = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function:
        "async () => { const response = await fetch('/missing'); await response.text(); return response.status; }",
    });
    assert(
      JSON.parse(fetched.resultJson) === 404,
      `The status page did not answer 404: ${fetched.resultJson}`,
    );
    // The browser records a request's timing entry a moment after the response completes.
    const deadline = Date.now() + 5_000;
    let seen = [];
    while (Date.now() < deadline) {
      const logs = await callBrowserTool(client, "browser_logs", { browserId });
      seen = logs.network.map((entry) => ({
        pathname: new URL(entry.url).pathname,
        status: entry.status ?? null,
      }));
      const reported = (pathname, status) =>
        seen.some((entry) => entry.pathname === pathname && entry.status === status);
      if (reported("/missing", 404) && reported("/", 200)) return;
      await delay(100);
    }
    throw new Error(
      `browser_logs did not report 404 for /missing and 200 for the page: ${JSON.stringify(seen)}`,
    );
  } finally {
    if (browserId) await callBrowserTool(client, "browser_close_tab", { browserId });
    await closeServer(server);
  }
}

async function callPaseoCli(
  args,
  { commandName = "browser", daemonPort, callerAgentId, workspaceId, env, label, expectedError },
) {
  const command = spawn(
    process.execPath,
    [
      path.join(rootDir, "packages/cli/bin/paseo"),
      commandName,
      ...args,
      ...(callerAgentId ? ["--agent", callerAgentId] : []),
      ...(workspaceId ? ["--workspace", workspaceId] : []),
      "--json",
      "--host",
      `127.0.0.1:${daemonPort}`,
    ],
    { cwd: rootDir, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  command.stdout.setEncoding("utf8");
  command.stderr.setEncoding("utf8");
  command.stdout.on("data", (chunk) => (stdout += chunk));
  command.stderr.on("data", (chunk) => (stderr += chunk));

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      command.kill("SIGTERM");
      reject(new Error(`${label} CLI command timed out`));
    }, timeoutMs);
    command.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    command.once("close", (code, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`${label} CLI command exited on ${signal}: ${stderr}`));
      else resolve(code);
    });
  });
  const expectedExitCode = expectedError ? 1 : 0;
  assert(
    exitCode === expectedExitCode,
    `${label} CLI command exited ${exitCode}: ${stderr || stdout}`,
  );
  try {
    return JSON.parse(expectedError ? stderr : stdout);
  } catch (error) {
    throw new Error(`${label} CLI command returned invalid JSON: ${stdout}`, { cause: error });
  }
}

async function callBrowserCli(args, options) {
  return callPaseoCli(args, options);
}

const browserCliArgBuilders = {
  browser_logs: (_context, args) => [
    "logs",
    args.browserId,
    ...(args.maxEntries !== undefined ? ["--max-entries", String(args.maxEntries)] : []),
  ],
  browser_close_tab: (_context, args) => ["close-tab", args.browserId],
  browser_list_tabs: () => ["list-tabs"],
  browser_new_tab: (_context, args) => [
    "new-tab",
    ...(args.url ? [args.url] : []),
    ...(args.browserHostId ? ["--browser-host", args.browserHostId] : []),
  ],
  browser_snapshot: (_context, args) => ["snapshot", ...(args.browserId ? [args.browserId] : [])],
  browser_click: (_context, args) => [
    "click",
    ...(args.browserId ? [args.browserId] : []),
    args.ref,
    ...(args.button && args.button !== "left" ? ["--button", args.button] : []),
    ...(args.doubleClick ? ["--double-click"] : []),
    ...(args.modifiers ?? []).flatMap((modifier) => ["--modifier", modifier]),
  ],
  browser_fill: (_context, args) => [
    "fill",
    ...(args.browserId ? [args.browserId] : []),
    args.ref,
    args.value,
  ],
  browser_type: (_context, args) => [
    "type",
    ...(args.browserId ? [args.browserId] : []),
    args.text,
    ...(args.ref ? ["--ref", args.ref] : []),
  ],
  browser_keypress: (_context, args) => [
    "keypress",
    ...(args.browserId ? [args.browserId] : []),
    args.key,
    ...(args.ref ? ["--ref", args.ref] : []),
  ],
  browser_evaluate: (_context, args) => [
    "evaluate",
    ...(args.browserId ? [args.browserId] : []),
    args.function,
    ...(args.ref ? ["--ref", args.ref] : []),
  ],
  browser_wait: (_context, args) => [
    "wait",
    ...(args.browserId ? [args.browserId] : []),
    ...(args.text ? ["--text", args.text] : []),
    ...(args.url ? ["--url", args.url] : []),
    ...(args.timeoutMs ? ["--timeout-ms", String(args.timeoutMs)] : []),
  ],
  browser_screenshot: (context, args) => {
    context.screenshotSequence += 1;
    return [
      "screenshot",
      ...(args.browserId ? [args.browserId] : []),
      "--output",
      path.join(context.artifactDir, `browser-screenshot-${context.screenshotSequence}.png`),
      ...(args.fullPage ? ["--full-page"] : []),
    ];
  },
  browser_resize: (_context, args) => [
    "resize",
    ...(args.browserId ? [args.browserId] : []),
    String(args.width),
    String(args.height),
  ],
};

async function callBrowserTool(context, name, args = {}) {
  const buildCliArgs = browserCliArgBuilders[name];
  if (!buildCliArgs) throw new Error(`Browser CLI regression does not map ${name}`);
  const cliArgs = buildCliArgs(context, args);
  const output = await callBrowserCli(cliArgs, {
    ...context,
    label: name,
  });
  assert(output.ok === true, `${name} failed: ${JSON.stringify(output)}`);
  return output.result;
}

/** The crop must hold the element's own pixels, so the element is painted one solid color first. */
async function verifyElementScreenshot({ page, commandOptions, browserId, ref, artifactDir }) {
  const evaluate = async (source) => {
    const reply = await callBrowserCli(["evaluate", browserId, source], {
      ...commandOptions,
      label: "element screenshot setup",
    });
    assert(reply.ok === true, JSON.stringify(reply));
    return JSON.parse(reply.result.resultJson);
  };
  const expected = await evaluate(`() => {
    const target = document.querySelector("#typing-target");
    target.dataset.style = target.getAttribute("style") ?? "";
    target.style.cssText += ";background:rgb(255,0,0);color:transparent;caret-color:transparent;border:0;border-radius:0;outline:0;box-shadow:none;appearance:none";
    const { width, height } = target.getBoundingClientRect();
    return { width, height, scale: window.devicePixelRatio };
  }`);
  const outputPath = path.join(artifactDir, "cli-element-screenshot.png");
  const reply = await callBrowserCli(
    ["screenshot", browserId, "--ref", ref, "--output", outputPath],
    { ...commandOptions, label: "element screenshot" },
  );
  assert(reply.ok === true, `Element screenshot failed: ${JSON.stringify(reply)}`);
  const base64 = (await fs.promises.readFile(outputPath)).toString("base64");
  const image = await page.evaluate(async (data) => {
    const png = new Image();
    png.src = `data:image/png;base64,${data}`;
    await png.decode();
    const canvas = document.createElement("canvas");
    canvas.width = png.width;
    canvas.height = png.height;
    const context = canvas.getContext("2d");
    context.drawImage(png, 0, 0);
    const pixel = (x, y) => [...context.getImageData(x, y, 1, 1).data].join();
    const [right, bottom] = [png.width - 3, png.height - 3];
    return {
      width: png.width,
      height: png.height,
      corners: [pixel(2, 2), pixel(right, 2), pixel(2, bottom), pixel(right, bottom)],
    };
  }, base64);
  assert(
    Math.abs(image.width - expected.width * expected.scale) <= 2 &&
      Math.abs(image.height - expected.height * expected.scale) <= 2 &&
      image.corners.every((corner) => corner === "255,0,0,255"),
    `Element screenshot is not the element: ${JSON.stringify({ image, expected })}`,
  );
  assert(reply.result.width === image.width && reply.result.height === image.height, "Wrong size");
  const comment = await callBrowserCli(
    ["comment", browserId, ref, "--comment", "Make this wider", "--screenshot"],
    { ...commandOptions, label: "element comment with screenshot" },
  );
  assert(comment.ok === true, `Element comment failed: ${JSON.stringify(comment)}`);
  await evaluate(
    `() => { const target = document.querySelector("#typing-target"); target.setAttribute("style", target.dataset.style); return true; }`,
  );
}

async function runBrowserCliJourney({
  page,
  daemonPort,
  callerAgentId,
  browserId,
  artifactDir,
  env,
}) {
  const commandOptions = {
    daemonPort,
    callerAgentId,
    workspaceId: workspaceIds[0],
    env,
  };
  const snapshotResponse = await callBrowserCli(["snapshot", browserId], {
    ...commandOptions,
    label: "snapshot",
  });
  assert(snapshotResponse.ok === true, `CLI snapshot failed: ${JSON.stringify(snapshotResponse)}`);
  const snapshot = snapshotResponse.result;
  const ref = snapshot.snapshot.match(/textbox "Typing target" \[ref=(@e\d+)\]/)?.[1];
  assert(ref, `CLI snapshot did not expose the typing target: ${snapshot.snapshot}`);

  const fillResponse = await callBrowserCli(["fill", browserId, ref, "CLI browser command"], {
    ...commandOptions,
    label: "fill",
  });
  assert(fillResponse.ok === true, `CLI fill failed: ${JSON.stringify(fillResponse)}`);
  const evaluated = await callBrowserCli(
    ["evaluate", browserId, "() => document.querySelector('#typing-target')?.value"],
    { ...commandOptions, label: "evaluate" },
  );
  assert(evaluated.ok === true, `CLI evaluate failed: ${JSON.stringify(evaluated)}`);
  assert(
    JSON.parse(evaluated.result.resultJson) === "CLI browser command",
    `CLI fill did not update the live page: ${JSON.stringify(evaluated.result)}`,
  );

  const screenshotPath = path.join(artifactDir, "cli-browser-screenshot.png");
  const screenshotResponse = await callBrowserCli(
    ["screenshot", browserId, "--output", screenshotPath],
    { ...commandOptions, label: "screenshot" },
  );
  assert(
    screenshotResponse.ok === true && screenshotResponse.result.outputPath === screenshotPath,
    `CLI screenshot failed: ${JSON.stringify(screenshotResponse)}`,
  );
  assert(
    !Object.hasOwn(screenshotResponse.result, "dataBase64"),
    "CLI screenshot output exposed base64 image data",
  );
  const pngHeader = (await fs.promises.readFile(screenshotPath)).subarray(0, 8);
  assert(
    pngHeader.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    `CLI screenshot did not write a PNG: ${screenshotPath}`,
  );
  await verifyElementScreenshot({ page, commandOptions, browserId, ref, artifactDir });
  return { browserId, snapshot: "passed", fill: "passed", screenshotPath };
}

async function openBrowserWorkspace(page, workspaceKey) {
  await page.getByTestId(`sidebar-workspace-row-${workspaceKey}`).click({ timeout: timeoutMs });
  await expect(page.getByTestId(`workspace-deck-entry-${workspaceKey}`)).toBeVisible();
}

async function openSecondDesktopWindow(page) {
  const nextWindow = page.context().waitForEvent("page", { timeout: timeoutMs });
  await page.evaluate(() => window.paseoDesktop.window.openNew());
  return nextWindow;
}

async function listBrowserHosts(client) {
  const reply = await callBrowserCli(["list-tabs"], { ...client, label: "list browser hosts" });
  assert(Array.isArray(reply.context?.browserHosts), JSON.stringify(reply));
  return reply.context.browserHosts;
}

async function expectBrowserHostNameInCommandCenter(page, name) {
  await page.getByTestId("sidebar-search").click();
  const search = page.getByTestId("command-center-input");
  await search.fill("Copy browser host name");
  const action = page.getByRole("button", { name: /Copy browser host name/ });
  await expect(action).toContainText(name);
  await action.click();
  await expect(search).toBeHidden();
  await expect(page.getByText("Copied", { exact: true })).toBeVisible();
}

async function verifyBrowserHostRouting({ page, client, targetUrl, workspaceKey }) {
  await openBrowserWorkspace(page, workspaceKey);
  await expect.poll(async () => (await listBrowserHosts(client)).length).toBe(1);
  const [firstHost] = await listBrowserHosts(client);
  await expectBrowserHostNameInCommandCenter(page, firstHost.label);
  const secondWindow = await openSecondDesktopWindow(page);

  try {
    await openBrowserWorkspace(secondWindow, workspaceKey);
    await expect.poll(async () => (await listBrowserHosts(client)).length).toBe(2);
    const secondHost = (await listBrowserHosts(client)).find(
      (host) => host.browserHostId !== firstHost.browserHostId,
    );
    assert(secondHost?.label && secondHost.label !== firstHost.label, "Windows share a host label");
    await expectBrowserHostNameInCommandCenter(secondWindow, secondHost.label);

    const ambiguous = await callBrowserCli(["new-tab", targetUrl], {
      ...client,
      label: "ambiguous browser host",
      expectedError: true,
    });
    expect(ambiguous.error).toMatchObject({
      code: "browser_host_ambiguous",
      details: expect.stringContaining(firstHost.browserHostId),
    });
    expect(ambiguous.error.details).toContain(secondHost.browserHostId);
    expect((await callBrowserTool(client, "browser_list_tabs")).tabs).toEqual([]);

    const { browserId, browserHost } = await callBrowserTool(client, "browser_new_tab", {
      url: targetUrl,
      browserHostId: firstHost.browserHostId,
    });
    expect(browserHost).toEqual(firstHost);
    // Only the tab's test ID carries the exact ID returned by the agent tool.
    await expect(page.getByTestId(`workspace-tab-browser_${browserId}`)).toBeVisible();
    await expect(secondWindow.getByTestId(`workspace-tab-browser_${browserId}`)).toHaveCount(0);
    expect((await callBrowserTool(client, "browser_list_tabs")).tabs).toMatchObject([
      { browserId, browserHost: firstHost, isActive: false },
    ]);
    await callBrowserTool(client, "browser_wait", { browserId, text: "Bridge target" });
    await callBrowserTool(client, "browser_close_tab", { browserId });
  } finally {
    await secondWindow.close();
  }

  await expect.poll(() => listBrowserHosts(client)).toEqual([firstHost]);
}

async function waitForGuestSelector(client, browserId) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const evaluated = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => Boolean(globalThis.__paseoSelector)",
    });
    if (JSON.parse(evaluated.resultJson) === true) {
      return true;
    }
    await delay(50);
  }
  return false;
}

async function waitForGuestActiveElement(client, browserId, elementId) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const evaluated = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => document.activeElement?.id ?? null",
    });
    if (JSON.parse(evaluated.resultJson) === elementId) {
      return true;
    }
    await delay(50);
  }
  return false;
}

// A wait whose condition never matches must say which condition expired, not blame the host.
async function verifyExpiredWaitNamesItsCondition(client, targetUrl) {
  const created = await callBrowserTool(client, "browser_new_tab", { url: targetUrl });
  const browserId = created.browserId;
  assert(typeof browserId === "string", "browser_new_tab returned no browserId for the wait page");
  try {
    await callBrowserTool(client, "browser_wait", { browserId, text: "Bridge target" });
    // The page title is not body text, so this wait expires.
    const response = await callBrowserCli(
      ["wait", browserId, "--text", "Desktop browser target", "--timeout-ms", "1000"],
      { ...client, label: "expired browser wait", expectedError: true },
    );
    expect(response.error).toMatchObject({
      code: "browser_timeout",
      message: "Timed out waiting for browser text: Desktop browser target",
    });
  } finally {
    await callBrowserTool(client, "browser_close_tab", { browserId });
  }
}

// A page whose Content Security Policy omits 'unsafe-eval' refuses eval(); the tools must still work.
async function verifyEvaluateOnPageWithoutUnsafeEval(client, targetUrl) {
  const created = await callBrowserTool(client, "browser_new_tab", {
    url: new URL(CSP_PAGE_PATH, targetUrl).href,
  });
  const browserId = created.browserId;
  assert(typeof browserId === "string", "browser_new_tab returned no browserId for the CSP page");
  try {
    await callBrowserTool(client, "browser_wait", {
      browserId,
      text: "CSP page heading",
      timeoutMs: 15_000,
    });
    const title = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => document.title",
    });
    assert(
      JSON.parse(title.resultJson) === "CSP page",
      `browser_evaluate on a page without 'unsafe-eval' returned ${title.resultJson}`,
    );
    // The control: the page itself really does refuse eval().
    const probe = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function:
        '() => { try { (0, eval)("1"); return "eval allowed"; } catch (error) { return error.message; } }',
    });
    assert(
      /Content Security Policy/.test(JSON.parse(probe.resultJson)),
      `The CSP page did not refuse eval(): ${probe.resultJson}`,
    );
  } finally {
    await callBrowserTool(client, "browser_close_tab", { browserId });
  }
}

async function createCallerAgent(daemonPort, workspaceId = workspaceIds[0], env) {
  const response = await callPaseoCli(
    [
      "run",
      "Remain available while the browser bridge regression runs.",
      "--provider",
      "mock/ten-second-stream",
      "--mode",
      "load-test",
      "--title",
      "Browser desktop browser E2E caller",
      "--no-wait",
    ],
    {
      commandName: "agent",
      daemonPort,
      workspaceId,
      env,
      label: "agent run",
    },
  );
  const result = response.result ?? response.data ?? response;
  assert(
    typeof result.agentId === "string",
    `agent run returned no agent id: ${JSON.stringify(response)}`,
  );
  assert(
    result.workspaceId === undefined || result.workspaceId === workspaceId,
    `CLI caller attached to unexpected workspace ${result.workspaceId}`,
  );
  return result.agentId;
}

async function readGuest(page, browserId) {
  return await page.evaluate((id) => {
    const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!(webview instanceof HTMLElement) || typeof webview.getWebContentsId !== "function") {
      return null;
    }
    return {
      webContentsId: webview.getWebContentsId(),
      parentId: webview.parentElement?.id ?? null,
      width: Math.round(webview.getBoundingClientRect().width),
      height: Math.round(webview.getBoundingClientRect().height),
    };
  }, browserId);
}

async function readPresentation(page, browserId) {
  return await page.evaluate((id) => {
    const surface = document.querySelector(`[data-paseo-browser-surface="${id}"]`);
    const clip = document.querySelector(`[data-testid="browser-webview-clip-${id}"]`);
    if (!(surface instanceof HTMLElement) || !(clip instanceof HTMLElement)) return null;
    const surfaceRect = surface.getBoundingClientRect();
    const clipRect = clip.getBoundingClientRect();
    const webview = surface.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!(webview instanceof HTMLElement)) return null;
    const webviewRect = webview.getBoundingClientRect();
    const outsidePoint = {
      x: Math.max(0, Math.round(clipRect.left - 1)),
      y: Math.round(clipRect.top + clipRect.height / 2),
    };
    const outsideTarget = document.elementFromPoint(outsidePoint.x, outsidePoint.y);
    return {
      surface: {
        left: Math.round(surfaceRect.left),
        top: Math.round(surfaceRect.top),
        right: Math.round(surfaceRect.right),
        bottom: Math.round(surfaceRect.bottom),
      },
      clip: {
        left: Math.round(clipRect.left),
        top: Math.round(clipRect.top),
        right: Math.round(clipRect.right),
        bottom: Math.round(clipRect.bottom),
      },
      webview: {
        left: Math.round(webviewRect.left),
        top: Math.round(webviewRect.top),
      },
      capturesOutsideInput: surface.contains(outsideTarget),
    };
  }, browserId);
}

async function readViewport(client, browserId) {
  const evaluated = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function:
      "() => ({ width: window.innerWidth, height: window.innerHeight, scale: window.devicePixelRatio })",
  });
  return JSON.parse(evaluated.resultJson);
}

async function clickGuestElement(page, client, browserId, selector) {
  const evaluated = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: `() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!(element instanceof HTMLElement)) return null;
      const rect = element.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }`,
  });
  const elementRect = JSON.parse(evaluated.resultJson);
  assert(elementRect, `Guest element ${selector} was unavailable`);
  await page.locator(`[data-paseo-browser-id="${browserId}"]`).click({
    position: {
      x: elementRect.x + elementRect.width / 2,
      y: elementRect.y + elementRect.height / 2,
    },
  });
}

async function selectDeviceSize(page, label) {
  await page.locator('[aria-label="Device size"]').click();
  const item = page.getByText(label, { exact: true });
  await item.waitFor({ state: "visible", timeout: timeoutMs });
  const rect = await item.boundingBox();
  assert(rect, `Device size menu item ${label} had no bounds`);
  const clip = {
    x: Math.max(0, rect.x),
    y: Math.max(0, rect.y),
    width: rect.width,
    height: rect.height,
  };
  const openPixels = await page.screenshot({ clip });
  await page.keyboard.press("Escape");
  await item.waitFor({ state: "hidden", timeout: timeoutMs });
  const closedPixels = await page.screenshot({ clip });

  await page.locator('[aria-label="Device size"]').click();
  await item.waitFor({ state: "visible", timeout: timeoutMs });
  await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.keyboard.press("Escape");
  return !openPixels.equals(closedPixels);
}

async function selectElementAndReadAnnotationPaint({ page, client, browserId, artifactDir }) {
  await clickGuestElement(page, client, browserId, "#bridge-target");
  const comment = page.getByRole("textbox", {
    name: "Message to the agent about this element…",
  });
  await comment.waitFor({ state: "visible", timeout: timeoutMs });
  const bounds = await comment.boundingBox();
  assert(bounds, "Element annotation comment box had no bounds");
  const receivesInput = await comment.evaluate((element) => {
    const elementBounds = element.getBoundingClientRect();
    const target = document.elementFromPoint(
      elementBounds.left + elementBounds.width / 2,
      elementBounds.top + elementBounds.height / 2,
    );
    return target === element || element.contains(target);
  });
  const clip = {
    x: Math.max(0, bounds.x),
    y: Math.max(0, bounds.y),
    width: bounds.width,
    height: bounds.height,
  };
  const openPixels = await page.screenshot({
    clip,
    path: path.join(artifactDir, "element-annotation-open.png"),
  });
  await page.keyboard.press("Escape");
  await comment.waitFor({ state: "hidden", timeout: timeoutMs });
  const closedPixels = await page.screenshot({
    clip,
    path: path.join(artifactDir, "element-annotation-closed.png"),
  });
  return receivesInput && !openPixels.equals(closedPixels);
}

function recordViewportMismatch(failures, label, actual, expected) {
  if (actual.width === expected.width && actual.height === expected.height) {
    return;
  }
  failures.push(
    `${label}: expected ${expected.width}x${expected.height}, received ${actual.width}x${actual.height}`,
  );
}

async function evaluateDesktopWindow(inspectorPort, expression) {
  const [target] = await (await fetch(`http://127.0.0.1:${inspectorPort}/json/list`)).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      socket.addEventListener("error", reject, { once: true });
      socket.addEventListener("message", ({ data }) => {
        const response = JSON.parse(data);
        if (response.id !== 1) return;
        if (response.error || response.result?.exceptionDetails) reject(new Error(data));
        else resolve(response.result.result.value);
      });
      socket.addEventListener(
        "open",
        () =>
          socket.send(
            JSON.stringify({
              id: 1,
              method: "Runtime.evaluate",
              params: {
                expression: `(() => { const win = process.mainModule.require('electron').BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes('localhost:')); ${expression} })()`,
                returnByValue: true,
              },
            }),
          ),
        { once: true },
      );
    });
  } finally {
    socket.close();
  }
}

async function setWindowHidden(inspectorPort, hidden) {
  await evaluateDesktopWindow(
    inspectorPort,
    `win.${hidden ? "hide" : "show"}(); if (win.isVisible() !== ${!hidden}) throw new Error('Window visibility did not change');`,
  );
}

async function resizeDesktopWindow(inspectorPort, { width, height }) {
  return evaluateDesktopWindow(
    inspectorPort,
    `const [width, height] = win.getContentSize(); win.setContentSize(${width}, ${height}); return { width, height };`,
  );
}

async function verifyHiddenBrowserScreenshots({
  page,
  client,
  browserId,
  artifactDir,
  inspectorPort,
}) {
  const readFrames = async () => {
    const result = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => window.frameCount",
    });
    return JSON.parse(result.resultJson);
  };
  const expectAnimation = async () => {
    const start = await readFrames();
    assert(typeof start === "number", "Animation fixture was not loaded");
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if ((await readFrames()) > start + 2) return;
      await delay(50);
    }
    throw new Error("Browser did not animate in the restored window");
  };
  const measurements = [];
  const expectIdle = async (label) => {
    await delay(500); // Let Chromium consume the visibility change before sampling.
    const start = await readFrames();
    await delay(1_000); // A fixed sampling interval is the behavior under test.
    const frames = (await readFrames()) - start;
    measurements.push({ label, frames });
    writeJson(path.join(artifactDir, "hidden-browser-frames.json"), measurements);
    assert(frames === 0, `${label}: hidden browser produced ${frames} animation frames`);
  };
  try {
    await expectAnimation();
    await setWindowHidden(inspectorPort, true);
    await expectIdle("before-capture");
    await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => { document.body.style.background = 'rgb(0,255,0)'; }",
    });
    const screenshotPath = path.join(artifactDir, "hidden-browser-viewport.png");
    const screenshot = await callBrowserCli(["screenshot", browserId, "--output", screenshotPath], {
      ...client,
      label: "hidden browser screenshot",
    });
    assert(screenshot.ok === true, `browser screenshot failed: ${JSON.stringify(screenshot)}`);
    const screenshotBytes = await fs.promises.readFile(screenshotPath);
    const pixel = await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      return [
        ...context.getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1)
          .data,
      ];
    }, screenshotBytes.toString("base64"));
    assert(
      JSON.stringify(pixel) === "[0,255,0,255]",
      `Hidden screenshot returned stale pixels: ${pixel}`,
    );
    await expectIdle("after-capture");
  } finally {
    await setWindowHidden(inspectorPort, false);
  }
  await expectAnimation();
}

async function verifyBackgroundTypingStaysInGuest({ page, client, serverId, browserId, agent }) {
  await page
    .getByTestId(`workspace-deck-entry-${serverId}:${agent.workspaceId}`)
    .getByTestId(`workspace-tab-agent_${agent.agentId}`)
    .click({ timeout: timeoutMs });
  const composer = page
    .getByRole("textbox", { name: "Message agent..." })
    .filter({ visible: true })
    .first();
  const draft = "draft the user is typing";
  await composer.click();
  await composer.pressSequentially(draft);
  assert(
    await composer.evaluate((element) => element === document.activeElement),
    "Composer did not keep focus while the user typed",
  );

  const snapshot = await callBrowserTool(client, "browser_snapshot", { browserId });
  const ref = snapshot.snapshot.match(/textbox "Typing target" \[ref=(@e\d+)\]/)?.[1];
  assert(ref, `browser_snapshot did not expose the typing target: ${snapshot.snapshot}`);
  await callBrowserTool(client, "browser_type", { browserId, ref, text: "agent text" });
  await callBrowserTool(client, "browser_keypress", { browserId, ref, key: "!" });

  // The user keeps typing in the composer while the agent types into the tab's focused field.
  await composer.click();
  await composer.press("End");
  assert(
    await composer.evaluate((element) => element === document.activeElement),
    "Composer did not take focus back from the browser tab",
  );
  await callBrowserTool(client, "browser_type", { browserId, text: " more" });
  await callBrowserTool(client, "browser_keypress", { browserId, key: "?" });

  const guestValue = JSON.parse(
    (
      await callBrowserTool(client, "browser_evaluate", {
        browserId,
        function: "() => document.getElementById('typing-target').value",
      })
    ).resultJson,
  );
  const composerValue = await composer.inputValue();
  assert(
    composerValue === draft,
    `browser_type and browser_keypress in a background tab changed the focused composer: ${JSON.stringify(composerValue)}`,
  );
  assert(
    guestValue === "agent text! more?",
    `browser_type and browser_keypress did not reach the browser tab: ${JSON.stringify(guestValue)}`,
  );
  await composer.fill("");
}

async function runRegression({
  page,
  client,
  serverId,
  targetUrl,
  callerAgentId,
  typingAgent,
  artifactDir,
  inspectorPort,
}) {
  const failures = [];
  const originalWorkspaceId = workspaceIds[0];
  const originalWorkspaceRow = page.getByTestId(
    `sidebar-workspace-row-${serverId}:${originalWorkspaceId}`,
  );
  await originalWorkspaceRow.waitFor({ state: "visible", timeout: timeoutMs });
  await originalWorkspaceRow.click();

  await page.evaluate(() => {
    if (document.getElementById("overlay-root")) return;
    const overlayRoot = document.createElement("div");
    overlayRoot.id = "overlay-root";
    overlayRoot.style.position = "fixed";
    overlayRoot.style.inset = "0";
    overlayRoot.style.pointerEvents = "none";
    document.body.appendChild(overlayRoot);
  });

  await verifyReactFormFill((name, args) => callBrowserTool(client, name, args), targetUrl);
  await verifyEvaluateOnPageWithoutUnsafeEval(client, targetUrl);
  await verifyExpiredWaitNamesItsCondition(client, targetUrl);

  const created = await callBrowserTool(client, "browser_new_tab", { url: targetUrl });
  const browserId = created.browserId;
  assert(typeof browserId === "string", "browser_new_tab returned no browserId");

  const originalDeck = page.getByTestId(`workspace-deck-entry-${serverId}:${originalWorkspaceId}`);
  await originalDeck.getByTestId(`workspace-tab-browser_${browserId}`).click();
  await page.waitForFunction(
    (id) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      const surface = webview?.parentElement;
      return (
        surface?.getAttribute("aria-hidden") === "false" && surface.style.pointerEvents === "auto"
      );
    },
    browserId,
    { timeout: timeoutMs },
  );
  const firstGuest = await readGuest(page, browserId);
  assert(firstGuest, "Original browser guest was not attached to its workspace pane");
  recordViewportMismatch(
    failures,
    "Responsive viewport follows the visible browser pane",
    await readViewport(client, browserId),
    { width: firstGuest.width, height: firstGuest.height },
  );

  await clickGuestElement(page, client, browserId, "#typing-target");
  assert(
    await waitForGuestActiveElement(client, browserId, "typing-target"),
    "Physical browser click did not focus the guest input",
  );
  const focusedGuest = await page.evaluate(
    (id) => window.paseoDesktop?.browser?.focus?.(id),
    browserId,
  );
  assert(focusedGuest === true, "Electron did not focus the registered browser guest");

  const deviceSizeMenuPainted = await selectDeviceSize(page, "iPhone SE · 375×667");
  assert(deviceSizeMenuPainted, "Device size menu did not paint above the browser surface");
  const deviceViewport = await readViewport(client, browserId);
  recordViewportMismatch(
    failures,
    "device size menu paints and receives input above the browser surface",
    deviceViewport,
    { width: 375, height: 667 },
  );

  // Both entry points must resize the same live guest. Rejecting a sibling scope
  // must leave that guest in its prior mode.
  const siblingDevice = await callBrowserCli(["device", browserId, "responsive"], {
    ...client,
    callerAgentId: typingAgent.agentId,
    workspaceId: typingAgent.workspaceId,
    label: "device in sibling workspace",
    expectedError: true,
  });
  expect(siblingDevice.error).toMatchObject({ code: "browser_tab_not_found" });
  await expect
    .poll(() => readViewport(client, browserId))
    .toMatchObject({ width: 375, height: 667 });

  const responsive = await callBrowserCli(["device", browserId, "responsive"], {
    ...client,
    label: "responsive device",
  });
  assert(
    responsive.ok === true && responsive.result.viewport.mode === "responsive",
    `CLI did not return the responsive viewport: ${JSON.stringify(responsive)}`,
  );
  await expect
    .poll(() => readViewport(client, browserId))
    .toMatchObject({
      width: firstGuest.width,
      height: firstGuest.height,
    });
  const iphone = await callBrowserCli(["device", browserId, "iphone-se"], {
    ...client,
    label: "iPhone SE device",
  });
  assert(iphone.ok === true, `CLI device selection failed: ${JSON.stringify(iphone)}`);
  expect(iphone.result).toMatchObject({
    command: "device",
    browserId,
    preset: "iphone-se",
    viewport: { mode: "fixed", width: 375, height: 667 },
  });
  await expect
    .poll(() => readViewport(client, browserId))
    .toMatchObject({ width: 375, height: 667 });

  await callBrowserTool(client, "browser_wait", {
    browserId,
    text: "Bridge target",
    timeoutMs: 5_000,
  });
  const resizedScreenshot = await callBrowserTool(client, "browser_screenshot", { browserId });
  assert(
    resizedScreenshot.width === Math.round(375 * deviceViewport.scale) &&
      resizedScreenshot.height === Math.round(667 * deviceViewport.scale),
    `Screenshot after resize returned ${resizedScreenshot.width}×${resizedScreenshot.height}`,
  );
  const requestedViewport = { width: 640, height: 480 };
  await callBrowserTool(client, "browser_resize", { browserId, ...requestedViewport });
  recordViewportMismatch(
    failures,
    "browser_resize updates the visible shared viewport",
    await readViewport(client, browserId),
    requestedViewport,
  );

  const oversizedViewport = { width: 2560, height: 1440 };
  await callBrowserTool(client, "browser_resize", { browserId, ...oversizedViewport });
  recordViewportMismatch(
    failures,
    "oversized preset preserves the requested guest viewport",
    await readViewport(client, browserId),
    oversizedViewport,
  );
  await page.waitForFunction(
    ({ id, width, height }) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      return (
        webview instanceof HTMLElement &&
        Math.round(webview.getBoundingClientRect().width) === width &&
        Math.round(webview.getBoundingClientRect().height) === height
      );
    },
    { id: browserId, ...oversizedViewport },
    { timeout: timeoutMs },
  );
  const presentation = await readPresentation(page, browserId);
  assert(presentation, "Oversized browser presentation geometry was unavailable");
  if (
    presentation.surface.left < presentation.clip.left ||
    presentation.surface.top < presentation.clip.top ||
    presentation.surface.right > presentation.clip.right ||
    presentation.surface.bottom > presentation.clip.bottom
  ) {
    failures.push(
      `oversized browser surface stays inside its pane: ${JSON.stringify(presentation)}`,
    );
  }
  if (presentation.capturesOutsideInput) {
    failures.push("oversized browser surface captures input outside its pane");
  }
  await callBrowserTool(client, "browser_resize", { browserId, ...oversizedViewport });
  const repeatedResizePresentation = await readPresentation(page, browserId);
  assert(repeatedResizePresentation, "Repeated resize presentation geometry was unavailable");
  if (
    repeatedResizePresentation.webview.left !== presentation.webview.left ||
    repeatedResizePresentation.webview.top !== presentation.webview.top
  ) {
    failures.push(
      `repeating an oversized resize preserves the guest offset: before ${JSON.stringify(presentation.webview)}, after ${JSON.stringify(repeatedResizePresentation.webview)}`,
    );
  }
  await callBrowserTool(client, "browser_resize", { browserId, ...requestedViewport });

  await selectDeviceSize(page, "Responsive");
  const responsiveViewport = await readViewport(client, browserId);

  await originalDeck.getByTestId(`workspace-tab-agent_${callerAgentId}`).click();
  await page.waitForFunction(
    ({ id, webContentsId }) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      return (
        webview?.parentElement?.getAttribute("data-paseo-browser-surface") === id &&
        webview.parentElement.style.width === "1px" &&
        webview.parentElement.style.pointerEvents === "none" &&
        webview.getWebContentsId() === webContentsId
      );
    },
    { id: browserId, webContentsId: firstGuest.webContentsId },
    { timeout: timeoutMs },
  );
  try {
    await callBrowserTool(client, "browser_screenshot", { browserId });
  } catch (error) {
    failures.push(`inactive browser remains captureable: ${String(error)}`);
  }
  recordViewportMismatch(
    failures,
    "inactive browser preserves the shared viewport",
    await readViewport(client, browserId),
    responsiveViewport,
  );
  const focusContinuitySentinel = "preserve-browser-document-across-focus";
  await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: `() => {
      globalThis.__paseoFocusContinuity = ${JSON.stringify(focusContinuitySentinel)};
      globalThis.__paseoViewportTransitions = [{ width: innerWidth, height: innerHeight }];
      addEventListener('resize', () => {
        globalThis.__paseoViewportTransitions.push({ width: innerWidth, height: innerHeight });
      });
      return globalThis.__paseoFocusContinuity;
    }`,
  });
  await page.evaluate((id) => {
    const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!webview) throw new Error(`Browser webview ${id} was unavailable`);
    const events = [];
    globalThis.__paseoBrowserReactivationEvents = events;
    for (const name of [
      "did-start-loading",
      "did-navigate-in-page",
      "load-commit",
      "did-stop-loading",
    ]) {
      webview.addEventListener(name, (event) => {
        events.push({
          name,
          url: event.url ?? null,
          isMainFrame: event.isMainFrame ?? null,
        });
      });
    }
  }, browserId);

  await originalDeck.getByTestId(`workspace-tab-browser_${browserId}`).click();
  await page.waitForFunction(
    ({ id, webContentsId }) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      return (
        webview?.parentElement?.getAttribute("data-paseo-browser-surface") === id &&
        webview.parentElement.style.pointerEvents === "auto" &&
        webview.getWebContentsId() === webContentsId
      );
    },
    { id: browserId, webContentsId: firstGuest.webContentsId },
    { timeout: timeoutMs },
  );
  await page.waitForTimeout(1_500);
  const reactivationEvents = await page.evaluate(
    () => globalThis.__paseoBrowserReactivationEvents ?? [],
  );
  const unexpectedReactivationCommits = reactivationEvents.filter(
    (event) => event.name === "did-navigate-in-page" || event.name === "load-commit",
  );
  assert(
    unexpectedReactivationCommits.length === 0,
    `responsive browser reactivation committed the current document: ${JSON.stringify(unexpectedReactivationCommits)}`,
  );
  const viewportTransitionsResult = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: "() => globalThis.__paseoViewportTransitions ?? []",
  });
  const viewportTransitions = JSON.parse(viewportTransitionsResult.resultJson);
  const collapsedViewport = viewportTransitions.find(
    (viewport) => viewport.width <= 1 || viewport.height <= 1,
  );
  assert(
    collapsedViewport === undefined,
    `responsive browser reactivation collapsed the guest viewport: ${JSON.stringify(viewportTransitions)}`,
  );
  const continuityResult = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: "() => globalThis.__paseoFocusContinuity ?? null",
  });
  const continuityValue = JSON.parse(continuityResult.resultJson);
  if (continuityValue !== focusContinuitySentinel) {
    failures.push(
      `focusing the browser tab preserves the current document: expected ${JSON.stringify(focusContinuitySentinel)}, received ${JSON.stringify(continuityValue)}`,
    );
  }

  for (const workspaceId of workspaceIds.slice(1)) {
    await page.getByTestId(`sidebar-workspace-row-${serverId}:${workspaceId}`).click();
    await page
      .getByTestId(`workspace-deck-entry-${serverId}:${workspaceId}`)
      .waitFor({ state: "visible" });
  }

  await page.waitForFunction(
    ({ id, previousWebContentsId }) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      return (
        webview?.parentElement?.getAttribute("data-paseo-browser-surface") === id &&
        webview.parentElement.style.width === "1px" &&
        typeof webview.getWebContentsId === "function" &&
        webview.getWebContentsId() === previousWebContentsId
      );
    },
    { id: browserId, previousWebContentsId: firstGuest.webContentsId },
    { timeout: timeoutMs },
  );
  const parkedGuest = await readGuest(page, browserId);
  assert(parkedGuest, "Browser guest was not parked after workspace eviction");

  await verifyHiddenBrowserScreenshots({ page, client, browserId, artifactDir, inspectorPort });

  const listed = await callBrowserTool(client, "browser_list_tabs");
  assert(
    listed.tabs.some((tab) => tab.browserId === browserId),
    "browser_list_tabs lost the original tab after workspace eviction",
  );

  const snapshot = await callBrowserTool(client, "browser_snapshot", { browserId });
  const ref = snapshot.snapshot.match(/button "Bridge target" \[ref=(@e\d+)\]/)?.[1];
  assert(ref, `browser_snapshot did not expose the target button: ${snapshot.snapshot}`);

  const clicked = await callBrowserTool(client, "browser_click", { browserId, ref });
  assert(
    clicked.browserId === browserId && clicked.ref === ref,
    "browser_click targeted another tab",
  );
  await callBrowserTool(client, "browser_wait", {
    browserId,
    text: "Clicked",
    timeoutMs: 5_000,
  });
  await verifyBackgroundTypingStaysInGuest({
    page,
    client,
    serverId,
    browserId,
    agent: typingAgent,
  });

  await originalWorkspaceRow.click();
  await originalDeck.getByTestId(`workspace-tab-browser_${browserId}`).click();
  await page.waitForFunction(
    ({ id, webContentsId }) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      return (
        webview?.parentElement?.getAttribute("data-paseo-browser-surface") === id &&
        webview.parentElement.style.pointerEvents === "auto" &&
        webview.getWebContentsId() === webContentsId
      );
    },
    { id: browserId, webContentsId: firstGuest.webContentsId },
    { timeout: timeoutMs },
  );
  recordViewportMismatch(
    failures,
    "browser viewport survives workspace eviction and reattachment",
    await readViewport(client, browserId),
    responsiveViewport,
  );

  // Keep reload coverage after the hidden-window assertions: external Playwright CDP
  // can perturb guest RAF while hidden, so preserve the original guest lifecycle there.
  // Count starts as well as finishes: a second owner can cancel the first reload.
  await page.evaluate(() => {
    globalThis.__paseoShortcutHostSentinel = true;
  });
  await evaluateDesktopWindow(
    inspectorPort,
    `
    const guest = process.mainModule.require('electron').webContents.fromId(${firstGuest.webContentsId});
    guest.focus();
    globalThis.__paseoShortcutReloads = { starts: 0, finishes: 0 };
    guest.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) globalThis.__paseoShortcutReloads.starts++;
    });
    guest.on('did-finish-load', () => { globalThis.__paseoShortcutReloads.finishes++; });
    const modifiers = [process.platform === 'darwin' ? 'meta' : 'control'];
    guest.sendInputEvent({ type: 'keyDown', keyCode: 'L', modifiers });
    guest.sendInputEvent({ type: 'keyUp', keyCode: 'L', modifiers });
  `,
  );
  const urlInput = originalDeck.getByRole("textbox", { name: "Browser URL", exact: true });
  await expect(urlInput).toBeFocused();
  await expect(urlInput).toHaveValue(targetUrl);
  assert(
    await page.evaluate((id) => window.paseoDesktop.browser.focus(id), browserId),
    "Browser guest did not regain focus before Mod+R",
  );
  await evaluateDesktopWindow(
    inspectorPort,
    `
    const guest = process.mainModule.require('electron').webContents.fromId(${firstGuest.webContentsId});
    const modifiers = [process.platform === 'darwin' ? 'meta' : 'control'];
    guest.sendInputEvent({ type: 'keyDown', keyCode: 'R', modifiers });
    guest.sendInputEvent({ type: 'keyUp', keyCode: 'R', modifiers });
  `,
  );
  await expect
    .poll(
      () =>
        evaluateDesktopWindow(inspectorPort, "return globalThis.__paseoShortcutReloads.finishes;"),
      { timeout: timeoutMs },
    )
    .toBe(1);
  assert(
    JSON.stringify(
      await evaluateDesktopWindow(inspectorPort, "return globalThis.__paseoShortcutReloads;"),
    ) === JSON.stringify({ starts: 1, finishes: 1 }),
    "One Mod+R press did not produce exactly one browser reload",
  );
  assert(
    (await page.evaluate(() => globalThis.__paseoShortcutHostSentinel)) === true,
    "Browser Mod+R reloaded the surrounding Paseo app",
  );
  assert(
    (await readGuest(page, browserId))?.webContentsId === firstGuest.webContentsId,
    "Browser shortcut replaced the guest WebContents",
  );

  const annotateButton = originalDeck.getByRole("button", { name: "Annotate element" });
  await page.evaluate((id) => {
    const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!(webview instanceof HTMLElement)) throw new Error(`Browser webview ${id} was unavailable`);
    globalThis.__paseoOriginalIsLoadingDescriptor = Object.getOwnPropertyDescriptor(
      webview,
      "isLoading",
    );
    Object.defineProperty(webview, "isLoading", {
      configurable: true,
      value: () => true,
    });
  }, browserId);
  await annotateButton.click();
  await page.waitForTimeout(100);
  assert(
    !(await originalDeck.getByRole("button", { name: "Cancel element selector" }).isVisible()),
    "Element selector started while the guest reported a genuine load",
  );
  const selectorDuringLoad = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: "() => Boolean(globalThis.__paseoSelector)",
  });
  assert(
    JSON.parse(selectorDuringLoad.resultJson) === false,
    "Selector injected while the guest reported a genuine load",
  );
  assert(
    await page.getByText("Wait for the page to finish loading").isVisible(),
    "Element selector loading failure was not visible",
  );
  await page.evaluate((id) => {
    const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!(webview instanceof HTMLElement)) throw new Error(`Browser webview ${id} was unavailable`);
    const descriptor = globalThis.__paseoOriginalIsLoadingDescriptor;
    if (descriptor) Object.defineProperty(webview, "isLoading", descriptor);
    else delete webview.isLoading;
    delete globalThis.__paseoOriginalIsLoadingDescriptor;
  }, browserId);

  const readyStateResult = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: "() => document.readyState",
  });
  assert(
    JSON.parse(readyStateResult.resultJson) === "complete",
    "Local browser document did not finish loading",
  );
  await verifyNetworkLogsReportStatus(client);
  // Reproduce the report's mismatch: the guest is complete, but the pane's
  // last loading signal says it is not ready.
  await page.evaluate((id) => {
    const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!(webview instanceof HTMLElement)) {
      throw new Error(`Browser webview ${id} was unavailable`);
    }
    webview.dispatchEvent(new Event("did-start-loading"));
  }, browserId);

  await annotateButton.click();
  const annotateSelectorActive = await waitForGuestSelector(client, browserId);
  await page.screenshot({ path: path.join(artifactDir, "local-page-annotate-selector.png") });
  if (!annotateSelectorActive) {
    failures.push("loaded local browser remains ready for element annotation");
  }

  await originalDeck.getByRole("button", { name: "Cancel element selector" }).click();
  await delay(10_000);
  const screenshotButton = originalDeck.getByRole("button", { name: "Screenshot element" });
  await screenshotButton.click();
  const screenshotSelectorActive = await waitForGuestSelector(client, browserId);
  if (!screenshotSelectorActive) {
    failures.push("loaded local browser remains ready for element screenshots");
  }
  await delay(20_500);
  const selectorAfterPriorTimeout = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: "() => Boolean(globalThis.__paseoSelector)",
  });
  if (JSON.parse(selectorAfterPriorTimeout.resultJson) !== true) {
    failures.push("a previous selector timeout does not destroy the current selector session");
  }
  await page.screenshot({ path: path.join(artifactDir, "local-page-screenshot-selector.png") });
  await originalDeck.getByRole("button", { name: "Cancel element selector" }).click();

  // This journey selects tabs from both pane rails. Keep both columns above the compact-header
  // breakpoint; narrow panes deliberately replace their rail with a tab dropdown.
  await resizeDesktopWindow(inspectorPort, { width: 1920, height: 1080 });
  await page.waitForFunction(() => innerWidth >= 1920, null, { timeout: timeoutMs });
  await originalDeck.getByTestId(`workspace-tab-agent_${callerAgentId}`).click();
  await page.getByTestId("sidebar-search").click();
  await page.getByTestId("command-center-input").fill("Split pane right");
  await page.getByText("Split pane right", { exact: true }).click();
  assert(
    (await originalDeck.getByTestId("workspace-tabs-row").filter({ visible: true }).count()) === 2,
    "Split pane command did not produce two visible panes",
  );
  await originalDeck.getByTestId(`workspace-tab-browser_${browserId}`).last().click();
  await originalDeck
    .getByTestId(`browser-webview-clip-${browserId}`)
    .waitFor({ state: "visible", timeout: timeoutMs });

  const splitAnnotateButton = originalDeck.getByRole("button", { name: "Annotate element" });
  await splitAnnotateButton.click();
  assert(
    await waitForGuestSelector(client, browserId),
    "Element selector did not start in the split browser pane",
  );
  assert(
    await selectElementAndReadAnnotationPaint({
      page,
      client,
      browserId,
      artifactDir,
    }),
    "Element annotation comment box did not paint or receive input above the browser surface",
  );

  if (failures.length > 0) {
    throw new Error(`Browser viewport regressions:\n- ${failures.join("\n- ")}`);
  }

  return {
    browserId,
    originalWebContentsId: firstGuest.webContentsId,
    finalWebContentsId: parkedGuest.webContentsId,
    viewport: "passed",
    browserDeviceParity: {
      uiFixed: deviceViewport,
      cliResponsive: responsive.result.viewport,
      cliFixed: iphone.result.viewport,
      siblingScopeError: siblingDevice.error.code,
    },
    guestFocus: "passed",
    overlayPlane: "passed",
    inactiveCapture: "passed",
    hiddenWindowCapture: "passed",
    list: "passed",
    snapshot: "passed",
    click: "passed",
    localPageSelectors: "passed",
    evaluateWithoutUnsafeEval: "passed",
  };
}

async function runSettingsRegressions(page, inspectorPort, artifactDir, browserOnly) {
  if (browserOnly) return {};
  const settingsScroll = await runSettingsScrollRegression(page, (size) =>
    resizeDesktopWindow(inspectorPort, size),
  );
  if (process.env.PASEO_DESKTOP_SETTINGS_SCROLL_ONLY === "1") {
    writeJson(path.join(artifactDir, "result.json"), { settingsScroll });
    console.log("Desktop Settings scroll regression passed.");
    return { completed: true };
  }
  const settingsMemory = await runSettingsMemoryRegression(page);
  if (process.env.PASEO_DESKTOP_SETTINGS_MEMORY_ONLY === "1") {
    writeJson(path.join(artifactDir, "result.json"), { settingsMemory });
    console.log(
      `Desktop Settings memory regression passed: ${settingsMemory.detachedAfterWarmRound} detached panes after warm and stress rotations.`,
    );
    return { completed: true };
  }

  const adaptiveTheme = await runAdaptiveThemeRegression(artifactDir);
  await runAppearanceFontSizeRegression(page);

  return { settingsScroll, settingsMemory, adaptiveTheme };
}

async function main() {
  const browserOnly = process.env.PASEO_DESKTOP_BROWSER_E2E_BROWSER_ONLY === "1";
  const artifactDir =
    process.env.PASEO_DESKTOP_BROWSER_E2E_ARTIFACT_DIR ??
    fs.mkdtempSync(path.join(os.tmpdir(), "paseo-desktop-browser-e2e-artifacts-"));
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-desktop-browser-e2e-"));
  fs.mkdirSync(artifactDir, { recursive: true });
  const userHome = path.join(runtimeDir, "home");
  const paseoHome = path.join(runtimeDir, "paseo-home");
  const userData = path.join(runtimeDir, "electron-user-data");
  const workspaceRoot = path.join(runtimeDir, "workspaces");
  fs.mkdirSync(userHome, { recursive: true });
  fs.mkdirSync(paseoHome, { recursive: true });

  const [daemonPort, expoPort, cdpPort, inspectorPort, remotePort] = await Promise.all([
    reservePort(),
    reservePort(),
    reservePort(),
    reservePort(),
    reservePort(),
  ]);
  const listen = `127.0.0.1:${daemonPort}`;
  seedPaseoHome(paseoHome, listen, workspaceRoot);
  const target = await startTargetPage();
  if (!browserOnly) seedPluginLinks(paseoHome, workspaceIds[0], target.url, workspaceIds[1]);
  const remoteHome = path.join(runtimeDir, "remote-home");
  seedPaseoHome(remoteHome, `127.0.0.1:${remotePort}`, path.join(runtimeDir, "remote-workspaces"));
  const children = [];
  let browser = null;
  let page = null;
  const rendererConsole = [];
  const pageErrors = [];

  try {
    // Observe the real Electron shell handoff without launching a user's browser.
    const openerDirectory = path.join(runtimeDir, "url-handler");
    const externalOpenLog = path.join(artifactDir, "external-opens.txt");
    fs.mkdirSync(openerDirectory, { recursive: true });
    fs.writeFileSync(externalOpenLog, "");
    fs.writeFileSync(
      path.join(openerDirectory, "xdg-open"),
      '#!/bin/sh\nprintf "%s\\n" "$1" >> "$PASEO_TEST_EXTERNAL_OPEN_LOG"\n',
      { mode: 0o755 },
    );
    const commonEnv = {
      HOME: userHome,
      USERPROFILE: userHome,
      XDG_CONFIG_HOME: path.join(userHome, ".config"),
      XDG_CACHE_HOME: path.join(userHome, ".cache"),
      TMPDIR: runtimeDir,
      LANG: process.env.LANG,
      SystemRoot: process.env.SystemRoot,
      CI_DEEP_OWNER: process.env.CI_DEEP_OWNER,
      GIT_ALLOW_PROTOCOL: "file",
      GIT_TERMINAL_PROMPT: "0",
      PATH: `${openerDirectory}${path.delimiter}${process.env.PATH}`,
      PASEO_TEST_EXTERNAL_OPEN_LOG: externalOpenLog,
      PASEO_HOME: paseoHome,
      PASEO_LISTEN: listen,
      PASEO_DAEMON_ENDPOINT: `localhost:${daemonPort}`,
      PASEO_CORS_ORIGINS: "*",
      PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
      PASEO_DICTATION_ENABLED: "0",
      PASEO_VOICE_MODE_ENABLED: "0",
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    };
    const daemon = spawnLogged(
      "daemon",
      process.execPath,
      ["--import", "tsx", path.join(rootDir, "packages/server/scripts/dev-runner.ts")],
      { cwd: rootDir, env: { ...commonEnv, PASEO_NODE_ENV: "development" } },
      artifactDir,
    );
    children.push(daemon.child);
    await waitForPort(daemonPort, "daemon", daemon);

    const remoteDaemon = spawnLogged(
      "remote-daemon",
      process.execPath,
      ["--import", "tsx", path.join(rootDir, "packages/server/scripts/dev-runner.ts")],
      {
        cwd: rootDir,
        env: {
          ...commonEnv,
          PASEO_HOME: remoteHome,
          PASEO_LISTEN: `127.0.0.1:${remotePort}`,
          PASEO_SERVER_ID: "plugin-links-remote",
          PASEO_NODE_ENV: "development",
        },
      },
      artifactDir,
    );
    children.push(remoteDaemon.child);
    await waitForPort(remotePort, "remote daemon", remoteDaemon);

    const desktopArgs = [
      process.execPath,
      devRunner,
      `--inspect=127.0.0.1:${inspectorPort}`,
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    ];
    const desktopCommand = process.platform === "linux" ? "xvfb-run" : desktopArgs.shift();
    const desktopCommandArgs =
      process.platform === "linux"
        ? ["-a", "--server-args=-screen 0 1280x800x24", ...desktopArgs]
        : desktopArgs;
    const desktop = spawnLogged(
      "desktop",
      desktopCommand,
      desktopCommandArgs,
      {
        cwd: rootDir,
        env: {
          ...commonEnv,
          EXPO_UNSTABLE_HEADLESS: "1",
          EXPO_PORT: String(expoPort),
          EXPO_DEV_URL: `http://localhost:${expoPort}`,
          PASEO_ELECTRON_REMOTE_DEBUGGING_PORT: String(cdpPort),
          PASEO_ELECTRON_USER_DATA_DIR: userData,
          PASEO_ELECTRON_FLAGS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${cdpPort}`,
        },
      },
      artifactDir,
    );
    children.push(desktop.child);
    await waitForPort(cdpPort, "Electron CDP", desktop);

    // Electron can publish its renderer after CDP starts accepting connections.
    // Attach after the target exists so Playwright discovers the actual app page.
    await waitForAppTarget(cdpPort, expoPort);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    page = await waitForAppPage(browser, expoPort, cdpPort);
    await hideDeveloperToasts(page);
    page.on("console", (message) => {
      rendererConsole.push({ type: message.type(), text: message.text().slice(0, 500) });
      if (rendererConsole.length > 30) rendererConsole.shift();
    });
    page.on("pageerror", (error) => {
      pageErrors.push(String(error).slice(0, 500));
      if (pageErrors.length > 30) pageErrors.shift();
    });
    const status = await waitForDesktopStatus(page);
    await settleDesktopStartup(page);
    await captureStartupDiagnostics(page, artifactDir, "startup", rendererConsole, pageErrors);

    const checkPluginLinks = () =>
      runPluginLinksRegression({
        page,
        remotePort,
        workspaceId: workspaceIds[0],
        remoteWorkspaceId: workspaceIds[1],
        url: target.url,
        artifactDir,
        externalOpenLog: process.platform === "linux" ? externalOpenLog : null,
      });
    if (!browserOnly && process.env.PASEO_DESKTOP_PLUGIN_LINKS_ONLY === "1") {
      const pluginLinks = await checkPluginLinks();
      writeJson(path.join(artifactDir, "result.json"), { pluginLinks });
      console.log("Plugin external links and workspace browser passed.");
      return;
    }
    const settings = await runSettingsRegressions(page, inspectorPort, artifactDir, browserOnly);
    if (settings.completed) return;
    const callerAgentId = await createCallerAgent(daemonPort, workspaceIds[0], commonEnv);
    const typingAgent = {
      workspaceId: workspaceIds.at(-1),
      agentId: await createCallerAgent(daemonPort, workspaceIds.at(-1), commonEnv),
    };
    const client = {
      daemonPort,
      callerAgentId,
      workspaceId: workspaceIds[0],
      env: commonEnv,
      artifactDir,
      screenshotSequence: 0,
    };
    const report = await runRegression({
      page,
      client,
      serverId: status.serverId,
      targetUrl: target.url,
      inspectorPort,
      callerAgentId,
      typingAgent,
      artifactDir,
    });
    const browserCli = await runBrowserCliJourney({
      page,
      daemonPort,
      callerAgentId,
      browserId: report.browserId,
      artifactDir,
      env: commonEnv,
    });
    const pluginLinks = browserOnly ? undefined : await checkPluginLinks();
    await verifyBrowserHostRouting({
      page,
      client: {
        ...client,
        callerAgentId: typingAgent.agentId,
        workspaceId: typingAgent.workspaceId,
      },
      targetUrl: target.url,
      workspaceKey: `${status.serverId}:${typingAgent.workspaceId}`,
    });
    writeJson(path.join(artifactDir, "result.json"), {
      ...report,
      browserCli,
      ...(settings.settingsMemory ? { settingsMemory: settings.settingsMemory } : {}),
      ...(pluginLinks ? { pluginLinks } : {}),
      ...(settings.adaptiveTheme ? { adaptiveTheme: settings.adaptiveTheme } : {}),
      browserHostRouting: "passed",
    });
    console.log(
      `Browser desktop browser E2E passed: WebContents ${report.originalWebContentsId} remained ${report.finalWebContentsId}; viewport, inactive capture, focus continuity, list, snapshot, click, local-page selectors passed.`,
    );
  } catch (error) {
    console.error(`Browser desktop browser E2E failed. Artifacts: ${artifactDir}`);
    console.error(error);
    if (page) {
      await captureStartupDiagnostics(page, artifactDir, "failure", rendererConsole, pageErrors);
    }
    throw error;
  } finally {
    await browser?.close().catch(() => undefined);
    for (const child of children.toReversed()) stopProcess(child);
    await closeServer(target.server);
    await delay(1_000);
    try {
      fs.rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      console.warn(`Failed to remove isolated E2E state ${runtimeDir}`, error);
    }
  }
}

await main();
