import { trackFixtureGit, waitForGitFixtureSignal } from "../test-utils/git-fixture-processes.js";
import { describe, it, expect, beforeEach, afterEach, afterAll, onTestFinished, vi } from "vitest";
import {
  createWorktree as createWorktreePrimitive,
  deriveWorktreeProjectHash,
  deletePaseoWorktree,
  readWorktreeHead,
  isPaseoOwnedWorktreeCwd,
  listPaseoWorktrees,
  mapWorkspaceCwdToWorktree,
  runWorktreeSetupCommands,
  runWorktreeTeardownCommands,
  slugify,
  WorktreeSetupError,
  type CreateWorktreeOptions,
  type WorktreeConfig,
} from "./worktree";
import { execFileSync } from "child_process";
import { rm } from "node:fs/promises";
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import * as processCommands from "./spawn.js";
import * as gitCommands from "./run-git-command.js";
import { createServer, type AddressInfo, type Socket } from "net";
import { tmpdir } from "os";
import { createRealpathAwarePathMatcher } from "./path";

interface LegacyCreateWorktreeTestOptions {
  branchName: string;
  cwd: string;
  baseBranch: string;
  worktreeSlug: string;

  paseoHome?: string;
}

function createLegacyWorktreeForTest(
  options: CreateWorktreeOptions | LegacyCreateWorktreeTestOptions,
): Promise<WorktreeConfig> {
  if ("source" in options) {
    return createWorktreePrimitive(options);
  }

  return createWorktreePrimitive({
    cwd: options.cwd,
    worktreeSlug: options.worktreeSlug,
    source: {
      kind: "branch-off",
      baseBranch: options.baseBranch,
      branchName: options.branchName,
    },

    paseoHome: options.paseoHome,
  });
}

// A remote that accepts connections and never answers, like a VPN-only host while off the VPN.
async function startSilentRemote() {
  const request = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  let closed = false;
  const connections = new Set<Socket>();
  const server = createServer((socket) => {
    connections.add(socket);
    socket.once("data", () => request.resolve());
    socket.once("close", () => {
      closed = true;
      disconnected.resolve();
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET") throw error;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/repo.git`,
    requested: request.promise,
    disconnected: disconnected.promise,
    isClosed: () => closed,
    close: () => {
      for (const socket of connections) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("paseo worktree manager", () => {
  let tempDir: string;
  let repoDir: string;
  let paseoHome: string;

  let templateRoot: string | null = null;
  let templateRepoDir: string | null = null;

  function getTemplateRepoDir(): string {
    if (templateRepoDir) return templateRepoDir;
    templateRoot = realpathSync(mkdtempSync(join(tmpdir(), "worktree-manager-template-")));
    templateRepoDir = join(templateRoot, "test-repo");
    mkdirSync(templateRepoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: templateRepoDir });
    execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: templateRepoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: templateRepoDir });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: templateRepoDir });
    execFileSync("git", ["config", "gc.auto", "0"], { cwd: templateRepoDir });
    writeFileSync(join(templateRepoDir, "file.txt"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: templateRepoDir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "initial"], {
      cwd: templateRepoDir,
    });
    return templateRepoDir;
  }

  afterAll(async () => {
    if (templateRoot) {
      await rm(templateRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      templateRoot = null;
      templateRepoDir = null;
    }
  });

  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "worktree-manager-test-")));
    repoDir = join(tempDir, "test-repo");
    paseoHome = join(tempDir, "paseo-home");
    cpSync(getTemplateRepoDir(), repoDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function cloneBareRepository(): string {
    const bareRepo = join(tempDir, "bare.git");
    execFileSync("git", ["clone", "--bare", "-q", repoDir, bareRepo]);
    // A bare clone does not copy the checkout's local config; its linked worktrees share this one.
    execFileSync("git", ["--git-dir", bareRepo, "config", "core.autocrlf", "false"]);
    return bareRepo;
  }

  it.each([
    { existing: [], preferred: "main/patch-1", expected: "main-1/patch-1" },
    { existing: ["main-1"], preferred: "main/patch-1", expected: "main-2/patch-1" },
    {
      existing: ["main-1/patch-1"],
      preferred: "main/patch-1",
      expected: "main-1/patch-1-2",
    },
    {
      existing: ["bob/patch-1/child"],
      preferred: "bob/patch-1",
      expected: "bob/patch-1-1",
    },
  ])(
    "checks out a fork when $preferred conflicts with existing branch paths",
    async ({ existing, preferred, expected }) => {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: "pipe" }).trim();
      git("config", "core.autocrlf", "false");
      const baseHead = git("rev-parse", "main");
      for (const branch of existing) git("branch", branch);
      git("checkout", "-b", "fixture-pr");
      writeFileSync(join(repoDir, "file.txt"), "from-pr\n");
      git("add", "file.txt");
      git("-c", "commit.gpgsign=false", "commit", "-m", "fork patch");
      const prHead = git("rev-parse", "HEAD");
      git("checkout", "main");
      const remote = join(tempDir, "origin.git");
      git("clone", "--bare", repoDir, remote);
      git("remote", "add", "origin", remote);
      git(`--git-dir=${remote}`, "update-ref", "refs/pull/1/head", prHead);
      git("pack-refs", "--all");

      const result = await createWorktreePrimitive({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "fork-review",

        source: {
          kind: "checkout-change-request",
          forge: "gitea",
          changeRequestNumber: 1,
          headRef: "patch-1",
          localBranchName: preferred,
          baseRefName: "main",
          checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/pull/1/head" }],
        },
      });

      expect(result.branchName).toBe(expected);
      expect(git("rev-parse", result.branchName)).toBe(prHead);
      expect(readFileSync(join(result.worktreePath, "file.txt"), "utf8")).toBe("from-pr\n");
      for (const branch of ["main", ...existing]) {
        expect(git("rev-parse", branch)).toBe(baseHead);
      }
    },
  );

  it("treats a worktree as paseo-owned even when its .git admin is missing", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "orphan-admin-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "orphan-admin",
      paseoHome,
    });

    // Simulate a previous archive attempt that removed git's admin dir but left
    // the working tree on disk (e.g. because file churn prevented full cleanup).
    rmSync(join(repoDir, ".git", "worktrees", "orphan-admin"), {
      recursive: true,
      force: true,
    });
    expect(existsSync(created.worktreePath)).toBe(true);

    const ownership = await isPaseoOwnedWorktreeCwd(created.worktreePath, { paseoHome });
    expect(ownership).toMatchObject({ allowed: true, worktreePath: created.worktreePath });
    // Windows may report the same root through native 8.3 and JS long spellings.
    const nativeWorktreePath = realpathSync.native(created.worktreePath);
    await expect(
      runWorktreeTeardownCommands({
        worktreePath: created.worktreePath,
        teardownCwd: nativeWorktreePath,
      }),
    ).resolves.toEqual([]);
    await expect(
      isPaseoOwnedWorktreeCwd(join(created.worktreePath, "packages", "app"), { paseoHome }),
    ).resolves.toMatchObject({
      allowed: true,
      worktreePath: created.worktreePath,
    });
  });

  it("keeps only the tail of a failed setup command's multi-megabyte output", async () => {
    const warnings = "npm warn tar TAR_ENTRY_ERROR\n".repeat(150_000);
    const failure = "npm error code ENOSPC\nnpm error no space left on device\n";
    const output = `${warnings}${failure}`;
    writeFileSync(
      join(repoDir, "fail.cjs"),
      `const output = "npm warn tar TAR_ENTRY_ERROR\\n".repeat(150000) + ${JSON.stringify(failure)};
process.stdout.write(output);
process.stderr.write(output);
process.exitCode = 1;`,
    );
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({ worktree: { setup: "node fail.cjs" } }),
    );

    const error = await runWorktreeSetupCommands({
      worktreePath: repoDir,
      branchName: "main",
      runtimeEnv: {
        PASEO_SOURCE_CHECKOUT_PATH: repoDir,
        PASEO_ROOT_PATH: repoDir,
        PASEO_WORKTREE_PATH: repoDir,
        PASEO_BRANCH_NAME: "main",
        PASEO_WORKTREE_PORT: "12345",
      },
      onEvent: () => {},
    }).catch((thrown: unknown) => thrown);

    const limit = 64 * 1024;
    const tail = `...<${output.length - limit} earlier characters omitted>...\n${output.slice(-limit)}`;
    expect(error).toBeInstanceOf(WorktreeSetupError);
    const setupError = error as WorktreeSetupError;
    expect(setupError.message).toBe(`Worktree setup command failed: node fail.cjs\n${tail}`.trim());
    expect(setupError.results).toEqual([
      expect.objectContaining({ exitCode: 1, stdout: tail, stderr: tail }),
    ]);
  });

  it("keeps only the tail of each teardown output stream", async () => {
    const limit = 64 * 1024;
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: `node -e "process.stdout.write('x'.repeat(${2 * limit}) + 'out'); process.stderr.write('y'.repeat(${2 * limit}) + 'err')"`,
        },
      }),
    );

    const [result] = await runWorktreeTeardownCommands({
      worktreePath: repoDir,
      repoRootPath: repoDir,
      branchName: "main",
    });

    const marker = `...<${limit + 3} earlier characters omitted>...\n`;
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: `${marker}${"x".repeat(limit - 3)}out`,
      stderr: `${marker}${"y".repeat(limit - 3)}err`,
    });
  });

  it("stops teardown at its deadline while a plugin hook is pending, without starting the command", async () => {
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: `node -e "require('fs').writeFileSync('ran.txt', 'ran')"`,
          teardownTimeoutMs: 100,
        },
      }),
    );
    let started = false;
    const hook = Promise.withResolvers<void>();
    const spawn = vi.spyOn(processCommands, "spawnProcess");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(controller.abort.bind(controller), ms);
      return controller.signal;
    });
    try {
      let settled = false;
      const teardown = runWorktreeTeardownCommands({
        worktreePath: repoDir,
        repoRootPath: repoDir,
        branchName: "main",
        prepareCommand: async ({ env }) => {
          started = true;
          await hook.promise;
          return { env };
        },
      });
      const markSettled = () => {
        settled = true;
      };
      void teardown.then(markSettled, markSettled);
      await expect
        .poll(() => started, {
          interval: 0,
          timeout: 5_000,
          message: "Teardown prepare hook starts",
        })
        .toBe(true);
      expect(timeout).toHaveBeenCalledWith(100);
      await vi.advanceTimersByTimeAsync(99);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await expect(teardown).rejects.toMatchObject({
        name: "WorktreeTeardownError",
        message: `Worktree teardown command failed: node -e "require('fs').writeFileSync('ran.txt', 'ran')"\nTimed out after 0.1s`,
        results: [],
      });
      hook.resolve();
      await vi.advanceTimersByTimeAsync(300);
      const isTeardown = ([, args]: Parameters<typeof processCommands.spawnProcess>) =>
        args.some((arg) => arg.includes("ran.txt"));
      expect(spawn.mock.calls.some(isTeardown)).toBe(false);
      expect(existsSync(join(repoDir, "ran.txt"))).toBe(false);
    } finally {
      hook.resolve();
      spawn.mockRestore();
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps a deleted worktree separate from the Paseo worktree that holds its daemon home", async () => {
    const outer = await createLegacyWorktreeForTest({
      branchName: "outer-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "outer",
      paseoHome,
    });
    const nestedPaseoHome = join(outer.worktreePath, ".dev-home");
    const inner = await createLegacyWorktreeForTest({
      branchName: "inner-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "inner",
      paseoHome: nestedPaseoHome,
    });
    rmSync(inner.worktreePath, { recursive: true, force: true });
    execFileSync("git", ["worktree", "prune"], { cwd: repoDir });

    await expect(
      isPaseoOwnedWorktreeCwd(inner.worktreePath, { paseoHome: nestedPaseoHome }),
    ).resolves.toMatchObject({ allowed: true, worktreePath: inner.worktreePath });

    await deletePaseoWorktree({
      cwd: repoDir,
      worktreePath: inner.worktreePath,
      paseoHome: nestedPaseoHome,
    });
    expect(existsSync(join(outer.worktreePath, "file.txt"))).toBe(true);
  });

  it("rejects a hand-made directory under a custom worktrees root", async () => {
    const customRoot = join(tempDir, "custom-worktrees");
    const handMade = join(customRoot, "notes", "drafts");
    mkdirSync(handMade, { recursive: true });

    const ownership = await isPaseoOwnedWorktreeCwd(handMade, {
      paseoHome,
      worktreesRoot: customRoot,
    });

    expect(ownership.allowed).toBe(false);
  });

  it("still owns this repository's worktree under a custom root by path shape", async () => {
    const customRoot = join(tempDir, "custom-worktrees");
    const created = await createLegacyWorktreeForTest({
      cwd: repoDir,
      worktreeSlug: "custom-root",
      source: { kind: "branch-off", baseBranch: "main", branchName: "custom-root-branch" },
      paseoHome,
      worktreesRoot: customRoot,
    });
    // Drop the marker so only the path-shape rule can prove ownership.
    rmSync(join(repoDir, ".git", "worktrees", "custom-root", "paseo"), {
      recursive: true,
      force: true,
    });

    await expect(
      isPaseoOwnedWorktreeCwd(created.worktreePath, { paseoHome, worktreesRoot: customRoot }),
    ).resolves.toMatchObject({ allowed: true });
  });

  it("rejects paths that are not under the paseo worktrees root", async () => {
    const outsidePath = join(tempDir, "outside-paseo-home");
    mkdirSync(outsidePath, { recursive: true });

    const ownership = await isPaseoOwnedWorktreeCwd(outsidePath, { paseoHome });

    expect(ownership.allowed).toBe(false);
  });

  it("reports the source checkout root separately from Git's common directory", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "placement-root-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "placement-root",
      paseoHome,
    });

    const ownership = await isPaseoOwnedWorktreeCwd(created.worktreePath, { paseoHome });

    expect(ownership.allowed).toBe(true);
    expect(createRealpathAwarePathMatcher(repoDir)(ownership.repoRoot ?? "")).toBe(true);
    expect(createRealpathAwarePathMatcher(created.worktreePath)(ownership.worktreePath ?? "")).toBe(
      true,
    );
  });

  it("maps only root-contained workspace paths into a replacement worktree", () => {
    const sourceWorktreePath = join(tempDir, "source-worktree");
    const targetWorktreePath = join(tempDir, "target-worktree");
    const nestedWorkspaceCwd = join(sourceWorktreePath, "packages", "app");

    expect(
      mapWorkspaceCwdToWorktree({
        sourceWorktreePath,
        workspaceCwd: sourceWorktreePath,
        targetWorktreePath,
      }),
    ).toBe(targetWorktreePath);
    expect(
      mapWorkspaceCwdToWorktree({
        sourceWorktreePath,
        workspaceCwd: nestedWorkspaceCwd,
        targetWorktreePath,
      }),
    ).toBe(join(targetWorktreePath, "packages", "app"));
    expect(() =>
      mapWorkspaceCwdToWorktree({
        sourceWorktreePath,
        workspaceCwd: join(tempDir, "outside-worktree"),
        targetWorktreePath,
      }),
    ).toThrow("outside its source worktree");
  });

  it.skipIf(process.platform === "win32")(
    "maps a realpath-equivalent source workspace into the matching target subdirectory",
    () => {
      const sourceWorktreePath = join(tempDir, "source-worktree");
      const workspaceCwd = join(sourceWorktreePath, "packages", "app");
      const sourceAlias = join(tempDir, "source-alias");
      const targetWorktreePath = join(tempDir, "target-worktree");
      mkdirSync(workspaceCwd, { recursive: true });
      symlinkSync(sourceWorktreePath, sourceAlias, "dir");

      expect(
        mapWorkspaceCwdToWorktree({
          sourceWorktreePath: sourceAlias,
          workspaceCwd,
          targetWorktreePath,
        }),
      ).toBe(join(targetWorktreePath, "packages", "app"));
    },
  );

  it("rejects the worktrees root itself and the per-repo hash dir", async () => {
    const projectHash = await deriveWorktreeProjectHash(repoDir);
    const worktreesRoot = join(paseoHome, "worktrees");
    const projectHashDir = join(worktreesRoot, projectHash);
    mkdirSync(projectHashDir, { recursive: true });

    await expect(isPaseoOwnedWorktreeCwd(worktreesRoot, { paseoHome })).resolves.toMatchObject({
      allowed: false,
    });
    await expect(isPaseoOwnedWorktreeCwd(projectHashDir, { paseoHome })).resolves.toMatchObject({
      allowed: false,
    });
  });

  it("creates and removes a worktree from a bare repository with no linked checkouts", async () => {
    const bareRepo = cloneBareRepository();

    const created = await createLegacyWorktreeForTest({
      branchName: "from-bare",
      cwd: bareRepo,
      baseBranch: "main",
      worktreeSlug: "from-bare",
      paseoHome,
    });
    expect(readFileSync(join(created.worktreePath, "file.txt"), "utf8")).toBe("hello\n");

    await deletePaseoWorktree({ cwd: bareRepo, worktreePath: created.worktreePath, paseoHome });
    expect(existsSync(created.worktreePath)).toBe(false);
    expect(
      execFileSync("git", ["--git-dir", bareRepo, "worktree", "list", "--porcelain"], {
        encoding: "utf8",
      }),
    ).not.toContain(created.worktreePath);
  });

  it("lists the worktrees of a bare repository that only Paseo checkouts use", async () => {
    const bareRepo = cloneBareRepository();
    const created = await createLegacyWorktreeForTest({
      branchName: "listed",
      cwd: bareRepo,
      baseBranch: "main",
      worktreeSlug: "listed",
      paseoHome,
    });

    const worktrees = await listPaseoWorktrees({ cwd: bareRepo, paseoHome });

    expect(worktrees.map((entry) => [entry.path, entry.branchName])).toEqual([
      [realpathSync.native(created.worktreePath), "listed"],
    ]);
  });

  it.each([false, true])(
    "archives a worktree with an initialized submodule (dirty: %s)",
    async (dirty) => {
      const submoduleRepo = join(tempDir, "submodule-source");
      execFileSync("git", ["clone", "--local", repoDir, submoduleRepo], {
        stdio: "pipe",
      });
      execFileSync(
        "git",
        ["-c", "protocol.file.allow=always", "submodule", "add", submoduleRepo, "submodule"],
        {
          cwd: repoDir,
          stdio: "pipe",
        },
      );
      execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "Add submodule"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      const { worktreePath } = await createLegacyWorktreeForTest({
        branchName: "with-submodule",
        cwd: repoDir,
        baseBranch: "main",
        worktreeSlug: "with-submodule",
        paseoHome,
      });
      execFileSync("git", ["-c", "protocol.file.allow=always", "submodule", "update", "--init"], {
        cwd: worktreePath,
        stdio: "pipe",
      });

      const remove = () =>
        deletePaseoWorktree({
          cwd: repoDir,
          worktreePath,
          paseoHome,
          force: false,
        });
      if (dirty) {
        const untracked = join(worktreePath, "submodule", "keep.txt");
        writeFileSync(untracked, "keep");
        await expect(remove()).rejects.toThrow("The worktree has uncommitted changes.");
        expect(readFileSync(untracked, "utf8")).toBe("keep");
      } else {
        await remove();
        expect(existsSync(worktreePath)).toBe(false);
      }
    },
  );

  describe("non-force worktree removal retry", () => {
    let worktreePath: string;
    let removeAttempts: string[][];

    beforeEach(async () => {
      ({ worktreePath } = await createLegacyWorktreeForTest({
        branchName: "clean-removal",
        cwd: repoDir,
        baseBranch: "main",
        worktreeSlug: "clean-removal",
        paseoHome,
      }));
      removeAttempts = [];
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    function remove() {
      return deletePaseoWorktree({ cwd: repoDir, worktreePath, paseoHome, force: false });
    }

    function injectDirtyRemoveError(
      options: {
        fail?: (attempt: number) => boolean;
        beforeAttempt?: (attempt: number) => void;
      } = {},
    ) {
      const run = gitCommands.runGitCommand;
      vi.spyOn(gitCommands, "runGitCommand").mockImplementation(async (args, runOptions) => {
        if (args.includes("worktree") && args.includes("remove") && args.includes(worktreePath)) {
          removeAttempts.push(args);
          options.beforeAttempt?.(removeAttempts.length);
          if (options.fail?.(removeAttempts.length) ?? removeAttempts.length === 1) {
            throw new Error(
              `Git command failed: git ${args.join(" ")} (exit code: 128, signal: none)\nfatal: '${worktreePath}' contains modified or untracked files, use --force to delete it`,
            );
          }
        }
        return run(args, runOptions);
      });
    }

    function readStatus() {
      return execFileSync(
        "git",
        ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
        { cwd: worktreePath, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
      );
    }

    function injectDirtyStatusOnce() {
      const run = gitCommands.runGitCommand;
      let injected = false;
      const fakeStatus = vi.fn(() => " M file.txt\n");
      vi.spyOn(gitCommands, "runGitCommand").mockImplementation(async (args, options) => {
        const result = await run(args, options);
        if (!injected && args[0] === "status" && options.cwd === worktreePath) {
          injected = true;
          return { ...result, stdout: fakeStatus() };
        }
        return result;
      });
      return fakeStatus;
    }

    it("removes the original checkout after a transient preflight dirty result", async () => {
      const fakeStatus = injectDirtyStatusOnce();

      await remove();

      expect(fakeStatus).toHaveBeenCalledOnce();
      expect(existsSync(worktreePath)).toBe(false);
    });

    it("retries a transient native dirty rejection with the same non-force command", async () => {
      injectDirtyRemoveError();

      await remove();

      const command = [
        "-c",
        "status.showUntrackedFiles=all",
        "worktree",
        "remove",
        "--",
        worktreePath,
      ];
      expect(removeAttempts).toEqual([command, command]);
      expect(existsSync(worktreePath)).toBe(false);
    });

    it("keeps the checkout when the native dirty rejection persists", async () => {
      injectDirtyRemoveError({ fail: () => true });

      await expect(remove()).rejects.toThrow("contains modified or untracked files");

      const command = [
        "-c",
        "status.showUntrackedFiles=all",
        "worktree",
        "remove",
        "--",
        worktreePath,
      ];
      expect(removeAttempts).toEqual([command, command]);
      expect(readStatus()).toBe("");
    });

    it("preserves genuinely untracked data found during preflight", async () => {
      injectDirtyRemoveError({ fail: () => false });
      const added = join(worktreePath, "keep.txt");
      writeFileSync(added, "keep");

      await expect(remove()).rejects.toThrow("The worktree has uncommitted changes.");

      expect(removeAttempts).toEqual([]);
      expect(readStatus()).toBe("?? keep.txt\n");
      expect(readFileSync(added, "utf8")).toBe("keep");
    });

    it("does not retry when the checkout becomes dirty before confirmation", async () => {
      const added = join(worktreePath, "keep.txt");
      injectDirtyRemoveError({ beforeAttempt: () => writeFileSync(added, "keep") });

      await expect(remove()).rejects.toThrow("contains modified or untracked files");

      expect(removeAttempts).toHaveLength(1);
      expect(readStatus()).toBe("?? keep.txt\n");
      expect(readFileSync(added, "utf8")).toBe("keep");
    });

    it("leaves dirty files that appear during the native retry", async () => {
      const added = join(worktreePath, "keep.txt");
      injectDirtyRemoveError({
        beforeAttempt: (attempt) => {
          if (attempt === 2) writeFileSync(added, "keep");
        },
      });

      await expect(remove()).rejects.toThrow("contains modified or untracked files");

      expect(removeAttempts).toHaveLength(2);
      expect(readStatus()).toBe("?? keep.txt\n");
      expect(readFileSync(added, "utf8")).toBe("keep");
    });

    it("does not retry a clean checkout whose HEAD changed", async () => {
      const originalHead = await readWorktreeHead(worktreePath);
      injectDirtyRemoveError({
        beforeAttempt: () => {
          execFileSync("git", ["commit", "--allow-empty", "-m", "new HEAD"], { cwd: worktreePath });
        },
      });

      await expect(remove()).rejects.toThrow("contains modified or untracked files");

      expect(removeAttempts).toHaveLength(1);
      expect(readStatus()).toBe("");
      expect(await readWorktreeHead(worktreePath)).not.toBe(originalHead);
    });

    it("does not retry against a replacement checkout at the same path", async () => {
      const moved = join(tempDir, "moved-worktree");
      injectDirtyRemoveError({
        beforeAttempt: () => {
          renameSync(worktreePath, moved);
          cpSync(moved, worktreePath, { recursive: true });
        },
      });

      await expect(remove()).rejects.toThrow("contains modified or untracked files");

      expect(removeAttempts).toHaveLength(1);
      expect(existsSync(worktreePath)).toBe(true);
      expect(existsSync(moved)).toBe(true);
    });
  });

  it("deletes a worktree whose .git admin dir has already been removed", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "orphan-delete-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "orphan-delete",
      paseoHome,
    });

    rmSync(join(repoDir, ".git", "worktrees", "orphan-delete"), {
      recursive: true,
      force: true,
    });
    expect(existsSync(created.worktreePath)).toBe(true);

    await deletePaseoWorktree({
      cwd: repoDir,
      worktreePath: created.worktreePath,
      paseoHome,
    });

    expect(existsSync(created.worktreePath)).toBe(false);
  });

  it("does not read a parent repository's HEAD when the worktree has no .git", async () => {
    const directory = join(repoDir, "missing-worktree");
    mkdirSync(directory);
    await expect(readWorktreeHead(directory)).resolves.toBeNull();
  });

  it("keeps a worktree when writing its retention ref fails", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "ref-write-failure",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "ref-write-failure",
      paseoHome,
    });
    mkdirSync(join(repoDir, ".git", "refs", "paseo"), { recursive: true });
    writeFileSync(join(repoDir, ".git", "refs", "paseo", "kept-commits"), "blocked\n");

    await expect(
      deletePaseoWorktree({ cwd: repoDir, worktreePath: created.worktreePath, paseoHome }),
    ).rejects.toThrow();
    expect(existsSync(created.worktreePath)).toBe(true);
  });

  it("deletes a worktree when Git reports its source through native and long path spellings", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "identity-delete",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "identity-delete",
      paseoHome,
    });
    await deletePaseoWorktree({
      cwd: realpathSync.native(repoDir),
      worktreePath: created.worktreePath,
      paseoHome,
    });
    expect(existsSync(created.worktreePath)).toBe(false);
  });

  it("is idempotent: deleting an already-absent worktree succeeds", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "idempotent-delete-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "idempotent-delete",
      paseoHome,
    });

    await deletePaseoWorktree({
      cwd: repoDir,
      worktreePath: created.worktreePath,
      paseoHome,
    });
    expect(existsSync(created.worktreePath)).toBe(false);

    // Second call — nothing left on disk and no admin entry — must not throw.
    await expect(
      deletePaseoWorktree({ cwd: repoDir, worktreePath: created.worktreePath, paseoHome }),
    ).resolves.toBeUndefined();
  });

  it("deletes a worktree when the parent repo root is not available", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "no-cwd-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "no-cwd",
      paseoHome,
    });

    const ownership = await isPaseoOwnedWorktreeCwd(created.worktreePath, { paseoHome });
    expect(ownership.allowed).toBe(true);
    expect(ownership.worktreeRoot).toBeTruthy();

    // Simulate the handler path when git has forgotten about the worktree:
    // caller forwards the path-derived worktreesRoot from the ownership check.
    await deletePaseoWorktree({
      cwd: null,
      worktreePath: created.worktreePath,
      worktreesRoot: ownership.worktreeRoot,
      paseoHome,
    });

    expect(existsSync(created.worktreePath)).toBe(false);
  });

  describe("branch-off from a remote-tracking base", () => {
    function git(args: string[], cwd: string): string {
      return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
        cwd,
        encoding: "utf8",
      }).trim();
    }

    // The repo caches <remote>/main at "initial" while the remote itself moves one commit ahead,
    // as when nothing has fetched since someone else pushed.
    function pushPastCachedRemoteRef(remoteName: string): string {
      const remoteDir = join(tempDir, "remote.git");
      git(["clone", "--bare", "-q", repoDir, remoteDir], tempDir);
      git(["remote", "add", remoteName, remoteDir], repoDir);
      git(["fetch", "-q", remoteName], repoDir);

      const pusherDir = join(tempDir, "pusher");
      git(["clone", "-q", remoteDir, pusherDir], tempDir);
      git(["config", "user.email", "test@test.com"], pusherDir);
      git(["config", "user.name", "Test"], pusherDir);
      writeFileSync(join(pusherDir, "file.txt"), "pushed after the last fetch\n");
      git(["commit", "-q", "-am", "remote ahead"], pusherDir);
      git(["push", "-q", "origin", "HEAD:main"], pusherDir);
      return git(["rev-parse", "HEAD"], pusherDir);
    }

    it("starts the new branch at the remote tip, not the cached origin/main", async () => {
      const remoteTip = pushPastCachedRemoteRef("origin");
      const fetchRefspecs = git(["config", "--get-all", "remote.origin.fetch"], repoDir);

      const created = await createLegacyWorktreeForTest({
        branchName: "from-remote-tip",
        cwd: repoDir,
        baseBranch: "origin/main",
        worktreeSlug: "from-remote-tip",
        paseoHome,
      });

      expect(git(["rev-parse", "HEAD"], created.worktreePath)).toBe(remoteTip);
      expect(git(["config", "--get-all", "remote.origin.fetch"], repoDir)).toBe(fetchRefspecs);
    });

    it("refreshes a base on a remote other than origin", async () => {
      const remoteTip = pushPastCachedRemoteRef("team/upstream");

      const created = await createLegacyWorktreeForTest({
        branchName: "from-upstream-tip",
        cwd: repoDir,
        baseBranch: "refs/remotes/team/upstream/main",
        worktreeSlug: "from-upstream-tip",
        paseoHome,
      });

      expect(git(["rev-parse", "HEAD"], created.worktreePath)).toBe(remoteTip);
    });

    it("branches from the cached ref when the remote is unreachable", async () => {
      pushPastCachedRemoteRef("origin");
      const cachedTip = git(["rev-parse", "refs/remotes/origin/main"], repoDir);
      git(["remote", "set-url", "origin", join(tempDir, "missing.git")], repoDir);

      const created = await createLegacyWorktreeForTest({
        branchName: "from-cached-ref",
        cwd: repoDir,
        baseBranch: "origin/main",
        worktreeSlug: "from-cached-ref",
        paseoHome,
      });

      expect(git(["rev-parse", "HEAD"], created.worktreePath)).toBe(cachedTip);
    });

    it("branches from the cached ref when the remote accepts but never answers", async () => {
      pushPastCachedRemoteRef("origin");
      const cachedTip = git(["rev-parse", "refs/remotes/origin/main"], repoDir);
      const silentRemote = await startSilentRemote();
      const reap = trackFixtureGit("fetch");
      let closing: Promise<void> | undefined;
      let completed: Promise<unknown> | undefined;
      async function closeRemote() {
        try {
          await silentRemote.close();
          await reap();
          if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(20_000);
          if (completed)
            await waitForGitFixtureSignal(completed, "Git operation settles during cleanup");
        } finally {
          vi.restoreAllMocks();
          vi.useRealTimers();
        }
      }
      const cleanup = () => (closing ??= closeRemote());
      onTestFinished(cleanup);
      try {
        git(["remote", "set-url", "origin", silentRemote.url], repoDir);
        const refreshTimeoutMs = 1_000;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        const timer = vi.spyOn(globalThis, "setTimeout");
        const creating = createLegacyWorktreeForTest({
          cwd: repoDir,
          worktreeSlug: "from-silent-remote",
          source: {
            kind: "branch-off",
            baseBranch: "origin/main",
            branchName: "from-silent-remote",
          },
          paseoHome,
          remoteBaseRefreshTimeoutMs: refreshTimeoutMs,
        });
        completed = creating.then(Boolean, Boolean);
        await waitForGitFixtureSignal(silentRemote.requested, "Git requests the silent remote");
        expect(timer).toHaveBeenCalledWith(expect.any(Function), refreshTimeoutMs);
        await vi.advanceTimersByTimeAsync(refreshTimeoutMs - 1);
        expect(silentRemote.isClosed()).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await waitForGitFixtureSignal(
          silentRemote.disconnected,
          "Git disconnects from the silent remote",
        );
        await vi.advanceTimersByTimeAsync(5_000);
        await waitForGitFixtureSignal(completed, "Git operation completes after the deadline");
        const created = await creating;
        expect(git(["rev-parse", "HEAD"], created.worktreePath)).toBe(cachedTip);
      } finally {
        await cleanup();
      }
    }, 20_000);
  });
});

describe("slugify", () => {
  function expectValidHostnameLabel(label: string): void {
    expect(label.length).toBeGreaterThan(0);
    expect(label.length).toBeLessThanOrEqual(63);
    expect(label).toMatch(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
  }

  it("converts to lowercase kebab-case", () => {
    expect(slugify("Hello World")).toBe("hello-world");
    expect(slugify("FOO_BAR")).toBe("foo-bar");
    expect(slugify("My GREAT App")).toBe("my-great-app");
  });

  it("replaces dots with hyphens", () => {
    expect(slugify("my.app")).toBe("my-app");
    expect(slugify("v1.2.3")).toBe("v1-2-3");
  });

  it("collapses multiple consecutive spaces to one hyphen", () => {
    expect(slugify("feature   cool    stuff")).toBe("feature-cool-stuff");
  });

  it("replaces slashes with hyphens", () => {
    expect(slugify("feature/cool stuff")).toBe("feature-cool-stuff");
    expect(slugify("owner/repo")).toBe("owner-repo");
  });

  it("strips unsupported unicode characters", () => {
    expect(slugify("café")).toBe("caf");
    expect(slugify("日本語")).toBe("");
  });

  it("removes leading and trailing punctuation", () => {
    expect(slugify("-foo-")).toBe("foo");
    expect(slugify("__bar__")).toBe("bar");
    expect(slugify(".baz.")).toBe("baz");
  });

  it("truncates long strings at word boundary", () => {
    const longInput =
      "https-stackoverflow-com-questions-68349031-only-run-actions-on-non-draft-pull-request";
    const result = slugify(longInput);
    expect(result.length).toBeLessThanOrEqual(50);
    expectValidHostnameLabel(result);
    expect(result).toBe("https-stackoverflow-com-questions-68349031-only");
  });

  it("truncates without trailing hyphen when no word boundary", () => {
    const longInput = "a".repeat(60);
    const result = slugify(longInput);
    expect(result.length).toBe(50);
    expect(result.endsWith("-")).toBe(false);
    expectValidHostnameLabel(result);
  });

  it("keeps very long names within the hostname label length limit", () => {
    const result = slugify("Beta Build ".repeat(12));

    expect(result.length).toBeLessThanOrEqual(63);
    expectValidHostnameLabel(result);
  });

  it("returns empty when names collapse to empty", () => {
    expect(slugify("---")).toBe("");
    expect(slugify("***")).toBe("");
    expect(slugify("日本語")).toBe("");
  });

  it("is idempotent for representative inputs", () => {
    const inputs = [
      "my.app",
      "feature/cool stuff",
      "  Café Launch  ",
      "__bar__",
      "Beta Build ".repeat(12),
      "release***candidate",
    ];

    for (const input of inputs) {
      const slug = slugify(input);
      expect(slugify(slug)).toBe(slug);
    }
  });
});
