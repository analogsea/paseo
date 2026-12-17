import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { ProjectIconSource } from "@getpaseo/protocol/messages";
import type { Command } from "commander";
import type { CommandOptions, OutputSchema, SingleResult } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";
import { requireFeature } from "../git/run.js";

const MAX_ICON_BYTES = 512 * 1024;

interface IconResult {
  projectId: string;
  mode: ProjectIconSource["type"];
}

const schema: OutputSchema<IconResult> = {
  idField: "projectId",
  columns: [
    { header: "PROJECT ID", field: "projectId", width: 20 },
    { header: "ICON", field: "mode", width: 12 },
  ],
};

async function readLocalIcon(path: string): Promise<ProjectIconSource> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size === 0 || info.size > MAX_ICON_BYTES) {
      throw { code: "INVALID_ICON_FILE", message: "Choose a non-empty image file up to 512 KiB" };
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of file.createReadStream({ end: MAX_ICON_BYTES, autoClose: false })) {
      size += chunk.length;
      chunks.push(chunk);
    }
    if (size === 0 || size > MAX_ICON_BYTES) {
      throw { code: "INVALID_ICON_FILE", message: "Choose a non-empty image file up to 512 KiB" };
    }
    return { type: "upload", data: Buffer.concat(chunks, size).toString("base64") };
  } finally {
    await file.close();
  }
}

export async function runIconCommand(
  projectId: string,
  options: CommandOptions & { file?: string; reset?: boolean },
  _command: Command,
): Promise<SingleResult<IconResult>> {
  if ((options.file !== undefined) === Boolean(options.reset) || options.file === "") {
    throw { code: "INVALID_OPTIONS", message: "Choose exactly one of --file and --reset" };
  }
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    // COMPAT(projectCustomIcon): added in v0.2.0, remove gate after 2027-01-20.
    requireFeature(client, "projectCustomIcon");
    const source = options.file
      ? await readLocalIcon(options.file)
      : { type: "automatic" as const };
    await client.setProjectIcon(projectId, source);
    return { type: "single", data: { projectId, mode: source.type }, schema };
  } finally {
    await client.close().catch(() => undefined);
  }
}
