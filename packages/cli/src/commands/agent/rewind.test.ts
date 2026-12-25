import { describe, expect, it } from "vitest";
import { assertRemoteRevisionBudget } from "./rewind.js";

const file = (size: number) => ({
  type: "uploaded_file" as const,
  id: "file",
  fileName: "file.bin",
  mimeType: "application/octet-stream",
  size,
  path: "/tmp/file.bin",
});
const MiB = 1024 * 1024;

describe("remote revision budget", () => {
  it("adds images and files together", () => {
    const image = { data: Buffer.alloc(MiB).toString("base64") };
    expect(() => assertRemoteRevisionBudget([image], [file(49 * MiB)])).not.toThrow();
    expect(() => assertRemoteRevisionBudget([image], [file(49 * MiB + 1)])).toThrow();
    expect(() => assertRemoteRevisionBudget([], [file(26 * MiB), file(26 * MiB)])).toThrow();
    const many = Array.from({ length: 101 }, () => file(1));
    expect(() => assertRemoteRevisionBudget([], many)).toThrow();
  });
});
