import { constants } from "node:fs";
import { copyFile, link, mkdtemp, open, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Publish complete bytes through a private sibling on the same filesystem. */
export async function writePrivateFile(
  path: string,
  bytes: string | Uint8Array,
  replace = false,
  requirePrivateMode = false,
) {
  const directory = await mkdtemp(join(dirname(path), ".paseo-write-"));
  const staged = join(directory, "payload");
  try {
    if (requirePrivateMode && ((await stat(directory)).mode & 0o077) !== 0) {
      throw privacyUnsupported();
    }
    const file = await open(staged, "wx", 0o600);
    try {
      if (requirePrivateMode && ((await file.stat()).mode & 0o077) !== 0) {
        throw privacyUnsupported();
      }
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
    if (replace) await rename(staged, path);
    else await publishExclusive(staged, path, requirePrivateMode);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function privacyUnsupported() {
  return {
    code: "REVIEW_DRAFT_PRIVACY_UNSUPPORTED",
    message: "The draft filesystem did not enforce private file permissions",
  };
}

async function publishExclusive(staged: string, path: string, requirePrivateMode: boolean) {
  try {
    await link(staged, path);
  } catch (error) {
    // FAT and some mounted volumes permit exclusive creation without supporting hard links.
    const code = (error as NodeJS.ErrnoException).code;
    if (requirePrivateMode || !["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"].includes(code ?? ""))
      throw error;
    await copyFile(staged, path, constants.COPYFILE_EXCL);
  }
}
