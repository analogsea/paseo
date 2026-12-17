import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { writePrivateFile } from "./private-file.js";

vi.mock(import("node:fs/promises"), async (importOriginal) => ({
  ...(await importOriginal()),
  link: vi
    .fn()
    .mockRejectedValue(Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" })),
}));

it("downloads to a filesystem without hard links and refuses to replace an existing copy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cli-file-copy-"));
  const file = join(directory, "output");
  try {
    await writePrivateFile(file, "first");
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    await expect(writePrivateFile(file, "second")).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(file, "utf8")).toBe("first");
    const draft = join(directory, "draft");
    await expect(writePrivateFile(draft, "private", false, true)).rejects.toMatchObject({
      code: "ENOTSUP",
    });
    await expect(stat(draft)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
