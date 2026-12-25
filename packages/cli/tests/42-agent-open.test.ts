#!/usr/bin/env npx tsx

import assert from "node:assert";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runPaseoCli, startTestDaemon } from "./helpers/test-daemon.ts";

console.log("=== Agent Open Command Tests ===\n");

if (process.platform !== "linux") {
  console.log("Skipped: the fake Desktop app is a Linux AppImage path.");
  process.exit(0);
}

const daemon = await startTestDaemon();

// Record the spawn in the calling process, before a detached child could race
// the CLI's exit. Intercept it so the fixture can never open a real app.
const launchRecord = join(daemon.paseoHome, "desktop-launches.txt");
const applications = join(daemon.paseoHome, "Applications");
const preload = join(daemon.paseoHome, "record-desktop-launch.cjs");

try {
  await mkdir(applications, { recursive: true });
  await writeFile(join(applications, "Paseo.AppImage"), "");
  await writeFile(
    preload,
    [
      'const childProcess = require("node:child_process");',
      'const { appendFileSync } = require("node:fs");',
      'const { syncBuiltinESMExports } = require("node:module");',
      "const spawn = childProcess.spawn;",
      "childProcess.spawn = function (command, args, options) {",
      "  if (/[/]Paseo(?:[.]AppImage)?$/.test(command)) {",
      "    appendFileSync(" +
        JSON.stringify(launchRecord) +
        ', JSON.stringify({ command, args }) + "\\n");',
      "    return { unref() {} };",
      "  }",
      "  return spawn.call(this, command, args, options);",
      "};",
      "syncBuiltinESMExports();",
    ].join("\n"),
  );

  {
    console.log("Test 1: an unknown agent ID fails without opening Desktop");
    const result = await runPaseoCli(
      daemon,
      ["agent", "open", "does-not-exist", "--host", `127.0.0.1:${daemon.port}`, "--json"],
      { env: { NODE_OPTIONS: "--require " + JSON.stringify(preload) } },
    );

    assert.notStrictEqual(result.exitCode, 0, "open should fail for an unknown agent");
    assert.match(JSON.parse(result.stderr).error.message, /Agent not found: does-not-exist/);
    assert.ok(
      !existsSync(launchRecord),
      `Desktop should not open, but was launched with: ${existsSync(launchRecord) ? await readFile(launchRecord, "utf8") : ""}`,
    );
    console.log("✓ unknown agent ID fails without opening Desktop\n");
  }
} finally {
  await daemon.stop();
}

console.log("=== All agent open tests passed ===");
