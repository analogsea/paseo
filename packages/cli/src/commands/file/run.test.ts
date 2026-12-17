import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { connectToDaemon } from "../../utils/client.js";
import { runFileCommand } from "./run.js";
import { createFileCommand } from "./index.js";

const options = {
  cwd: "/remote",
  daemonTarget: { kind: "endpoint", endpoint: "ws://host" },
} as Parameters<typeof runFileCommand>[2];
function fixture(extra = {}) {
  const client = { close: vi.fn().mockResolvedValue(undefined), ...extra };
  return {
    client,
    connect: vi.fn().mockResolvedValue(client) as unknown as typeof connectToDaemon,
  };
}
describe("host files", () => {
  it("exposes direct destructive operations without confirmation flags", () => {
    const command = createFileCommand();
    for (const name of ["rm", "write"]) {
      const child = command.commands.find((c) => c.name() === name)!;
      expect(child.options.some((o) => ["--force", "--yes"].includes(o.long!))).toBe(false);
    }
    expect(command.commands.map((c) => c.name())).toContain("download");
  });
  it("uses host cwd, reports unsuccessful mutations and closes", async () => {
    const f = fixture({
      deleteFileEntry: vi.fn().mockResolvedValue({ success: false, error: "denied" }),
    });
    await expect(runFileCommand("rm", ["a"], options, f.connect)).rejects.toMatchObject({
      code: "FILE_OPERATION_FAILED",
    });
    expect(f.client.deleteFileEntry).toHaveBeenCalledWith({ cwd: "/remote", path: "a" });
    expect(f.client.close).toHaveBeenCalledOnce();
  });
  it("resolves workspace IDs on the selected daemon", async () => {
    const f = fixture({
      fetchWorkspaces: vi
        .fn()
        .mockResolvedValue({ entries: [{ id: "w", workspaceDirectory: "/remote/workspace" }] }),
      listDirectory: vi.fn().mockResolvedValue({ entries: [] }),
    });
    await runFileCommand("ls", [], { ...options, cwd: undefined, workspace: "w" }, f.connect);
    expect(f.client.listDirectory).toHaveBeenCalledWith("/remote/workspace", "");
    expect(f.connect).toHaveBeenCalledWith({ target: options.daemonTarget });
  });
  it("never reads a controller directory for a remote-executor workspace", async () => {
    const f = fixture({
      fetchWorkspaces: vi.fn().mockResolvedValue({
        entries: [{ id: "w", workspaceDirectory: "/remote", execution: { targetId: "executor" } }],
      }),
      readFile: vi.fn(),
    });
    await expect(
      runFileCommand("cat", ["a"], { ...options, workspace: "w", cwd: undefined }, f.connect),
    ).rejects.toMatchObject({ code: "REMOTE_WORKSPACE_UNSUPPORTED" });
    expect(f.client.readFile).not.toHaveBeenCalled();
  });

  it("uses the caller revision without reading a newer file", async () => {
    const f = fixture({
      getLastServerInfoMessage: () => ({ features: { fileByteWrites: true } }),
      readFile: vi.fn(),
      writeFile: vi.fn().mockResolvedValue({ status: "conflict" }),
    });
    const dir = await mkdtemp(join(tmpdir(), "cli-file-edit-"));
    try {
      const input = join(dir, "input");
      await writeFile(input, "caller content");
      await expect(
        runFileCommand(
          "write",
          ["a"],
          { ...options, input, expectedRevision: "earlier" },
          f.connect,
        ),
      ).rejects.toMatchObject({ code: "FILE_CONFLICT" });
      expect(f.client.readFile).not.toHaveBeenCalled();
      expect(f.client.writeFile).toHaveBeenCalledWith(
        expect.objectContaining({ expectedRevision: "earlier" }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns a change delivered during subscription setup and releases its subscription", async () => {
    const initial = { status: "missing", cwd: "/remote", path: "a" };
    const next = { status: "ready", cwd: "/remote", path: "a", revision: "new" };
    const unsubscribe = vi.fn().mockResolvedValue(undefined);
    const f = fixture({
      getLastServerInfoMessage: () => ({ features: { workspaceFileEditing: true } }),
      subscribeFile: vi.fn(async (_input, onUpdate) => {
        onUpdate(next);
        return { initial, unsubscribe };
      }),
    });
    const result = await runFileCommand("watch", ["a"], options, f.connect);
    expect(result.data).toMatchObject({ status: "ready", revision: "new" });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(f.client.close).toHaveBeenCalledOnce();
  });

  it("rejects remote operations without an explicit root", async () => {
    const f = fixture();
    await expect(
      runFileCommand("ls", [], { ...options, cwd: undefined }, f.connect),
    ).rejects.toMatchObject({ code: "MISSING_TARGET" });
  });
  it("preserves bytes, detects write conflicts and never overwrites local downloads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cli-file-unit-"));
    try {
      const bytes = Buffer.from([0, 1, 2]);
      const input = join(dir, "input");
      await writeFile(input, bytes);
      const f = fixture({
        getLastServerInfoMessage: () => ({ features: { fileByteWrites: true } }),
        readFile: vi.fn().mockResolvedValue({
          bytes,
          modifiedAt: "m",
          revision: "r",
          size: bytes.length,
          path: "a",
          kind: "binary",
          mime: "application/octet-stream",
        }),
        writeFile: vi.fn().mockResolvedValue({ status: "conflict", version: {} }),
      });
      const cat = await runFileCommand("cat", ["a"], options, f.connect);
      expect(cat.data.content).toBe(bytes.toString("base64"));
      expect(() => cat.schema.renderHuman!(cat, {} as never)).toThrow();
      await expect(
        runFileCommand("write", ["a"], { ...options, input }, f.connect),
      ).rejects.toMatchObject({ code: "FILE_CONFLICT" });
      expect(f.client.writeFile).toHaveBeenCalledWith(
        expect.objectContaining({
          content: bytes.toString("base64"),
          contentEncoding: "base64",
          expectedModifiedAt: "m",
          expectedRevision: "r",
        }),
      );
      const output = join(dir, "output");
      await runFileCommand("download", ["a", output], options, f.connect);
      expect(f.client.readFile).toHaveBeenLastCalledWith("/remote", "a");
      expect(await readFile(output)).toEqual(bytes);
      if (process.platform !== "win32") expect((await stat(output)).mode & 0o777).toBe(0o600);
      f.client.readFile.mockResolvedValueOnce({ bytes: Buffer.alloc(0), size: 3 });
      const incomplete = join(dir, "incomplete");
      await expect(
        runFileCommand("download", ["a", incomplete], options, f.connect),
      ).rejects.toMatchObject({ code: "FILE_OPERATION_FAILED" });
      await expect(stat(incomplete)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        runFileCommand("download", ["a", output], options, f.connect),
      ).rejects.toMatchObject({ code: "EEXIST" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
