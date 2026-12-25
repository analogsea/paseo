#!/usr/bin/env npx tsx

/**
 * Regression: `paseo daemon stop` must only act on daemon ownership state and
 * must not discover/kill processes via home-scoped `ps` command heuristics.
 */

import assert from "node:assert";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "zx";

$.verbose = false;

const testEnv = {
  PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: process.env.PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD ?? "0",
  PASEO_DICTATION_ENABLED: process.env.PASEO_DICTATION_ENABLED ?? "0",
  PASEO_VOICE_MODE_ENABLED: process.env.PASEO_VOICE_MODE_ENABLED ?? "0",
};

function isProcessRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

console.log("=== Daemon Stop Ownership Regression ===\n");

const paseoHome = await mkdtemp(join(tmpdir(), "paseo-stop-ownership-"));
let decoyProcess: ChildProcess | null = null;

try {
  console.log("Test 1: start decoy process with daemon-like command markers");

  decoyProcess = spawn(
    process.execPath,
    [
      "-e",
      // Keep the process alive long enough for stop command assertions.
      "setInterval(() => {}, 1000)",
      "supervisor-entrypoint.ts",
    ],
    {
      env: {
        ...process.env,
        PASEO_HOME: paseoHome,
      },
      stdio: "ignore",
      detached: process.platform !== "win32",
    },
  );
  await once(decoyProcess, "spawn");

  const decoyPid = decoyProcess.pid;
  assert(Number.isInteger(decoyPid) && (decoyPid ?? 0) > 0, "decoy pid should exist");
  assert(isProcessRunning(decoyPid!), "decoy must be running before stop");
  console.log(`✓ decoy process started (${decoyPid})\n`);

  console.log("Test 2: daemon stop should report not_running and leave decoy untouched");

  const stopResult =
    await $`PASEO_HOME=${paseoHome} PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD=${testEnv.PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD} PASEO_DICTATION_ENABLED=${testEnv.PASEO_DICTATION_ENABLED} PASEO_VOICE_MODE_ENABLED=${testEnv.PASEO_VOICE_MODE_ENABLED} npx paseo daemon stop --home ${paseoHome} --json`.nothrow();
  assert.strictEqual(stopResult.exitCode, 0, `stop should succeed: ${stopResult.stderr}`);

  const parsed = JSON.parse(stopResult.stdout) as { action?: unknown };
  assert.strictEqual(
    parsed.action,
    "not_running",
    `stop should not target decoy process: ${stopResult.stdout}`,
  );
  assert(isProcessRunning(decoyPid!), "decoy process must remain alive after stop");

  console.log("✓ stop is ownership-driven and does not kill decoy process\n");
} finally {
  if (decoyProcess?.pid && isProcessRunning(decoyProcess.pid)) {
    const exited = once(decoyProcess, "exit");
    const forceKill = setTimeout(() => decoyProcess?.kill("SIGKILL"), 5000);
    try {
      decoyProcess.kill("SIGTERM");
      await exited;
    } finally {
      clearTimeout(forceKill);
    }
  }

  await $`PASEO_HOME=${paseoHome} npx paseo daemon stop --home ${paseoHome} --force`.nothrow();
  await rm(paseoHome, { recursive: true, force: true });
}

console.log("=== Daemon stop ownership regression test passed ===");
