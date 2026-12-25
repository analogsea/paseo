import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@getpaseo/protocol/notification-preferences";
import { getAvailablePort } from "./helpers/network.ts";

// Host controls the app already had, run through the built CLI against a managed daemon.
// `npm`, `pi` and the Tailscale interface are fakes, so nothing on this machine changes.
const exec = promisify(execFile);
const builtCli = fileURLToPath(new URL("../bin/paseo", import.meta.url));
const serverRoot = fileURLToPath(new URL("../../server", import.meta.url));
const { version: serverVersion } = JSON.parse(
  await readFile(join(serverRoot, "package.json"), "utf8"),
);
const TAILSCALE_IP = "100.64.0.9";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const root = await mkdtemp(join(tmpdir(), "paseo-host-controls-"));
const home = join(root, "home");
const bin = join(root, "bin");
const projectDir = join(root, "project");
for (const dir of [home, bin, projectDir]) await mkdir(dir);

async function fakeCommand(name: string, source: string) {
  const script = join(bin, `${name}.cjs`);
  await writeFile(script, source);
  await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(join(bin, name), 0o755);
}

const piVersion = join(root, "pi-version");
const piBroken = join(root, "pi-broken");
await writeFile(piVersion, "0.9.0\n");
await fakeCommand(
  "pi",
  `const fs = require("node:fs");
const args = process.argv.slice(2).join(" ");
if (args === "--version" && fs.existsSync(${JSON.stringify(piBroken)})) process.exit(1);
else if (args === "--version") process.stdout.write(fs.readFileSync(${JSON.stringify(piVersion)}));
else if (args !== "update --self") process.exit(1);
else if (fs.existsSync(${JSON.stringify(piBroken)})) {
  console.error("registry unreachable");
  process.exit(1);
} else {
  fs.writeFileSync(${JSON.stringify(piVersion)}, "0.9.1\\n");
  console.log("installed 0.9.1");
}
`,
);
const npmBroken = join(root, "npm-broken");
await fakeCommand(
  "npm",
  `const args = process.argv.slice(2);
if (args.includes("ls")) {
  console.log(${JSON.stringify(
    JSON.stringify({
      path: join(root, "global"),
      dependencies: { "@getpaseo/cli": { version: serverVersion, path: serverRoot } },
    }),
  )});
} else if (args[0] !== "install" || require("node:fs").existsSync(${JSON.stringify(npmBroken)})) {
  console.error("fake npm refused");
  process.exit(1);
}
`,
);
const tailscalePreload = join(root, "tailscale.cjs");
await writeFile(
  tailscalePreload,
  `const os = require("node:os");
const real = os.networkInterfaces;
os.networkInterfaces = () => ({
  ...real(),
  tailscale0: [{ address: "${TAILSCALE_IP}", family: "IPv4", internal: false }],
});
require("node:module").syncBuiltinESMExports();
`,
);

const env = {
  PATH: [bin, process.env.PATH].join(delimiter),
  HOME: home,
  USERPROFILE: home,
  PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
};
async function cli(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const { stdout } = await exec(process.execPath, [builtCli, ...args, "--json"], {
    cwd: root,
    env: { ...env, ...extraEnv },
    timeout: 45_000,
  });
  return JSON.parse(stdout);
}
const local = (...args: string[]) => cli([...args, "--home", home]);
async function fails(code: string, args: string[]) {
  await assert.rejects(cli(args), (error: { code: number; stderr: string }) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, new RegExp(code));
    return true;
  });
}

const port = await getAvailablePort();
const endpoint = `127.0.0.1:${port}`;
await writeFile(
  join(home, "config.json"),
  JSON.stringify({ version: 1, daemon: { listen: endpoint, relay: { enabled: false } } }),
);

try {
  await cli(["daemon", "start", "--home", home], {
    NODE_OPTIONS: `--require=${tailscalePreload}`,
  });

  // host-05: this CLI and a live phone both appear.
  const phone = createHostClient(endpoint, {
    clientId: "cid_host_controls_phone",
    clientType: "mobile",
    reconnect: { enabled: false },
  });
  await phone.connect();
  const sessions = await local("daemon", "clients");
  assert.equal(sessions.length, 2);
  assert.equal(
    sessions.filter((row: { isCurrentSession: boolean }) => row.isCurrentSession).length,
    1,
  );

  // host-08: no device, then one that turned notifications off (so no real push is sent).
  await fails("NO_PUSH_DEVICES", ["daemon", "notifications", "test", "--home", home]);
  phone.registerPushToken("ExponentPushToken[host-controls-fixture]", {
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    enabled: false,
  });
  await phone.ping();
  assert.deepEqual(await local("daemon", "notifications", "test"), [
    { tokenSuffix: "ixture", outcome: "disabled" },
  ]);
  await phone.close();

  // host-06: nothing can bind the fake address, so the listener stays "waiting".
  // tailscale.test.ts covers turning it off over the connection it cuts.
  assert.equal((await local("daemon", "tailscale", "status")).state, "off");
  const on = await local("daemon", "tailscale", "on");
  assert.equal(on.state, "waiting");
  assert.equal(on.address, `${TAILSCALE_IP}:${port}`);
  assert.equal((await local("daemon", "tailscale", "status")).state, "waiting");
  assert.equal((await local("daemon", "tailscale", "off")).state, "off");

  // settings-01: tool switches change the running daemon and its file; this older alias agrees.
  const remoteConfig = (...args: string[]) =>
    cli(["daemon", "config", ...args, "--host", endpoint]);
  const toolGroups = async () => (await remoteConfig("get", "tools.groups")).value;
  assert.equal((await remoteConfig("set", "tools.groups.browser", "false")).value, false);
  assert.equal((await remoteConfig("set", "browserTools.enabled", "true")).value, true);
  assert.equal((await remoteConfig("set", "tools.groups.schedules", "false")).value, false);
  assert.deepEqual(await toolGroups(), {
    orchestration: true,
    schedules: false,
    changeRequests: true,
    browser: true,
  });
  const saved = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
  assert.deepEqual(saved.daemon.tools.groups, { browser: true, schedules: false });
  await remoteConfig("unset", "tools.groups.schedules");
  assert.equal((await toolGroups()).schedules, true);
  // An edit to the file that was never reloaded does not survive setting the same switch.
  await remoteConfig("set", "tools.groups.browser", "false");
  const configFile = join(home, "config.json");
  const drifted = JSON.parse(await readFile(configFile, "utf8"));
  drifted.daemon.tools.groups.browser = true;
  await writeFile(configFile, JSON.stringify(drifted));
  await remoteConfig("unset", "tools.groups.browser");
  const kept = JSON.parse(await readFile(configFile, "utf8"));
  assert.equal(kept.daemon.tools.groups.browser, false);
  await fails("Edit one of", ["daemon", "config", "set", "tools", "{}", "--host", endpoint]);

  // settings-03: a failed update reports the updater's output, then a good one changes the version.
  await writeFile(piBroken, "");
  await assert.rejects(
    local("provider", "update", "pi", "--check"),
    (error: { code: number; stdout: string }) => {
      assert.equal(error.code, 1);
      assert.equal(JSON.parse(error.stdout).installation.inspection.status, "error");
      return true;
    },
  );
  await fails("PROVIDER_UPDATE_FAILED", ["provider", "update", "pi", "--home", home]);
  await rm(piBroken);
  const updated = await local("provider", "update", "pi");
  assert.equal(updated.update.operation.status, "succeeded");
  assert.match(JSON.stringify(updated.update.output), /installed 0\.9\.1/);
  assert.deepEqual(updated.installation.inspection, { status: "installed", version: "0.9.1" });

  // settings-04: everything short of contacting Cursor.
  assert.deepEqual(await local("provider", "cursor-account", "status"), { status: "signed_out" });
  await fails("CURSOR_ACCOUNT_FAILED", ["provider", "cursor-account", "cancel", "--home", home]);
  assert.deepEqual(await local("provider", "cursor-account", "sign-out"), {
    status: "signed_out",
  });

  // workspace-04: a website's declared icon becomes the project icon.
  const requested: Array<string | undefined> = [];
  const site = createServer((request, response) => {
    requested.push(request.url);
    if (request.url === "/brand.png") {
      response.writeHead(200, { "content-type": "image/png" }).end(PNG);
    } else if (request.url === "/") {
      response
        .writeHead(200, { "content-type": "text/html" })
        .end('<link rel="icon" href="/brand.png">');
    } else response.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await once(site, "listening");
  try {
    const address = site.address();
    assert(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const { projectId } = await local("project", "create", projectDir);
    await fails("ICON_IMPORT_FAILED", [
      "project",
      "icon",
      projectId,
      "--url",
      `${origin}/missing`,
      "--home",
      home,
    ]);
    assert.deepEqual(await local("project", "icon", projectId, "--url", origin), {
      projectId,
      mode: "upload",
    });
    assert.deepEqual(requested, ["/missing", "/", "/brand.png"]);
  } finally {
    site.close();
  }

  // host-07: over the network the current password is required, and removal applies at once.
  const owner = createHostClient(endpoint, {
    clientId: "cid_host_controls_owner",
    reconnect: { enabled: false },
  });
  await owner.connect();
  await owner.setDaemonPassword({ password: "fixture-password" });
  await owner.close();
  const removePassword = ["daemon", "set-password", "--remove", "--host", endpoint];
  await assert.rejects(cli(removePassword, { PASEO_HOME: join(root, "elsewhere") }));
  const removed = await cli(removePassword, {
    PASEO_HOME: join(root, "elsewhere"),
    PASEO_PASSWORD: "fixture-password",
  });
  assert.equal(removed.passwordConfigured, false);
  assert.equal(removed.appliedLive, true);
  assert.equal("configPath" in removed, false);

  // host-02: a failed install keeps the worker; a good one replaces it.
  const workerPid = async () => (await local("daemon", "status")).workerPid;
  const before = await workerPid();
  await writeFile(npmBroken, "");
  await fails("DAEMON_UPDATE_FAILED", ["daemon", "update", "--home", home]);
  assert.equal(await workerPid(), before);
  await rm(npmBroken);
  const update = await cli(["daemon", "update", "--host", endpoint]);
  assert.equal(update.version, serverVersion);
  assert.equal(update.previousWorkerPid, before);
  assert.notEqual(update.workerPid, before);
  assert.equal(await workerPid(), update.workerPid);
} finally {
  await cli(["daemon", "stop", "--home", home]).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
console.log("host controls: ok");
