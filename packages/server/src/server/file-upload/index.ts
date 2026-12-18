import { PROTECTED_MESSAGE_ATTACHMENT_DIR } from "../daemon-state-guard.js";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  appendFile,
  lstat,
  readdir,
  stat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";

import { FileTransferOpcode, type FileTransferFrame } from "@getpaseo/protocol/binary-frames/index";
import { getErrorMessage } from "@getpaseo/protocol/error-utils";
import type { UserMessageAttachment } from "@getpaseo/protocol/agent-types";
import type { UploadedFileAttachment, UploadedImage } from "@getpaseo/protocol/messages";
import { z } from "zod";
import type { FileUploadRequest, FileUploadResponse } from "../messages.js";

export const MAX_UPLOADED_IMAGE_BYTES = 50 * 1024 * 1024;
const READ_UPLOAD_OPEN_FLAGS =
  process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;

export interface ResolvedUploadedImageFile {
  bytes: Buffer;
  resolvedPath: string;
  size: number;
}

/**
 * Reads an uploaded image from disk after proving its canonical realpath is strictly
 * inside `join(paseoHome, "uploads")` and that the opened target is a bounded regular file.
 */
export async function readUploadedImageFile(input: {
  paseoHome: string;
  uploadedImage: UploadedImage;
}): Promise<ResolvedUploadedImageFile> {
  const uploadsRootPath = join(input.paseoHome, "uploads");
  let uploadsRoot: string;
  try {
    uploadsRoot = await realpath(uploadsRootPath);
  } catch {
    throw new Error("Uploaded image path is outside the uploads directory.");
  }

  const candidatePath = input.uploadedImage.path.trim();
  if (!candidatePath) {
    throw new Error("Uploaded image path is outside the uploads directory.");
  }

  let resolvedPath: string;
  try {
    resolvedPath = await realpath(candidatePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`Uploaded image not found: ${input.uploadedImage.fileName}`, {
        cause: error,
      });
    }
    throw error;
  }

  const rel = relative(uploadsRoot, resolvedPath);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("Uploaded image path is outside the uploads directory.");
  }

  const handle = await open(resolvedPath, READ_UPLOAD_OPEN_FLAGS);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error("Uploaded image path is not a regular file.");
    }
    if (stats.size > MAX_UPLOADED_IMAGE_BYTES) {
      throw new Error(
        `Uploaded image exceeds the ${MAX_UPLOADED_IMAGE_BYTES} byte limit (${stats.size} bytes).`,
      );
    }
    const bytes = await handle.readFile();
    return { bytes, resolvedPath, size: bytes.byteLength };
  } finally {
    await handle.close();
  }
}

const UPLOAD_ID_PATTERN = /^upload_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const RECEIPT_NAME = "upload-receipts";

function receiptPath(paseoHome: string, id: string): string {
  return join(paseoHome, RECEIPT_NAME, id);
}

async function recordCompletedUpload(
  paseoHome: string,
  upload: { id: string; fileName: string; mimeType: string; size: number },
  digest: string,
): Promise<void> {
  const receipt = receiptPath(paseoHome, upload.id);
  await mkdir(join(paseoHome, RECEIPT_NAME), { recursive: true, mode: 0o700 });
  const staging = receipt + ".pending";
  try {
    await writeFile(
      staging,
      JSON.stringify({
        fileName: upload.fileName,
        mimeType: upload.mimeType,
        size: upload.size,
        digest,
      }),
      { flag: "wx", mode: 0o600 },
    );
    await rename(staging, receipt);
  } finally {
    await rm(staging, { force: true });
  }
}

const receiptSchema = z.object({
  fileName: z.string(),
  mimeType: z.string(),
  size: z.number(),
  digest: z.string(),
});
const READ_ADMITTED_FLAGS =
  process.platform === "win32"
    ? READ_UPLOAD_OPEN_FLAGS
    : READ_UPLOAD_OPEN_FLAGS | constants.O_NONBLOCK;

function invalidRemoteUpload(): Error {
  return new Error("Remote attachments require a matching completed upload.");
}

async function readCompletedUploadDigest(
  paseoHome: string,
  { id, fileName, mimeType, size }: UploadedFileAttachment,
): Promise<string> {
  const file = await open(receiptPath(paseoHome, id), READ_ADMITTED_FLAGS);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 4096) throw invalidRemoteUpload();
    const stored = receiptSchema.parse(JSON.parse(await file.readFile("utf8")));
    if (stored.fileName !== fileName || stored.mimeType !== mimeType || stored.size !== size) {
      throw invalidRemoteUpload();
    }
    return stored.digest;
  } finally {
    await file.close();
  }
}

async function readExactUploadBytes(path: string, size: number, digest: string): Promise<Buffer> {
  if (!(await lstat(path)).isFile()) throw invalidRemoteUpload();
  const file = await open(path, READ_ADMITTED_FLAGS);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== size) throw invalidRemoteUpload();
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
      if (bytesRead === 0) throw invalidRemoteUpload();
      offset += bytesRead;
    }
    if (
      (await file.stat()).size !== size ||
      createHash("sha256").update(bytes).digest("hex") !== digest
    ) {
      throw invalidRemoteUpload();
    }
    return bytes;
  } finally {
    await file.close();
  }
}

/** The request identifies a completed upload. Only the daemon receipt authorizes its bytes. */
export async function readAdmittedUpload(
  paseoHome: string,
  attachment: UploadedFileAttachment,
): Promise<Buffer> {
  const { id, fileName, size } = attachment;
  if (
    !UPLOAD_ID_PATTERN.test(id) ||
    sanitizeFileName(fileName) !== fileName ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > MAX_UPLOADED_IMAGE_BYTES
  ) {
    throw invalidRemoteUpload();
  }
  const root = join(paseoHome, "uploads");
  const directory = join(root, id);
  const expected = join(directory, fileName);
  // Remote queue rows can be withdrawn and re-sent by receipt ID alone.
  // A supplied path must still agree with the daemon-owned location.
  if (attachment.path && attachment.path !== expected) throw invalidRemoteUpload();

  try {
    const receiptDir = join(paseoHome, RECEIPT_NAME);
    for (const path of [root, directory, receiptDir]) {
      if (!(await lstat(path)).isDirectory()) throw invalidRemoteUpload();
    }
    const canonicalHome = await realpath(paseoHome);
    if (
      (await realpath(directory)) !== join(canonicalHome, "uploads", id) ||
      (await realpath(receiptDir)) !== join(canonicalHome, RECEIPT_NAME)
    ) {
      throw invalidRemoteUpload();
    }
    const digest = await readCompletedUploadDigest(paseoHome, attachment);
    return await readExactUploadBytes(expected, size, digest);
  } catch {
    throw invalidRemoteUpload();
  }
}

/** Saves an image a client sent inline, so records can name the file instead of its bytes. */
export async function writeUploadedImage(input: {
  paseoHome: string;
  data: string;
  mimeType: string;
  fileName?: string;
}): Promise<UploadedFileAttachment & { role: "image" }> {
  const bytes = Buffer.from(input.data, "base64");
  const id = `upload_${randomUUID()}`;
  const subtype = input.mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "bin";
  const fileName = input.fileName ? sanitizeFileName(input.fileName) : `image.${subtype}`;
  const directory = join(input.paseoHome, "uploads", id);
  const path = join(directory, fileName);
  await mkdir(directory, { recursive: true });
  await writeFile(path, bytes);
  await recordCompletedUpload(
    input.paseoHome,
    { id, fileName, mimeType: input.mimeType, size: bytes.byteLength },
    createHash("sha256").update(bytes).digest("hex"),
  );
  return {
    type: "uploaded_file",
    role: "image",
    id,
    fileName,
    mimeType: input.mimeType,
    size: bytes.byteLength,
    path,
  };
}

// Agents read an upload by path in the turn it was sent; a month covers resumed and re-read turns.
const UPLOAD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const attachmentIdSchema = z.uuid();

export function describeMessageAttachment(input: {
  size: number;
  kind: UserMessageAttachment["kind"];
  name?: string;
  mimeType: string;
}): UserMessageAttachment {
  const mimeType =
    /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(input.mimeType) &&
    input.mimeType.length <= 127
      ? input.mimeType
      : "application/octet-stream";
  return {
    id: randomUUID(),
    kind: input.kind,
    ...(input.name
      ? {
          name: sanitizeFileName(input.name)
            .replace(/[\p{Cc}\p{Cf}]/gu, "")
            .slice(0, 255),
        }
      : {}),
    mimeType,
    size: input.size,
  };
}

const DIGEST_BYTES = 32;

export async function saveMessageAttachment(
  paseoHome: string,
  attachment: UserMessageAttachment,
  bytes: Buffer,
): Promise<void> {
  if (bytes.length !== attachment.size || bytes.length > MAX_UPLOADED_IMAGE_BYTES)
    throw new Error("Attachment changed before dispatch.");
  const id = attachmentIdSchema.parse(attachment.id);
  const root = join(paseoHome, PROTECTED_MESSAGE_ATTACHMENT_DIR);
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) throw new Error("Attachment storage unavailable.");
  const path = join(root, id);
  const digest = createHash("sha256").update(bytes).digest();
  const file = await open(path, "wx", 0o600).catch(async (error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stored = await readMessageAttachment(paseoHome, attachment);
    if (!stored.equals(bytes)) throw new Error("Attachment changed before dispatch.");
    return null;
  });
  if (!file) return;
  try {
    try {
      const result = await file.writev([digest, bytes]);
      if (result.bytesWritten !== DIGEST_BYTES + bytes.length)
        throw new Error("Incomplete attachment write.");
    } finally {
      await file.close();
    }
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
}

/** Caller must authorize the active timeline row before supplying this descriptor. */
export async function readMessageAttachment(
  paseoHome: string,
  attachment: UserMessageAttachment,
): Promise<Buffer> {
  const id = attachmentIdSchema.parse(attachment.id);
  const root = join(paseoHome, PROTECTED_MESSAGE_ATTACHMENT_DIR);
  if (!(await lstat(root)).isDirectory()) throw new Error("Attachment storage unavailable.");
  const file = await open(join(root, id), READ_ADMITTED_FLAGS);
  try {
    const stored = await file.stat();
    if (
      !stored.isFile() ||
      stored.size !== DIGEST_BYTES + attachment.size ||
      attachment.size > MAX_UPLOADED_IMAGE_BYTES ||
      stored.mtimeMs <= Date.now() - UPLOAD_RETENTION_MS
    ) {
      throw new Error("Attachment expired or unavailable.");
    }
    const record = await file.readFile();
    const bytes = record.subarray(DIGEST_BYTES);
    const digest = createHash("sha256").update(bytes).digest();
    if (bytes.length !== attachment.size || !digest.equals(record.subarray(0, DIGEST_BYTES)))
      throw new Error("Attachment unavailable.");
    return bytes;
  } finally {
    await file.close();
  }
}

async function removeExpiredMessageAttachments(paseoHome: string, cutoff: number): Promise<void> {
  const root = join(paseoHome, PROTECTED_MESSAGE_ATTACHMENT_DIR);
  const directory = await lstat(root).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (!directory?.isDirectory()) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isFile() || !attachmentIdSchema.safeParse(entry.name).success) continue;
    const path = join(root, entry.name);
    if ((await lstat(path)).mtimeMs <= cutoff) await rm(path, { force: true });
  }
}

/** Deletes upload directories older than the retention window. Run at daemon start. */
export async function removeExpiredUploads(options: {
  paseoHome: string;
  now?: number;
}): Promise<void> {
  const root = join(options.paseoHome, "uploads");
  const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const cutoff = (options.now ?? Date.now()) - UPLOAD_RETENTION_MS;
  await removeExpiredMessageAttachments(options.paseoHome, cutoff);
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("upload_"))
      .map(async (entry) => {
        const dir = join(root, entry.name);
        if ((await stat(dir)).mtimeMs < cutoff) {
          await rm(dir, { recursive: true, force: true });
          await rm(receiptPath(options.paseoHome, entry.name), { force: true });
        }
      }),
  );
}

interface FileUploadStoreOptions {
  paseoHome: string;
  staleUploadTimeoutMs?: number;
}

interface PendingUpload {
  requestId: string;
  id: string;
  source: object;
  completed: boolean;
  finished(response: FileUploadResponse | null): void;
  fileName: string;
  mimeType: string;
  size: number;
  path: string;
  receivedBytes: number;
  hash: ReturnType<typeof createHash>;
  started: boolean;
  staleTimeout: ReturnType<typeof setTimeout>;
  queue: Promise<void>;
  cleanup?: Promise<void>;
}

export class FileUploadStore {
  private static readonly defaultStaleUploadTimeoutMs = 10 * 60 * 1000;

  private readonly paseoHome: string;
  private readonly staleUploadTimeoutMs: number;
  private readonly defaultSource = {};
  private readonly pending = new Map<object, Map<string, PendingUpload>>();

  constructor(options: FileUploadStoreOptions) {
    this.paseoHome = options.paseoHome;
    this.staleUploadTimeoutMs =
      options.staleUploadTimeoutMs ?? FileUploadStore.defaultStaleUploadTimeoutMs;
  }

  beginUpload(
    request: FileUploadRequest,
    source: object = this.defaultSource,
    finished: (response: FileUploadResponse | null) => void = () => {},
  ): () => Promise<void> {
    const existingUpload = this.pending.get(source)?.get(request.requestId);
    if (existingUpload) void this.cancel(existingUpload).catch(() => {});
    const fileName = sanitizeFileName(request.fileName);
    const id = `upload_${randomUUID()}`;
    const uploadDir = join(this.paseoHome, "uploads", id);
    const upload: PendingUpload = {
      requestId: request.requestId,
      id,
      source,
      completed: false,
      finished,
      fileName,
      mimeType: request.mimeType,
      size: request.size,
      path: join(uploadDir, fileName),
      receivedBytes: 0,
      hash: createHash("sha256"),
      started: false,
      staleTimeout: this.createStaleUploadTimeout(source, request.requestId),
      queue: Promise.resolve(),
    };
    const uploads = this.pending.get(source) ?? new Map<string, PendingUpload>();
    uploads.set(request.requestId, upload);
    this.pending.set(source, uploads);
    return () => this.cancel(upload);
  }

  async receiveFrame(
    frame: FileTransferFrame,
    source: object = this.defaultSource,
  ): Promise<FileUploadResponse | null> {
    const upload = this.pending.get(source)?.get(frame.requestId);
    if (!upload) {
      return null;
    }
    this.refreshStaleUploadTimeout(upload);

    const operation = upload.queue.then(() => this.applyFrame(upload, frame));
    void operation.then(
      (response) => {
        if (response) upload.finished(response);
        return undefined;
      },
      () => upload.finished(null),
    );
    upload.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async applyFrame(
    upload: PendingUpload,
    frame: FileTransferFrame,
  ): Promise<FileUploadResponse | null> {
    if (this.pending.get(upload.source)?.get(upload.requestId) !== upload) {
      return null;
    }

    try {
      if (frame.opcode === FileTransferOpcode.FileBegin) {
        await this.startWriting(upload);
        return null;
      }
      if (frame.opcode === FileTransferOpcode.FileChunk) {
        await this.writeChunk(upload, frame.payload);
        return null;
      }
      return await this.completeUpload(upload);
    } catch (error) {
      await this.removeFailedUpload(upload);
      return buildUploadResponse(upload, getErrorMessage(error));
    }
  }

  private async startWriting(upload: PendingUpload): Promise<void> {
    if (upload.started) throw new Error("Upload begin frame repeated.");
    await mkdir(join(this.paseoHome, "uploads", upload.id), { recursive: true });
    await writeFile(upload.path, new Uint8Array());
    upload.started = true;
  }

  private async writeChunk(upload: PendingUpload, bytes: Uint8Array): Promise<void> {
    if (!upload.started) {
      throw new Error("Upload chunks arrived before file begin.");
    }
    const nextReceivedBytes = upload.receivedBytes + bytes.byteLength;
    if (nextReceivedBytes > upload.size) {
      throw new Error(
        `Upload exceeded declared size: expected ${upload.size}, received ${nextReceivedBytes}.`,
      );
    }
    await appendFile(upload.path, bytes);
    upload.hash.update(bytes);
    upload.receivedBytes += bytes.byteLength;
  }

  private async completeUpload(upload: PendingUpload): Promise<FileUploadResponse> {
    if (!upload.started) throw new Error("Upload ended before file begin.");
    this.clearPendingUpload(upload);
    if (upload.receivedBytes !== upload.size) {
      await this.removeUploadDirectory(upload);
      return buildUploadResponse(
        upload,
        `Upload size mismatch: expected ${upload.size}, received ${upload.receivedBytes}.`,
      );
    }
    await assertUploadedFileMatches(upload);
    await recordCompletedUpload(this.paseoHome, upload, upload.hash.digest("hex"));
    upload.completed = true;
    return buildUploadResponse(upload, null);
  }

  private createStaleUploadTimeout(
    source: object,
    requestId: string,
  ): ReturnType<typeof setTimeout> {
    const timeout = setTimeout(() => {
      const upload = this.pending.get(source)?.get(requestId);
      if (upload) void this.cancel(upload).catch(() => {});
    }, this.staleUploadTimeoutMs);
    timeout.unref?.();
    return timeout;
  }

  private refreshStaleUploadTimeout(upload: PendingUpload): void {
    clearTimeout(upload.staleTimeout);
    upload.staleTimeout = this.createStaleUploadTimeout(upload.source, upload.requestId);
  }

  private cancel(upload: PendingUpload): Promise<void> {
    if (upload.cleanup) return upload.cleanup;
    this.clearPendingUpload(upload);
    upload.cleanup = upload.queue.then(async () => {
      if (!upload.completed) await this.removeUploadDirectory(upload);
      return undefined;
    });
    upload.finished(null);
    return upload.cleanup;
  }

  private clearPendingUpload(upload: PendingUpload): void {
    clearTimeout(upload.staleTimeout);
    const uploads = this.pending.get(upload.source);
    if (uploads?.get(upload.requestId) === upload) uploads.delete(upload.requestId);
    if (uploads?.size === 0) this.pending.delete(upload.source);
  }

  private async removeFailedUpload(upload: PendingUpload): Promise<void> {
    this.clearPendingUpload(upload);
    await this.removeUploadDirectory(upload);
  }

  private async removeUploadDirectory(upload: PendingUpload): Promise<void> {
    await rm(join(this.paseoHome, "uploads", upload.id), { recursive: true, force: true });
  }
}

function buildUploadResponse(upload: PendingUpload, error: string | null): FileUploadResponse {
  return {
    type: "file.upload.response",
    payload: {
      requestId: upload.requestId,
      file: error
        ? null
        : {
            type: "uploaded_file",
            id: upload.id,
            fileName: upload.fileName,
            mimeType: upload.mimeType,
            size: upload.size,
            path: upload.path,
          },
      error,
    },
  };
}

// lstat, not stat: the receipt must describe the path itself, not whatever a link points to.
async function assertUploadedFileMatches(upload: PendingUpload): Promise<void> {
  const stats = await lstat(upload.path).catch(() => null);
  if (!stats) throw new Error("Uploaded file is missing on disk.");
  if (!stats.isFile()) throw new Error("Uploaded file is not a regular file.");
  if (stats.size !== upload.size) {
    throw new Error(
      `Uploaded file size mismatch: expected ${upload.size}, found ${stats.size} on disk.`,
    );
  }
}

// Most file systems cap a single file name at 255 bytes.
const MAX_FILE_NAME_BYTES = 255;

// Keeps the client's file name, replacing only what cannot appear in a single
// file name on Linux, macOS, or Windows.
function sanitizeFileName(value: string): string {
  const name = basename(value)
    .replace(/[\p{Cc}\\/:*?"<>|]/gu, "_")
    .trim();
  return fitFileNameLength(name.length > 0 && name !== "." && name !== ".." ? name : "upload");
}

function fitFileNameLength(name: string): string {
  if (Buffer.byteLength(name) <= MAX_FILE_NAME_BYTES) return name;
  const extension = extname(name);
  const keptExtension = Buffer.byteLength(extension) < MAX_FILE_NAME_BYTES ? extension : "";
  let stem = "";
  for (const char of name.slice(0, name.length - keptExtension.length)) {
    if (Buffer.byteLength(stem + char + keptExtension) > MAX_FILE_NAME_BYTES) break;
    stem += char;
  }
  return stem + keptExtension;
}
