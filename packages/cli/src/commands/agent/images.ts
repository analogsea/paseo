import { createHash, randomUUID } from "node:crypto";
import { link, open, unlink } from "node:fs/promises";
import { dirname, join, posix, win32 } from "node:path";
import { parseLocalImagePath } from "@getpaseo/protocol/path-utils";
import { Command } from "commander";
import { withOutput, type CommandOptions, type OutputSchema } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { fetchOneShotTimelineItems } from "./logs.js";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const RASTER_EXTENSION = /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i;
const INLINE_HEADER = /^data:image\/(?:png|jpeg|gif|webp|bmp|tiff);base64,/i;

type Source =
  | { kind: "workspace"; cwd: string; path: string }
  | { kind: "inline"; data: string }
  | { kind: "provider" };
interface Image {
  id: string;
  messageId: string | null;
  source: Source;
}
type Client = Awaited<ReturnType<typeof connectToDaemon>>;

function resolveImageSource(source: string, cwd: string | null): Source | null {
  const inline = INLINE_HEADER.exec(source);
  if (inline) {
    const data = source.slice(inline[0].length);
    if (data.length > 0 && data.length <= Math.ceil(MAX_IMAGE_BYTES / 3) * 4) {
      return { kind: "inline", data };
    }
    return null;
  }

  return cwd ? resolveWorkspaceImage(source, cwd) : null;
}

function hasControlCharacters(text: string): boolean {
  return [...text].some(
    (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
  );
}

function resolveWorkspaceImage(source: string, cwd: string): Source | null {
  // A Markdown destination is untrusted. The agent's cwd is the sole file-RPC
  // root, and the daemon verifies canonical containment before opening the file.
  if (/^(?!file:)[a-z][\w+.-]*:/i.test(source) && !/^[a-z]:[\\/]/i.test(source)) return null;
  if (/^(?:~|\\\\|\/\/)/.test(source) || hasControlCharacters(source)) return null;
  const parsed = parseLocalImagePath(source);
  if (!parsed || parsed.kind === "unc" || !RASTER_EXTENSION.test(parsed.path)) return null;
  const windows = /^[a-z]:[\\/]/i.test(cwd);
  if ((parsed.kind === "drive" && !windows) || (parsed.kind === "posix" && windows)) return null;
  const path = windows ? win32 : posix;
  if (!path.isAbsolute(cwd) || hasControlCharacters(parsed.path)) return null;
  const relative = path.relative(cwd, path.resolve(cwd, parsed.path));
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return { kind: "workspace", cwd, path: relative };
}

async function listImages(client: Client, agentId: string, cwd: string | null): Promise<Image[]> {
  const items = await fetchOneShotTimelineItems(client, agentId, undefined, undefined);
  const occurrences = new Map<string, number>();
  const images: Image[] = [];
  const providerIds = new Set<string>();
  for (const item of items) {
    if (item.type !== "assistant_message") continue;
    // Provider image outputs use whole Markdown paragraphs. Also accept inline
    // image syntax with the same escaping as the daemon's renderer.
    const markdownImage =
      /(?<![\\!])!\[[^\]\\\r\n]*(?:\\.[^\]\\\r\n]*){0,1024}\]\((?:<([^<>\r\n]+)>|([^)\\\r\n]*(?:\\.[^)\\\r\n]*){0,1024}))\)/g;
    const messageId = item.messageId ?? null;
    for (const image of item.providerImages ?? []) {
      if (providerIds.has(image.id)) continue;
      providerIds.add(image.id);
      images.push({ id: image.id, messageId, source: { kind: "provider" } });
    }
    let messageFingerprint: string | undefined;
    for (const match of item.text.matchAll(markdownImage)) {
      const destination = (match[1] ?? match[2]).replace(/\\([\\)])/g, "$1").trim();
      const source = resolveImageSource(destination, cwd);
      if (!source) continue;
      messageFingerprint ??= createHash("sha256")
        .update(JSON.stringify([agentId, messageId, item.text]))
        .digest("hex");
      const fingerprint = messageFingerprint + "." + match.index;
      const occurrence = occurrences.get(fingerprint) ?? 0;
      occurrences.set(fingerprint, occurrence + 1);
      images.push({ id: fingerprint + "." + occurrence, messageId, source });
    }
  }
  return images;
}

async function readImageBytes(client: Client, agentId: string, image: Image): Promise<Buffer> {
  switch (image.source.kind) {
    case "provider":
      return Buffer.from((await client.readAgentImage(agentId, image.id)).bytes);
    case "inline":
      return decodeInlineImage(image.source.data);
    case "workspace":
      return Buffer.from(
        (await client.readFile(image.source.cwd, image.source.path, undefined, MAX_IMAGE_BYTES))
          .bytes,
      );
  }
}

function decodeInlineImage(data: string): Buffer {
  if (data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new Error("Invalid inline image encoding.");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data) throw new Error("Invalid inline image encoding.");
  return bytes;
}

function rasterMime(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP")
    return "image/webp";
  if (bytes.length >= 14 && bytes.toString("ascii", 0, 2) === "BM") return "image/bmp";
  if (["49492a00", "4d4d002a"].includes(bytes.subarray(0, 4).toString("hex"))) return "image/tiff";
  return undefined;
}

// Publish only a completely written file. Linking refuses an existing destination,
// including a symlink, without an exists-then-write race.
async function saveNewImage(output: string, bytes: Buffer): Promise<void> {
  const staging = join(dirname(output), ".paseo-image-" + randomUUID());
  const file = await open(staging, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
    await link(staging, output);
  } finally {
    await unlink(staging);
  }
}

function schema<T>(idField: (data: T) => string): OutputSchema<T> {
  return { idField, columns: [], renderHuman: (result) => JSON.stringify(result.data, null, 2) };
}

async function withImages<T>(
  target: string,
  options: CommandOptions,
  run: (client: Client, agentId: string, images: Image[]) => Promise<T>,
): Promise<T> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const found = await client.fetchAgent({ agentId: target });
    if (!found) throw { code: "AGENT_NOT_FOUND", message: "No matching agent." };
    const { id, cwd, workspaceId } = found.agent;
    const workspace = workspaceId ? await client.fetchWorkspace(workspaceId) : null;
    const images = await listImages(client, id, workspace?.execution ? null : cwd);
    return await run(client, id, images);
  } finally {
    await client.close().catch(() => undefined);
  }
}

export function createAgentImagesCommand(): Command {
  const group = new Command("images").description(
    "List and download images from assistant messages",
  );
  addJsonAndDaemonHostOptions(
    group
      .command("ls")
      .description("Find protected provider, workspace and inline images in assistant messages")
      .argument("<agent>", "Agent ID, prefix, or full session ID"),
  ).action(
    withOutput((target: string, options: CommandOptions, _command: Command) =>
      withImages(target, options, async (_client, agentId, images) => ({
        type: "single" as const,
        data: {
          agentId,
          images: images.map(({ id, messageId, source }) => ({ id, messageId, kind: source.kind })),
        },
        schema: schema<{ agentId: string }>((data) => data.agentId),
      })),
    ),
  );

  addJsonAndDaemonHostOptions(
    group
      .command("download")
      .description("Save a raster image to a new local file")
      .argument("<agent>", "Agent ID, prefix, or full session ID")
      .argument("<image-id>", "Exact ID from agent images ls")
      .requiredOption("--output <path>", "New local file to create"),
  ).action(
    withOutput((target: string, id: string, options: CommandOptions, _command: Command) =>
      withImages(target, options, async (client, agentId, images) => {
        const image = images.find((entry) => entry.id === id);
        if (!image)
          throw {
            code: "IMAGE_NOT_FOUND",
            message: "Image not found in this chat. Refresh agent images ls.",
          };
        const bytes = await readImageBytes(client, agentId, image);
        const mimeType = rasterMime(bytes);
        if (!mimeType || bytes.length > MAX_IMAGE_BYTES) {
          throw { code: "INVALID_IMAGE", message: "Expected a raster image of at most 20 MiB." };
        }
        const output = options.output;
        if (typeof output !== "string") throw new Error("--output is required.");
        await saveNewImage(output, bytes);
        return {
          type: "single",
          data: { agentId, id, localPath: output, size: bytes.length, mimeType },
          schema: schema<{ id: string }>((data) => data.id),
        };
      }),
    ),
  );
  return group;
}
