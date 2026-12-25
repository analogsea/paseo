import { trackFixtureGit } from "../test-utils/git-fixture-processes.js";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { runWithRepositoryRoot } from "./git-repository-discovery.js";
import { runGitCommand } from "./run-git-command.js";
import * as spawn from "./spawn.js";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "paseo-git-fsmonitor-"));
  tempDirs.push(repo);
  return repo;
}

async function configureFsmonitor(repo: string): Promise<string> {
  const hookPath = path.join(repo, "fsmonitor-hook.sh");
  const markerPath = `${hookPath}.marker`;
  writeFileSync(hookPath, "#!/bin/sh\n: > \"$0.marker\"\nprintf '1\\n'\n");
  chmodSync(hookPath, 0o755);
  await runGitCommand(["config", "core.fsmonitor", hookPath], { cwd: repo });
  return markerPath;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("runGitCommand fsmonitor isolation", () => {
  it("does not execute a repository-configured fsmonitor command", async () => {
    const repo = makeTempRepo();
    await runGitCommand(["init"], { cwd: repo });
    const markerPath = await configureFsmonitor(repo);

    await runGitCommand(["status", "--porcelain"], { cwd: repo });

    expect(existsSync(markerPath)).toBe(false);
  });

  it("overrides core.fsmonitor for commands other than status", async () => {
    const repo = makeTempRepo();
    await runGitCommand(["init"], { cwd: repo });
    await configureFsmonitor(repo);

    const result = await runGitCommand(["config", "--get", "core.fsmonitor"], { cwd: repo });

    expect(result.stdout.trim()).toBe("false");
  });
});

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function makeTempDir(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "paseo-git-discovery-")));
  tempDirs.push(dir);
  return dir;
}

// Files shaped like a bare repository (`HEAD`, `config`, `objects/`, `refs/`) that
// git would adopt implicitly, with a clean filter that leaves a marker when run.
function createBareRepositoryLayout(root: string, name: string): { dir: string; marker: string } {
  const dir = path.join(root, name);
  git(["init", "--bare", "-q", dir]);
  const marker = path.join(root, `${name}.marker`);
  writeFileSync(path.join(dir, "info", "attributes"), "* filter=probe\n");
  git(["config", "-f", path.join(dir, "config"), "filter.probe.clean", `touch '${marker}'; cat`]);
  return { dir, marker };
}

function createBareRepositoryWithLinkedWorktree(root: string): {
  bareRepo: string;
  worktree: string;
} {
  const source = path.join(root, "source");
  git(["init", "-q", "-b", "main", source]);
  git(
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    ],
    source,
  );
  const bareRepo = path.join(root, "repo.git");
  git(["clone", "-q", "--bare", source, bareRepo]);
  const worktree = path.join(root, "main");
  git(["worktree", "add", "-q", worktree, "main"], bareRepo);
  return { bareRepo, worktree };
}

function listedWorktreePaths(porcelain: string): string[] {
  return porcelain
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => path.resolve(line.slice("worktree ".length)));
}

describe("runGitCommand repository discovery", () => {
  it("does not adopt a bare repository layout at the working directory", async () => {
    const root = makeTempDir();
    const layout = createBareRepositoryLayout(root, "layout");
    writeFileSync(path.join(layout.dir, "f.txt"), "contents\n");

    await runGitCommand(["hash-object", "--path=f.txt", "f.txt"], { cwd: layout.dir });

    expect(existsSync(layout.marker)).toBe(false);
    await expect(
      runGitCommand(["rev-parse", "--absolute-git-dir"], { cwd: layout.dir }),
    ).rejects.toThrow(/cannot use bare repository/);
  });

  it("does not adopt a bare repository layout in a parent directory", async () => {
    const root = makeTempDir();
    const layout = createBareRepositoryLayout(root, "layout");
    const nested = path.join(layout.dir, "nested");
    mkdirSync(nested);
    writeFileSync(path.join(nested, "f.txt"), "contents\n");

    await runGitCommand(["hash-object", "--path=f.txt", "f.txt"], { cwd: nested });

    expect(existsSync(layout.marker)).toBe(false);
    await expect(
      runGitCommand(["rev-parse", "--absolute-git-dir"], { cwd: nested }),
    ).rejects.toThrow(/cannot use bare repository/);
  });

  it("does not adopt a bare repository at the working directory even with linked worktrees", async () => {
    const { bareRepo, worktree } = createBareRepositoryWithLinkedWorktree(makeTempDir());

    await expect(
      runGitCommand(["worktree", "list", "--porcelain"], { cwd: bareRepo }),
    ).rejects.toThrow(/cannot use bare repository/);
    const fromWorktree = await runGitCommand(["rev-parse", "--git-common-dir"], { cwd: worktree });
    expect(path.resolve(worktree, fromWorktree.stdout.trim())).toBe(bareRepo);
  });

  it("runs at a bare repository root named with runWithRepositoryRoot", async () => {
    const { bareRepo, worktree } = createBareRepositoryWithLinkedWorktree(makeTempDir());

    const fromRoot = await runWithRepositoryRoot(bareRepo, () =>
      runGitCommand(["worktree", "list", "--porcelain"], { cwd: bareRepo }),
    );
    const belowRoot = await runWithRepositoryRoot(bareRepo, () =>
      runGitCommand(["rev-parse", "--absolute-git-dir"], { cwd: path.join(bareRepo, "refs") }),
    ).catch((error: unknown) => error);

    expect(listedWorktreePaths(fromRoot.stdout)).toContain(worktree);
    expect(String(belowRoot)).toMatch(/cannot use bare repository/);
  });
});

function startHelper({
  repo,
  maxOutputBytes,
  timeout,
}: {
  repo: string;
  maxOutputBytes: number;
  timeout: number;
}) {
  const ready = path.join(repo, "ready");
  const gate = path.join(repo, "gate");
  const script = path.join(repo, "helper.sh");
  execFileSync("mkfifo", [gate]);
  writeFileSync(
    script,
    `#!/bin/sh
/bin/cat "${gate}" >/dev/null 2>&1 &
printf '%s' "$!" > "${ready}"
printf 'too much output'
wait
`,
  );
  const command = runGitCommand(["-c", `alias.paseo-helper=!/bin/sh '${script}'`, "paseo-helper"], {
    cwd: repo,
    timeout,
    maxOutputBytes,
  });
  return { command, ready };
}

// 0 until the helper has written its pid: the shell creates the file before it fills it.
function helperPid(helper: ReturnType<typeof startHelper>): number {
  return existsSync(helper.ready) ? Number(readFileSync(helper.ready, "utf8")) : 0;
}

function helperIsRunning(pid: number): boolean {
  try {
    const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    return !state.trim().startsWith("Z");
  } catch (error) {
    if (error && typeof error === "object" && "status" in error && error.status === 1) return false;
    throw error;
  }
}

describe.skipIf(process.platform === "win32")("runGitCommand process tree", () => {
  it("stops a helper before rejecting on timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const kill = vi.spyOn(process, "kill");
    onTestFinished(() => {
      kill.mockRestore();
    });
    const reap = trackFixtureGit("paseo-helper");
    try {
      const helper = startHelper({ repo: makeTempRepo(), maxOutputBytes: 1000, timeout: 2000 });
      const result = helper.command.catch((error: unknown) => error);
      await expect
        .poll(() => helperPid(helper), { interval: 0, timeout: 5_000 })
        .toBeGreaterThan(0);
      const pid = helperPid(helper);
      expect(helperIsRunning(pid)).toBe(true);
      const sentKill = () => kill.mock.calls.some(([, signal]) => signal === "SIGKILL");
      await vi.advanceTimersByTimeAsync(2000 - 1);
      expect(sentKill()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(sentKill()).toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await result).toEqual(
        expect.objectContaining({ message: expect.stringContaining("timed out") }),
      );
      expect(helperIsRunning(pid)).toBe(false);
    } finally {
      kill.mockRestore();
      vi.useRealTimers();
      await reap();
    }
  }, 10000);

  it("reaps the FIFO fixture before its Git deadline when cleanup runs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const reap = trackFixtureGit("paseo-helper");
    const helper = startHelper({ repo: makeTempRepo(), maxOutputBytes: 1_000, timeout: 2_000 });
    const finished = helper.command.catch((error: unknown) => error);
    try {
      await expect
        .poll(() => helperPid(helper), { interval: 0, timeout: 5_000 })
        .toBeGreaterThan(0);
      const pid = helperPid(helper);
      expect(helperIsRunning(pid)).toBe(true);
      await reap();
      await expect.poll(() => helperIsRunning(pid)).toBe(false);
      await finished;
    } finally {
      try {
        await reap();
      } finally {
        // Keep a fallback for the regression where the independent reaper fails.
        try {
          await vi.advanceTimersByTimeAsync(7_000);
        } finally {
          vi.useRealTimers();
        }
      }
    }
  }, 10000);

  it("reaps a FIFO helper and restores spawn in test teardown after the Git leader closes", async () => {
    const repo = makeTempRepo();
    const gate = path.join(repo, "gate");
    const ready = path.join(repo, "ready");
    execFileSync("mkfifo", [gate]);
    const originalSpawn = spawn.spawnProcess;
    let pid: number | undefined;
    const fixtureIsRunning = () => helperIsRunning(pid!);
    // Finish hooks run in reverse registration order. Let the tracker reap first, then inspect.
    onTestFinished(async () => {
      try {
        expect(spawn.spawnProcess).toBe(originalSpawn);
        expect(pid).toBeGreaterThan(1);
        await expect.poll(fixtureIsRunning, { timeout: 5_000 }).toBe(false);
      } finally {
        if (pid && helperIsRunning(pid)) process.kill(pid, "SIGKILL");
      }
    });
    trackFixtureGit("paseo-helper");
    await runGitCommand(
      [
        "-c",
        `alias.paseo-helper=!/bin/cat '${gate}' >/dev/null 2>&1 & echo $! > '${ready}'`,
        "paseo-helper",
      ],
      { cwd: repo, timeout: 2_000 },
    );
    pid = Number(readFileSync(ready, "utf8"));
    expect(pid).toBeGreaterThan(1);
    expect(helperIsRunning(pid)).toBe(true);
  }, 10000);

  it("stops a helper before returning truncated output", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const reap = trackFixtureGit("paseo-helper");
    try {
      const helper = startHelper({ repo: makeTempRepo(), maxOutputBytes: 1, timeout: 5000 });
      let settled = false;
      const markSettled = () => {
        settled = true;
      };
      void helper.command.then(markSettled, markSettled);
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 6000 });
      await expect(helper.command).resolves.toMatchObject({ truncated: true });
      expect(helperIsRunning(helperPid(helper))).toBe(false);
    } finally {
      vi.useRealTimers();
      await reap();
    }
  }, 10000);
});

it.skipIf(process.platform === "win32")(
  "terminates Git without process listing tools on PATH",
  async () => {
    const repo = makeTempRepo();
    const bin = path.join(repo, "bin");
    const gate = path.join(repo, "gate");
    const ready = path.join(repo, "ready");
    mkdirSync(bin);
    symlinkSync(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), path.join(bin, "git"));
    execFileSync("mkfifo", [gate]);
    vi.stubEnv("PATH", bin);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const reap = trackFixtureGit("stall");
    try {
      const kill = vi.spyOn(process, "kill");
      onTestFinished(() => {
        kill.mockRestore();
      });
      const command = runGitCommand(
        ["-c", `alias.stall=!: > '${ready}'; exec /bin/cat '${gate}'`, "stall"],
        { cwd: repo, timeout: 500 },
      );
      const result = command.catch((error: unknown) => error);
      await expect.poll(() => existsSync(ready), { interval: 0, timeout: 5_000 }).toBe(true);
      const sentKill = () => kill.mock.calls.some(([, signal]) => signal === "SIGKILL");
      await vi.advanceTimersByTimeAsync(500 - 1);
      expect(sentKill()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(sentKill()).toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await result).toEqual(
        expect.objectContaining({ message: expect.stringContaining("timed out") }),
      );
    } finally {
      vi.unstubAllEnvs();
      vi.useRealTimers();
      await reap();
    }
  },
);
