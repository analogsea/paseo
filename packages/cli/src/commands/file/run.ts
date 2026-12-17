import type { FileVersion } from "@getpaseo/protocol/messages";
import { readFile } from "node:fs/promises";
import { basename, posix } from "node:path";
import { lookup } from "mime-types";
import type { CommandOptions, OutputSchema, SingleResult } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";
import { requireFeature, resolveCheckoutCwd } from "../git/run.js";

import { writePrivateFile } from "../../utils/private-file.js";

export interface FileOptions extends CommandOptions {
  workspace?: string;
  cwd?: string;
  input?: string;
  expectedRevision?: string;
  timeout?: string;
  kind?: "file" | "directory";
}
type FileOutput = Record<string, unknown>;
const schema: OutputSchema<FileOutput> = {
  idField: (row) => String(row.path ?? row.cwd ?? ""),
  columns: [{ header: "RESULT", field: (row) => JSON.stringify(row) }],
  renderHuman: (result) => {
    const data = result.type === "single" ? result.data : undefined;
    if (data?.operation === "cat") {
      if (data.kind !== "text")
        throw { code: "BINARY_FILE", message: "Use --json for base64 bytes, or file download" };
      const bytes = Buffer.from(String(data.content), "base64");
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw { code: "BINARY_FILE", message: "Use --json for base64 bytes, or file download" };
      }
    }
    return JSON.stringify(data, null, 2);
  },
};
export async function inputBytes(input: string): Promise<Buffer> {
  if (input !== "-") return readFile(input);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}
export async function runFileCommand(
  operation: string,
  args: string[],
  options: FileOptions,
  connect: typeof connectToDaemon = connectToDaemon,
): Promise<SingleResult<FileOutput>> {
  const client = await connect({ target: options.daemonTarget });
  try {
    const cwd = await resolveCheckoutCwd(client, options);
    const path = args[0] ?? "";
    let payload: object;
    switch (operation) {
      case "ls":
        payload = await client.listDirectory(cwd, path);
        break;
      case "cat": {
        const file = await client.readFile(cwd, path);
        const { bytes, ...metadata } = file;
        payload = {
          ...metadata,
          content: Buffer.from(bytes).toString("base64"),
          contentEncoding: "base64",
        };
        break;
      }
      case "watch":
        payload = await watchFile(client, cwd, path, options.timeout);
        break;
      case "download": {
        const file = await client.readFile(cwd, path);
        if (file.bytes.byteLength !== file.size)
          throw { code: "FILE_OPERATION_FAILED", message: "File download was incomplete" };
        await writePrivateFile(args[1]!, file.bytes);
        payload = { localPath: args[1], size: file.bytes.byteLength };
        break;
      }
      case "write":
        payload = await overwriteFile(client, cwd, path, options);
        break;
      case "create":
        payload = await client.createFileEntry({
          cwd,
          parentPath: posix.dirname(path) === "." ? "" : posix.dirname(path),
          name: posix.basename(path),
          kind: options.kind ?? "file",
        });
        break;
      case "rename":
        payload = await client.renameFileEntry({ cwd, path, name: args[1]! });
        break;
      case "duplicate":
        payload = await client.duplicateFileEntry({ cwd, path });
        break;
      case "rm":
        payload = await client.deleteFileEntry({ cwd, path });
        break;
      case "upload": {
        const bytes = await readFile(path);
        payload = await client.uploadFile({
          fileName: basename(path),
          mimeType: lookup(path) || "application/octet-stream",
          bytes,
        });
        break;
      }
      case "suggest":
        payload = await client.getDirectorySuggestions({
          cwd,
          query: path,
          includeFiles: true,
          includeDirectories: true,
        });
        break;
      default:
        throw new Error("Unknown file operation: " + operation);
    }
    return fileResult(payload, operation, cwd, path);
  } finally {
    await client.close().catch(() => undefined);
  }
}

function fileResult(
  payload: object,
  operation: string,
  cwd: string,
  path: string,
): SingleResult<FileOutput> {
  const data = { ...payload, cwd, operation } as FileOutput;
  if (data.path === undefined) data.path = path;
  if (data.error || data.success === false)
    throw {
      code: "FILE_OPERATION_FAILED",
      message: String(data.error ?? "File operation failed"),
      details: data,
    };
  return { type: "single", data, schema };
}

async function overwriteFile(
  client: Awaited<ReturnType<typeof connectToDaemon>>,
  cwd: string,
  path: string,
  options: FileOptions,
): Promise<object> {
  requireFeature(client, "fileByteWrites");
  if (!options.input) throw { code: "INVALID_OPTIONS", message: "Pass --input <file|->" };
  const bytes = await inputBytes(options.input);
  if (options.expectedRevision !== undefined && !options.expectedRevision.trim())
    throw { code: "INVALID_OPTIONS", message: "--expected-revision must be nonempty" };
  const before =
    options.expectedRevision === undefined ? await client.readFile(cwd, path) : undefined;
  const result = await client.writeFile({
    cwd,
    path,
    content: bytes.toString("base64"),
    contentEncoding: "base64",
    // The existing wire field is required, but a supplied revision takes precedence.
    expectedModifiedAt: before?.modifiedAt ?? "",
    expectedRevision: options.expectedRevision ?? before?.revision,
  });
  if (result.status !== "written")
    throw {
      code: result.status === "conflict" ? "FILE_CONFLICT" : "FILE_OPERATION_FAILED",
      message:
        result.status === "error"
          ? result.error
          : "File changed since the selected revision; read it again before retrying",
      details: result,
    };
  return result;
}

async function watchFile(
  client: Awaited<ReturnType<typeof connectToDaemon>>,
  cwd: string,
  path: string,
  timeout = "30000",
): Promise<object> {
  const milliseconds = Number(timeout);
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 1 || milliseconds > 2_147_483_647)
    throw {
      code: "INVALID_OPTIONS",
      message: "--timeout must be a positive duration in milliseconds",
    };
  requireFeature(client, "workspaceFileEditing");
  const controller = new AbortController();
  const timeoutFailure = {
    code: "FILE_WATCH_TIMEOUT",
    message: "No file change before the timeout",
  };
  let resolveUpdate!: (version: FileVersion) => void;
  const update = new Promise<FileVersion>((resolve) => {
    resolveUpdate = resolve;
  });
  const expired = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(timeoutFailure), { once: true });
  });
  const timer = setTimeout(() => controller.abort(), milliseconds);
  let initial: string | undefined;
  let pending: FileVersion | undefined;
  const onUpdate = (version: FileVersion) => {
    if (initial === undefined) pending = version;
    else if (JSON.stringify(version) !== initial) resolveUpdate(version);
  };
  try {
    const subscription = await Promise.race([
      client.subscribeFile({ cwd, path, signal: controller.signal }, onUpdate),
      expired,
    ]);
    try {
      if (subscription.initial.status === "error") return subscription.initial;
      initial = JSON.stringify(subscription.initial);
      if (pending) onUpdate(pending);
      return await Promise.race([update, expired]);
    } finally {
      await subscription.unsubscribe().catch(() => undefined);
    }
  } finally {
    clearTimeout(timer);
  }
}
