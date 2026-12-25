import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { isPlatform } from "../test-utils/platform.js";
import { probeExecutable } from "./executable-resolution.js";

const timeoutMs = 1000;
const tempDirs: string[] = [];

interface ProbeFixture {
  name: string;
  expected: boolean;
  create: (dir: string) => string;
}

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-probe-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, content: string | Buffer): string {
  writeFileSync(filePath, content);
  if (process.platform !== "win32") {
    chmodSync(filePath, 0o755);
  }
  return filePath;
}

function scriptPath(dir: string, name: string): string {
  return process.platform === "win32" ? path.join(dir, `${name}.cmd`) : path.join(dir, name);
}

function createNoVersionFixture(dir: string): string {
  if (process.platform === "win32") {
    return writeExecutable(scriptPath(dir, "no-version"), "@echo off\r\nexit /b 0\r\n");
  }
  return writeExecutable(scriptPath(dir, "no-version"), "#!/bin/sh\nexit 0\n");
}

function createNonZeroFixture(dir: string): string {
  if (process.platform === "win32") {
    return writeExecutable(
      scriptPath(dir, "non-zero"),
      "@echo off\r\necho oops 1>&2\r\nexit /b 1\r\n",
    );
  }
  return writeExecutable(scriptPath(dir, "non-zero"), "#!/bin/sh\necho oops 1>&2\nexit 1\n");
}

function createDirectoryFixture(dir: string): string {
  const directoryPath = path.join(dir, "candidate-directory");
  mkdirSync(directoryPath);
  return directoryPath;
}

function missingAbsolutePath(): string {
  return process.platform === "win32" ? "C:\\no\\such\\path.exe" : "/no/such/path";
}

// Node's execFile captures the timers module when it first loads. Start a clean
// process so the probe still exercises execFile's real spawn, kill and reap path.
const controlledProbe = String.raw`
const timers = require("node:timers");
const assert = require("node:assert/strict");
const { existsSync, readFileSync, watch, writeFileSync } = require("node:fs");
const [modulePath, executable, pidFile, gate, mode] = process.argv.slice(1);
const probeTimeout = 12_345;
const realSetTimeout = timers.setTimeout;
const realClearTimeout = timers.clearTimeout;
const deadline = Promise.withResolvers();
let registering = false;
let cleared = false;
const handle = {
  ref() { return this; },
  unref() { return this; },
};
timers.setTimeout = (callback, ms, ...args) => {
  if (registering && ms === probeTimeout) {
    deadline.resolve(() => {
      assert.equal(cleared, false, "probe deadline was cancelled before firing");
      callback(...args);
    });
    return handle;
  }
  return realSetTimeout(callback, ms, ...args);
};
timers.clearTimeout = (timer) => {
  if (timer === handle) {
    cleared = true;
    return;
  }
  return realClearTimeout(timer);
};
const ready = Promise.withResolvers();
const watcher = watch(require("node:path").dirname(pidFile), () => {
  if (existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()) ready.resolve();
});
(async () => {
  require("tsx/cjs");
  const { probeExecutable } = require(modulePath);
  registering = true;
  const result = probeExecutable(executable, probeTimeout);
  registering = false;
  try {
    await Promise.race([
      ready.promise,
      result.then(() => assert.fail("probe settled before the fixture reached the gate")),
    ]);
    const pid = Number(readFileSync(pidFile, "utf8"));
    try {
      const timeout = await Promise.race([
        deadline.promise,
        result.then(() => assert.fail("probe settled before arming a timeout")),
      ]);
      if (mode === "stall") {
        timeout();
      } else {
        writeFileSync(gate, "release\n");
      }
      assert.equal(await result, true);
      if (mode === "success") assert.equal(cleared, true, "probe deadline was not cancelled");
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  } finally {
    watcher.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`;

const fixtures: ProbeFixture[] = [
  {
    name: "does not know --version and exits zero",
    expected: true,
    create: (dir) => createNoVersionFixture(dir),
  },
  {
    name: "exits non-zero immediately",
    expected: true,
    create: (dir) => createNonZeroFixture(dir),
  },
  {
    name: "points at a directory",
    expected: false,
    create: (dir) => createDirectoryFixture(dir),
  },
  {
    name: "does not exist at an absolute path",
    expected: false,
    create: missingAbsolutePath,
  },
];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("probeExecutable", () => {
  test.skipIf(isPlatform("win32")).each(["stall", "success"])(
    "reaps the executable after a gated probe (%s)",
    async (mode) => {
      const dir = makeTempDir();
      const pidFile = path.join(dir, "probe.pid");
      const gate = path.join(dir, "gate");
      execFileSync("mkfifo", [gate]);
      const executable = writeExecutable(
        path.join(dir, "probe"),
        `#!/bin/sh\ntrap '' TERM\necho $$ > "${pidFile}"\nread release < "${gate}"\n`,
      );
      try {
        await promisify(execFile)(
          process.execPath,
          [
            "-e",
            controlledProbe,
            path.join(import.meta.dirname, "executable-resolution.ts"),
            executable,
            pidFile,
            gate,
            mode,
          ],
          { timeout: 10_000 },
        );
      } finally {
        if (existsSync(pidFile)) {
          const pid = Number(readFileSync(pidFile, "utf8"));
          if (pid > 1) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // The probe normally reaps its own child.
            }
          }
        }
      }
    },
    15_000,
  );

  // Positive command-script probing on Windows has separate coverage.
  test.each(fixtures.filter((fixture) => !fixture.expected || !isPlatform("win32")))(
    "$name",
    async ({ create, expected }) => {
      await expect(probeExecutable(create(makeTempDir()), timeoutMs)).resolves.toBe(expected);
    },
  );
});
