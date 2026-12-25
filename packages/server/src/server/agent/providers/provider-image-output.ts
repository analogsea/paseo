import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { constants, type Stats } from "node:fs";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import { parseLocalImagePath } from "@getpaseo/protocol/path-utils";
import {
  MAX_PROVIDER_IMAGE_DOWNLOAD_BYTES,
  PROVIDER_IMAGE_PLACEHOLDER,
  type ProviderImageReference,
} from "@getpaseo/protocol/provider-images";
import { readImageDimensions, sniffRasterMimeType } from "../image-dimensions.js";

import { PROTECTED_PROVIDER_IMAGE_DIR } from "../../daemon-state-guard.js";
import { resolvePaseoHome } from "../../paseo-home.js";
import type { AgentTimelineItem } from "../agent-sdk-types.js";

export interface ProviderImageOutput {
  path?: string | null;
  url?: string | null;
  data?: string | null;
  mimeType?: string | null;
  altText?: string | null;
  /**
   * The file the provider read `data` from. Provider copies can be downscaled or re-encoded, so
   * materialization snapshots this file instead while it still holds the image the provider read.
   */
  originalPath?: string | null;
  /** When the provider read `originalPath`. A file modified after it is skipped. Omit when live. */
  observedAt?: Date | null;
}

interface MaterializeProviderImageInput {
  data: string;
  mimeType: string | null;
  originalPath?: string | null;
  observedAt?: Date | null;
}

export interface MaterializedProviderImage {
  path: string;
}

const PROVIDER_IMAGE_ATTACHMENT_DIR = "paseo-attachments";
const PRIVATE_ATTACHMENT_DIR_MODE = 0o700;
const MATERIALIZED_IMAGE_FILE_MODE = 0o600;

const attachmentDirectories = new Map<string, Promise<string>>();
const pendingWrites = new Map<string, Promise<MaterializedProviderImage>>();

function getMaterializedImageAttachmentDir(dir: string): Promise<string> {
  const existing = attachmentDirectories.get(dir);
  if (existing) return existing;
  const pending = createAttachmentDirectory(dir).catch((error) => {
    attachmentDirectories.delete(dir);
    throw error;
  });
  attachmentDirectories.set(dir, pending);
  return pending;
}

async function createAttachmentDirectory(dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true, mode: PRIVATE_ATTACHMENT_DIR_MODE });
  return dir;
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

const ORIGINAL_IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
};

function getImageExtension(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/bmp":
      return "bmp";
    case "image/tiff":
      return "tiff";
    default:
      return "bin";
  }
}

// 128 MiB admits the measured 64 MiB fixture with headroom while bounding disk
// and decoding per image. This is materialization admission, not a wire schema limit.
export const MAX_PROVIDER_IMAGE_BYTES = 128 * 1024 * 1024;
const BASE64_CHUNK_CHARACTERS = 1024 * 1024; // Multiple of four; decode units stay aligned.
const DECODE_SLICE_MS = 10;
export function createProviderImageMaterializer({
  now = () => performance.now(),
  yieldToEventLoop = setImmediate,
}: {
  now?: () => number;
  yieldToEventLoop?: () => Promise<void>;
} = {}): (image: MaterializeProviderImageInput) => Promise<MaterializedProviderImage> {
  let decodeBudgetMs = DECODE_SLICE_MS;
  let pendingDecodeYield: Promise<void> | undefined;

  async function refillDecodeBudget(): Promise<void> {
    await yieldToEventLoop();
    decodeBudgetMs = DECODE_SLICE_MS;
    pendingDecodeYield = undefined;
  }

  async function* decodeImage(data: string): AsyncGenerator<Buffer> {
    let carry = "";
    let decodedBytes = 0;
    for (let offset = 0; offset < data.length; offset += BASE64_CHUNK_CHARACTERS) {
      let pause = pendingDecodeYield;
      while (pause) {
        await pause;
        pause = pendingDecodeYield;
      }
      // Charge synchronous work across decoders. File I/O and idle time leave the budget intact.
      const startedAt = now();
      // Buffer.from ignores non-base64 characters. Carry incomplete quartets so
      // line-wrapped payloads decode identically across chunk boundaries.
      const chunk =
        carry +
        data.slice(offset, offset + BASE64_CHUNK_CHARACTERS).replace(/[^A-Za-z0-9+/_=-]/g, "");
      const finalChunk = offset + BASE64_CHUNK_CHARACTERS >= data.length || chunk.includes("=");
      const end = finalChunk ? chunk.length : chunk.length - (chunk.length % 4);
      const bytes = Buffer.from(chunk.slice(0, end), "base64");
      decodeBudgetMs -= now() - startedAt;
      if (decodeBudgetMs <= 0) pendingDecodeYield = refillDecodeBudget();
      carry = chunk.slice(end);
      decodedBytes += bytes.length;
      if (decodedBytes > MAX_PROVIDER_IMAGE_BYTES)
        throw new Error("Image attachment exceeds size limit");
      yield bytes;
      if (finalChunk) break;
    }
  }

  return async (image) => {
    if (image.originalPath) {
      const snapshot = await snapshotOriginalImage({
        originalPath: image.originalPath,
        observedAt: image.observedAt ?? null,
      });
      if (snapshot) return snapshot;
    }
    const maxEncodedCharacters = Math.ceil(MAX_PROVIDER_IMAGE_BYTES / 3) * 4;
    // Check length before inspecting/copying the payload, including a bounded data URI header.
    if (image.data.length > maxEncodedCharacters + 256) {
      throw new Error(`Image attachment exceeds ${MAX_PROVIDER_IMAGE_BYTES} bytes`);
    }
    let data = image.data;
    let mimeType = image.mimeType ?? "image/png";
    if (data.startsWith("data:")) {
      const separator = data.indexOf(";base64,");
      if (separator >= 0 && separator < 256) {
        mimeType = data.slice(5, separator);
        data = data.slice(separator + 8);
      }
    }
    if (data.length > maxEncodedCharacters) {
      throw new Error(`Image attachment exceeds ${MAX_PROVIDER_IMAGE_BYTES} bytes`);
    }
    const hash = createHash("sha256");
    for await (const bytes of decodeImage(data)) hash.update(bytes);
    const fileName = `${hash.digest("hex")}.${getImageExtension(mimeType)}`;
    // Decode again only for a new hash. This bounds retained memory to one chunk
    // and performs no writes at all for repeated content, including history replay.
    return await writeAttachment({
      fileName,
      write: async (file) => {
        for await (const bytes of decodeImage(data)) await file.writeFile(bytes);
      },
    });
  };
}

export const materializeProviderImage = createProviderImageMaterializer();

// Copies the original into the attachments dir under its content hash, so a later overwrite of
// the original cannot change an image already in a thread. Returns null whenever the original is
// unusable; the caller then falls back to the provider's copy.
async function snapshotOriginalImage({
  originalPath,
  observedAt,
}: {
  originalPath: string;
  observedAt: Date | null;
}): Promise<MaterializedProviderImage | null> {
  const mimeType = ORIGINAL_IMAGE_MIME_TYPES[path.extname(originalPath).toLowerCase()];
  if (!mimeType || !path.isAbsolute(originalPath)) return null;
  try {
    // Stat before opening: opening a FIFO for reading blocks until a writer appears.
    const stats = await fs.stat(originalPath);
    if (!stats.isFile() || stats.size > MAX_PROVIDER_IMAGE_BYTES) return null;
    if (observedAt && stats.mtimeMs > observedAt.getTime()) return null;
    const source = await fs.open(originalPath, "r");
    try {
      const digest = await hashFile(source);
      const hashed = await source.stat();
      if (hashed.mtimeMs !== stats.mtimeMs || hashed.size !== stats.size) return null;
      return await writeAttachment({
        fileName: `${digest}.${getImageExtension(mimeType)}`,
        // Copy for a new hash only, and keep the copy only if the bytes did not change underneath.
        write: async (file) => {
          const copyHash = createHash("sha256");
          for await (const bytes of readFileChunks(source)) {
            copyHash.update(bytes);
            await file.writeFile(bytes);
          }
          if (copyHash.digest("hex") !== digest) throw new Error("Original image changed");
        },
      });
    } finally {
      await source.close();
    }
  } catch {
    return null;
  }
}

async function hashFile(file: fs.FileHandle): Promise<string> {
  const hash = createHash("sha256");
  for await (const bytes of readFileChunks(file)) hash.update(bytes);
  return hash.digest("hex");
}

async function* readFileChunks(file: fs.FileHandle): AsyncGenerator<Buffer> {
  const buffer = Buffer.alloc(BASE64_CHUNK_CHARACTERS);
  let position = 0;
  for (;;) {
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) return;
    position += bytesRead;
    if (position > MAX_PROVIDER_IMAGE_BYTES) throw new Error("Image attachment exceeds size limit");
    yield Buffer.from(buffer.subarray(0, bytesRead));
    await setImmediate();
  }
}

// Writes an attachment named by its content hash unless it already exists. A `write` that throws
// discards the staged bytes.
async function writeAttachment({
  fileName,
  write,
  directoryName = PROVIDER_IMAGE_ATTACHMENT_DIR,
}: {
  fileName: string;
  write: (file: fs.FileHandle) => Promise<void>;
  directoryName?: string;
}): Promise<MaterializedProviderImage> {
  const dir = path.join(resolvePaseoHome(), directoryName);
  const directory = getMaterializedImageAttachmentDir(dir);
  await directory;
  try {
    return await materializeInDirectory(dir, fileName, write);
  } catch (error) {
    if (!isMissingPath(error)) throw error;
    // Other requests may have already replaced the directory after the same deletion.
    if (attachmentDirectories.get(dir) === directory) {
      attachmentDirectories.delete(dir);
    }
    const replacement = await getMaterializedImageAttachmentDir(dir);
    return materializeInDirectory(replacement, fileName, write);
  }
}

function materializeInDirectory(
  dir: string,
  filename: string,
  write: (file: fs.FileHandle) => Promise<void>,
): Promise<MaterializedProviderImage> {
  const filePath = path.join(dir, filename);
  const pending = pendingWrites.get(filePath);
  if (pending) return pending;

  const publishing = publishImage(dir, filePath, write).finally(() => {
    pendingWrites.delete(filePath);
  });
  pendingWrites.set(filePath, publishing);
  return publishing;
}

function assertPrivateImageDirectory(stats: Stats): void {
  const uid = process.platform === "win32" ? undefined : process.getuid?.();
  if (
    !stats.isDirectory() ||
    (uid !== undefined && (stats.uid !== uid || (stats.mode & 0o077) !== 0))
  ) {
    throw Object.assign(new Error("Private image attachment directory is unavailable"), {
      code: "ENOENT",
    });
  }
}

async function publishImage(
  dir: string,
  filePath: string,
  write: (file: fs.FileHandle) => Promise<void>,
): Promise<MaterializedProviderImage> {
  const [directory, existing] = await Promise.allSettled([fs.lstat(dir), fs.stat(filePath)]);
  if (directory.status === "rejected") throw directory.reason;
  assertPrivateImageDirectory(directory.value);
  if (existing.status === "fulfilled") return { path: filePath };
  if (!isMissingPath(existing.reason)) throw existing.reason;

  const stagingPath = path.join(dir, `.pending-${randomUUID()}`);
  const file = await fs.open(stagingPath, "wx", MATERIALIZED_IMAGE_FILE_MODE);
  try {
    try {
      // Restore owner permissions if the umask masked them at open.
      await file.chmod(MATERIALIZED_IMAGE_FILE_MODE);
      await write(file);
    } finally {
      await file.close();
    }
    await fs.rename(stagingPath, filePath);
    return { path: filePath };
  } catch (error) {
    await fs.unlink(stagingPath).catch((cleanupError) => {
      if (!isMissingPath(cleanupError)) throw cleanupError;
    });
    throw error;
  }
}

const MAX_PROVIDER_IMAGE_PIXELS = 50_000_000;
const OPAQUE_IMAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function decodeProviderRaster(data: string): { bytes: Buffer; mimeType: string } | null {
  const encodedLimit = Math.ceil(MAX_PROVIDER_IMAGE_DOWNLOAD_BYTES / 3) * 4;
  if (data.length > encodedLimit + 256) return null;
  const encoded = data.replace(/^data:image\/[a-z0-9.+-]{1,64};base64,/i, "");
  if (encoded.length > encodedLimit || encoded.length % 4 !== 0) return null;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > MAX_PROVIDER_IMAGE_DOWNLOAD_BYTES || bytes.toString("base64") !== encoded) {
    return null;
  }
  const mimeType = sniffRasterMimeType(bytes);
  const dimensions = readImageDimensions(bytes);
  if (
    !mimeType ||
    !dimensions ||
    dimensions.width * dimensions.height > MAX_PROVIDER_IMAGE_PIXELS
  ) {
    return null;
  }
  return { bytes, mimeType };
}

async function protectProviderRaster(
  data: string,
  altText?: string | null,
): Promise<ProviderImageReference | null> {
  const raster = decodeProviderRaster(data);
  if (!raster) return null;
  const { bytes, mimeType } = raster;
  const digest = createHash("sha256").update(bytes).digest("hex");
  await writeAttachment({
    fileName: `${digest}.${getImageExtension(mimeType)}`,
    write: (file) => file.writeFile(bytes),
    directoryName: PROTECTED_PROVIDER_IMAGE_DIR,
  });

  // Publish a small private pointer rather than another copy of the bytes.
  // A pointer on disk grants nothing unless its id appears on an active row.
  const id = randomUUID();
  await writeAttachment({
    fileName: `${id}.ref`,
    write: (file) => file.writeFile(digest, "ascii"),
    directoryName: PROTECTED_PROVIDER_IMAGE_DIR,
  });
  const label = nonEmptyString(altText)?.slice(0, 256);
  return { id, mimeType, size: bytes.length, ...(label ? { altText: label } : {}) };
}

async function readBoundedPrivateImageFile(
  directory: string,
  name: string,
  expectedSize: number,
): Promise<Buffer> {
  const file = await fs.open(
    path.join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== expectedSize)
      throw new Error("Provider image unavailable.");
    const buffer = Buffer.alloc(expectedSize + 1);
    let received = 0;
    while (received < buffer.length) {
      const { bytesRead } = await file.read(buffer, received, buffer.length - received, received);
      if (bytesRead === 0) break;
      received += bytesRead;
    }
    if (received !== expectedSize) throw new Error("Provider image unavailable.");
    return buffer.subarray(0, received);
  } finally {
    await file.close();
  }
}

/** Call only after resolving a reference from an authorized active timeline row. */
export async function readProtectedProviderImage(
  paseoHome: string,
  reference: ProviderImageReference,
): Promise<Buffer> {
  if (
    !OPAQUE_IMAGE_ID.test(reference.id) ||
    !Number.isSafeInteger(reference.size) ||
    reference.size <= 0 ||
    reference.size > MAX_PROVIDER_IMAGE_DOWNLOAD_BYTES
  ) {
    throw new Error("Invalid provider image reference.");
  }
  const directory = path.join(paseoHome, PROTECTED_PROVIDER_IMAGE_DIR);
  assertPrivateImageDirectory(await fs.lstat(directory));
  const pointer = await readBoundedPrivateImageFile(directory, `${reference.id}.ref`, 64);
  const digest = pointer.toString("utf8");
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid provider image reference.");
  const bytes = await readBoundedPrivateImageFile(
    directory,
    `${digest}.${getImageExtension(reference.mimeType)}`,
    reference.size,
  );
  if (
    createHash("sha256").update(bytes).digest("hex") !== digest ||
    sniffRasterMimeType(bytes) !== reference.mimeType
  ) {
    throw new Error("Provider image unavailable.");
  }
  return bytes;
}

// Recognizes markdown rendered for a materialized provider image: its source is a content-hashed
// file in the attachments dir. Matching the full <hash>.<ext> shape (not just a leading "![")
// keeps user-authored text from being mistaken for a provider image during history replay. The
// separator still accepts old doubled-backslash Windows history; new Windows output uses file URIs.
const PROVIDER_IMAGE_MARKDOWN = new RegExp(
  `^!\\[[^\\]]*\\]\\([^)]*${PROVIDER_IMAGE_ATTACHMENT_DIR}(?:-[^/\\\\)]+)?[/\\\\]+(?:[^/\\\\)]+[/\\\\]+)?[0-9a-f]{64}\\.[a-z0-9]+\\)`,
);

export function isProviderImageMarkdown(text: string): boolean {
  return PROVIDER_IMAGE_MARKDOWN.test(text.trimStart());
}

interface RenderProviderImageOutputOptions {
  protectProviderBytes?: boolean;
  materialize?: (image: MaterializeProviderImageInput) => Promise<MaterializedProviderImage>;
  toolCallId?: string | null;
  imageIndex?: number;
  messageId?: string | null;
}

export function createProviderImageMessageId(
  toolCallId: string | null | undefined,
  imageIndex = 0,
): string | undefined {
  const normalized = nonEmptyString(toolCallId);
  if (!normalized) {
    return undefined;
  }
  return `tool-image:${normalized}:${imageIndex}`;
}

function nonEmptyString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function isDataImageSource(source: string): boolean {
  return source.trim().toLowerCase().startsWith("data:image/");
}

function escapeMarkdownImageAlt(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
}

function encodeFilePath(value: string): string {
  return value
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

const OMITTED_PROVIDER_IMAGE_MESSAGE =
  "Image output was omitted because it was not available as a file path or URL.";

function markdownImageSource(value: string): string | null {
  if (/^(https?:|blob:)/i.test(value)) {
    return value;
  }

  const parsed = parseLocalImagePath(value);
  if (!parsed) {
    return null;
  }

  switch (parsed.kind) {
    case "drive": {
      const drive = parsed.path.slice(0, 2);
      return `file:///${drive}${encodeFilePath(parsed.path.slice(2))}`;
    }
    case "unc": {
      const suffix = parsed.segments.length
        ? `/${parsed.segments.map((segment) => encodeURIComponent(segment)).join("/")}`
        : "";
      return `file://${encodeURIComponent(parsed.host)}/${encodeURIComponent(parsed.share)}${suffix}`;
    }
    case "posix":
      return `file://${encodeFilePath(parsed.path)}`;
    case "relative":
      return parsed.path;
  }
}

function escapeMarkdownImageSource(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\)/g, "\\)");
}

const OMITTED_IMAGE_TEXT =
  "Image output was omitted because it was not available as a file path or URL.";

function imageMessage(source: string, altText: string | null | undefined): AgentTimelineItem {
  const alt = escapeMarkdownImageAlt(nonEmptyString(altText) ?? "Image");
  return {
    type: "assistant_message",
    // Image outputs remain standalone paragraphs when adjacent assistant chunks merge.
    text: `\n\n![${alt}](${escapeMarkdownImageSource(source)})\n\n`,
  };
}

// One or more whole image paragraphs as rendered above (merged adjacent
// outputs included), or the omitted-image notice. Callers use it to tell image
// output apart from an assistant's answer text.
const PROVIDER_IMAGE_MESSAGE = /^(?:\n\n!\[(?:[^\]\\]|\\.)*\]\((?:[^)\\]|\\.)*\)\n\n)+$/;

export function isProviderImageMessage(text: string): boolean {
  const remaining = text.replaceAll(PROVIDER_IMAGE_PLACEHOLDER, "");
  return (
    text === OMITTED_IMAGE_TEXT ||
    (remaining.length === 0 && text.length > 0) ||
    PROVIDER_IMAGE_MESSAGE.test(remaining)
  );
}

// Synchronous variant for an image that already has a file path, for callers
// such as history replay that cannot await materialization.
export function renderProviderImagePathAsAssistantMarkdown(image: {
  path: string | null | undefined;
  altText?: string | null;
}): AgentTimelineItem | null {
  const source = nonEmptyString(image.path);
  const resolved = source && !isDataImageSource(source) ? markdownImageSource(source) : null;
  return resolved ? imageMessage(resolved, image.altText) : null;
}

export async function renderProviderImageOutputAsAssistantMarkdown(
  image: ProviderImageOutput,
  options: RenderProviderImageOutputOptions = {},
): Promise<AgentTimelineItem | null> {
  if (options.protectProviderBytes) {
    const source = nonEmptyString(image.path) ?? nonEmptyString(image.url);
    const data =
      nonEmptyString(image.data) ?? (source && isDataImageSource(source) ? source : null);
    if (data) {
      const messageId =
        nonEmptyString(options.messageId) ??
        createProviderImageMessageId(options.toolCallId, options.imageIndex);
      const reference = await protectProviderRaster(data, image.altText).catch(() => null);
      if (!reference && source && !isDataImageSource(source)) {
        // Preserve an independently readable legacy path, without copying bytes
        // into the legacy workspace-readable store.
        return renderLegacyProviderImage(image, { ...options, materialize: undefined });
      }
      return {
        type: "assistant_message",
        text: reference ? PROVIDER_IMAGE_PLACEHOLDER : OMITTED_PROVIDER_IMAGE_MESSAGE,
        ...(messageId ? { messageId } : {}),
        ...(reference ? { providerImages: [reference] } : {}),
      };
    }
  }
  return renderLegacyProviderImage(image, options);
}

async function renderLegacyProviderImage(
  image: ProviderImageOutput,
  options: RenderProviderImageOutputOptions = {},
): Promise<AgentTimelineItem | null> {
  const messageId =
    nonEmptyString(options.messageId) ??
    createProviderImageMessageId(options.toolCallId, options.imageIndex);
  const assistantMessage = (text: string): AgentTimelineItem => ({
    type: "assistant_message",
    text,
    ...(messageId ? { messageId } : {}),
  });
  const altText = escapeMarkdownImageAlt(nonEmptyString(image.altText) ?? "Image");
  const source = nonEmptyString(image.path) ?? nonEmptyString(image.url);
  const data = nonEmptyString(image.data) ?? (source && isDataImageSource(source) ? source : null);
  if (source && !isDataImageSource(source)) {
    const resolvedSource = markdownImageSource(source);
    if (resolvedSource) {
      // Image outputs remain standalone paragraphs when adjacent assistant chunks merge.
      return assistantMessage(
        `\n\n![${altText}](${escapeMarkdownImageSource(resolvedSource)})\n\n`,
      );
    }
  }

  if (!data) {
    return source ? assistantMessage(OMITTED_PROVIDER_IMAGE_MESSAGE) : null;
  }

  let materialized: MaterializedProviderImage | null = null;
  try {
    materialized = options.materialize
      ? await options.materialize({
          data,
          mimeType: nonEmptyString(image.mimeType),
          originalPath: nonEmptyString(image.originalPath),
          observedAt: image.observedAt ?? null,
        })
      : null;
  } catch {
    materialized = null;
  }
  const materializedSource = materialized?.path ? markdownImageSource(materialized.path) : null;
  if (!materializedSource || isDataImageSource(materialized!.path)) {
    return assistantMessage(OMITTED_PROVIDER_IMAGE_MESSAGE);
  }

  return assistantMessage(
    `\n\n![${altText}](${escapeMarkdownImageSource(materializedSource)})\n\n`,
  );
}
