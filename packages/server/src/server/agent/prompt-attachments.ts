import { getForgeDefinitionOrNeutral } from "@getpaseo/protocol/forge-manifest";
import type {
  AgentAttachment,
  CursorSkillReference,
  FirstAgentContext,
  UploadedFileAttachment,
  UploadedImage,
} from "@getpaseo/protocol/messages";
import { createHash } from "node:crypto";
import type { Logger } from "pino";
import {
  readAdmittedUpload,
  readUploadedImageFile,
  describeMessageAttachment,
} from "../file-upload/index.js";
import type { AgentPromptContentBlock, AgentPromptInput } from "./agent-sdk-types.js";
import { sniffRasterMimeType } from "./image-dimensions.js";
import { preprocessImages } from "./preprocess-image.js";

const REVIEW_LINE_MARKERS = { add: "+", remove: "-", context: " " } as const;

export interface ResolvedAgentPrompt {
  prompt: AgentPromptInput;
  uploadedImages: UploadedImage[];
}

export function cursorSkillReferences(
  blocks: readonly AgentPromptContentBlock[] | undefined,
): CursorSkillReference[] {
  return Array.isArray(blocks)
    ? blocks.flatMap((block) => (block.type === "cursor_skill" ? [block.reference] : []))
    : [];
}

export function withoutCursorSkills(
  attachments: AgentAttachment[] | undefined,
): AgentAttachment[] | undefined {
  return attachments?.filter((attachment) => attachment.type !== "cursor_skill");
}

export function assertCursorSkillTarget(
  blocks: readonly AgentPromptContentBlock[] | undefined,
  provider: string | undefined,
  callerAgentId?: string,
): void {
  if (
    Array.isArray(blocks) &&
    blocks.some((block) => block.type === "cursor_skill") &&
    (provider !== "cursor-sdk" || callerAgentId)
  ) {
    throw new Error("Selected Cursor skills require a user message to a Cursor SDK agent.");
  }
}

export function buildAgentPrompt(
  text: string,
  images?: Array<{ data: string; mimeType: string; fileName?: string }>,
  attachments?: AgentAttachment[],
  preserveText = false,
): AgentPromptInput {
  const normalized = text.trim();
  const visible = preserveText && normalized ? text : normalized;
  const hasImages = (images?.length ?? 0) > 0;
  const hasAttachments = (attachments?.length ?? 0) > 0;
  if (!hasImages && !hasAttachments) {
    return visible;
  }

  const chatHistoryAttachments: AgentAttachment[] = [];
  const otherAttachments: AgentAttachment[] = [];
  for (const attachment of attachments ?? []) {
    if (attachment.type === "text" && attachment.contextKind === "chat_history") {
      chatHistoryAttachments.push(attachment);
    } else {
      otherAttachments.push(attachment);
    }
  }

  const blocks: AgentPromptContentBlock[] = [...chatHistoryAttachments];
  if (normalized.length > 0) {
    blocks.push({ type: "text", text: visible, ...(preserveText ? { verbatim: true } : {}) });
  }
  for (const image of images ?? []) {
    blocks.push({
      type: "image",
      data: image.data,
      mimeType: image.mimeType,
      ...(image.fileName ? { fileName: image.fileName } : {}),
    });
  }
  blocks.push(...otherAttachments);
  return blocks;
}

function isUploadedImageAttachment(
  attachment: AgentAttachment,
): attachment is UploadedFileAttachment & { role: "image" } {
  return attachment.type === "uploaded_file" && attachment.role === "image";
}

export function assertRemoteAttachmentBudget(fileCount: number, byteCount: number): void {
  if (fileCount > 100 || byteCount > 50 * 1024 * 1024) {
    throw new Error("Remote attachments exceed the 50 MiB or 100 file limit.");
  }
}

function validateRemoteAttachmentDeclarations(input: {
  images?: ReadonlyArray<{ data: string }>;
  attachments?: readonly AgentAttachment[];
}): void {
  let count = input.images?.length ?? 0;
  let bytes = 0;
  assertRemoteAttachmentBudget(count, bytes);
  for (const image of input.images ?? []) {
    bytes += Buffer.byteLength(image.data, "base64");
    assertRemoteAttachmentBudget(count, bytes);
  }
  for (const attachment of input.attachments ?? []) {
    if (attachment.type !== "uploaded_file") continue;
    if (!Number.isSafeInteger(attachment.size) || attachment.size < 0) {
      throw new Error("Invalid remote attachment size.");
    }
    count++;
    bytes += attachment.size;
    assertRemoteAttachmentBudget(count, bytes);
  }
}

interface ResolvePromptInput {
  paseoHome?: string;
  text: string;
  images?: Array<{ data: string; mimeType: string; fileName?: string }>;
  attachments?: AgentAttachment[];
  logger?: Logger;
  remoteExecution?: boolean;
  preserveText?: boolean;
}

async function resolveRemoteAgentPrompt(input: ResolvePromptInput): Promise<ResolvedAgentPrompt> {
  validateRemoteAttachmentDeclarations(input);
  const prompt = buildAgentPrompt(input.text, input.images, input.attachments, input.preserveText);
  if (typeof prompt === "string") return { prompt, uploadedImages: [] };
  if (!input.paseoHome) throw new Error("Paseo home is required for remote uploads.");
  const blocks: AgentPromptContentBlock[] = [];
  for (const block of prompt) {
    if (block.type !== "uploaded_file" && block.type !== "image") {
      blocks.push(block);
      continue;
    }
    const inline = block.type === "image";
    const bytes = inline
      ? Buffer.from(block.data, "base64")
      : await readAdmittedUpload(input.paseoHome, block);
    const kind = inline || block.role === "image" ? "image" : "file";
    const mimeType =
      kind === "image" ? (sniffRasterMimeType(bytes) ?? block.mimeType) : block.mimeType;
    blocks.push({
      ...block,
      historyAttachment: describeMessageAttachment({
        size: bytes.length,
        kind,
        name: block.fileName,
        mimeType,
      }),
      attachmentDigest: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  return { prompt: blocks, uploadedImages: [] };
}

export async function resolveAgentPrompt(input: ResolvePromptInput): Promise<ResolvedAgentPrompt> {
  if (input.remoteExecution) return resolveRemoteAgentPrompt(input);
  const inlineImages: Array<{ data: string; mimeType: string }> = [...(input.images ?? [])];
  const uploadedImages: UploadedImage[] = [];
  const uploadedImageAttachments: Array<UploadedFileAttachment & { role: "image" }> = [];
  const remainingAttachments: AgentAttachment[] = [];
  for (const attachment of input.attachments ?? []) {
    if (isUploadedImageAttachment(attachment)) {
      uploadedImageAttachments.push(attachment);
    } else {
      remainingAttachments.push(attachment);
    }
  }

  const uploadedPayloads: Array<{ data: string; mimeType: string }> = [];
  if (uploadedImageAttachments.length > 0) {
    if (!input.paseoHome) {
      throw new Error("paseoHome is required to resolve uploaded image attachments.");
    }
    for (const attachment of uploadedImageAttachments) {
      const uploadedImage: UploadedImage = {
        id: attachment.id,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        size: attachment.size,
        path: attachment.path,
      };
      const file = await readUploadedImageFile({
        paseoHome: input.paseoHome,
        uploadedImage,
      });
      const storedMimeType = sniffRasterMimeType(file.bytes) ?? attachment.mimeType;
      uploadedPayloads.push({
        data: file.bytes.toString("base64"),
        mimeType: storedMimeType,
      });
      uploadedImages.push({
        ...uploadedImage,
        mimeType: storedMimeType,
        size: file.size,
        path: file.resolvedPath,
      });
    }
  }

  const combinedImages = [...inlineImages, ...uploadedPayloads];
  const processedImages =
    combinedImages.length > 0
      ? ((await preprocessImages({ images: combinedImages, logger: input.logger })) ?? [])
      : [];

  return {
    prompt: buildAgentPrompt(input.text, processedImages, remainingAttachments, input.preserveText),
    uploadedImages,
  };
}

/** Compare verified remote content, never ephemeral upload identity or filesystem paths. */
export function promptForReceipt(prompt: AgentPromptInput): unknown {
  if (typeof prompt === "string") return prompt;
  return prompt.map((block) => {
    if (!block.historyAttachment) return block;
    const { id: _id, ...descriptor } = block.historyAttachment;
    return { ...descriptor, digest: block.attachmentDigest };
  });
}

export function renderPromptAttachmentAsText(attachment: AgentAttachment): string {
  switch (attachment.type) {
    case "cursor_skill":
      return "";
    case "forge_change_request": {
      return renderChangeRequestAttachment({
        forge: attachment.forge,
        number: attachment.number,
        title: attachment.title,
        url: attachment.url,
        body: attachment.body,
        projectPath: attachment.projectPath,
        baseRefName: attachment.baseRefName,
        headRefName: attachment.headRefName,
      });
    }
    // COMPAT(githubAttachmentKinds): render legacy wire attachments until
    // 2027-01-17, when supported client and daemon floors are >= v0.2.0.
    case "github_pr": {
      return renderChangeRequestAttachment({
        forge: "github",
        number: attachment.number,
        title: attachment.title,
        url: attachment.url,
        body: attachment.body,
        baseRefName: attachment.baseRefName,
        headRefName: attachment.headRefName,
      });
    }
    case "forge_issue": {
      return renderIssueAttachment({
        forge: attachment.forge,
        number: attachment.number,
        title: attachment.title,
        url: attachment.url,
        body: attachment.body,
        projectPath: attachment.projectPath,
      });
    }
    // COMPAT(githubAttachmentKinds): render legacy wire attachments until
    // 2027-01-17, when supported client and daemon floors are >= v0.2.0.
    case "github_issue": {
      return renderIssueAttachment({
        forge: "github",
        number: attachment.number,
        title: attachment.title,
        url: attachment.url,
        body: attachment.body,
      });
    }
    case "text": {
      return attachment.text;
    }
    case "review": {
      const lines = [`Paseo review attachment (${attachment.mode})`, `CWD: ${attachment.cwd}`];
      if (attachment.baseRef) {
        lines.push(`Base: ${attachment.baseRef}`);
      }
      attachment.comments.forEach((comment, index) => {
        lines.push(
          "",
          `Comment ${index + 1}: ${comment.filePath}:${comment.side}:${comment.lineNumber}`,
          comment.body,
          comment.context.hunkHeader,
        );
        const target = comment.context.targetLine;
        for (const line of comment.context.lines) {
          const isTarget =
            line.oldLineNumber === target.oldLineNumber &&
            line.newLineNumber === target.newLineNumber &&
            line.type === target.type &&
            line.content === target.content;
          const prefix = isTarget ? "> " : "  ";
          const oldLn = padLineNumber(line.oldLineNumber);
          const newLn = padLineNumber(line.newLineNumber);
          lines.push(`${prefix}${oldLn} ${newLn} ${REVIEW_LINE_MARKERS[line.type]}${line.content}`);
        }
      });
      return lines.join("\n");
    }
    case "uploaded_file": {
      return [
        `Uploaded file: ${attachment.fileName}`,
        `Path: ${attachment.path}`,
        `MIME: ${attachment.mimeType}`,
        `Size: ${attachment.size} bytes`,
      ].join("\n");
    }
    default:
      throw new Error("unreachable");
  }
}

function renderChangeRequestAttachment(input: {
  forge: string;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
  baseRefName?: string | null;
  headRefName?: string | null;
}): string {
  const lines = [
    `${formatForgeLabel(input.forge)} ${formatChangeRequestAbbrev(input.forge)} ${formatChangeRequestNumber(input.forge, input.number)}: ${input.title}`,
    input.url,
  ];
  if (input.projectPath) {
    lines.push(`Project: ${input.projectPath}`);
  }
  if (input.baseRefName) {
    lines.push(`Base: ${input.baseRefName}`);
  }
  if (input.headRefName) {
    lines.push(`Head: ${input.headRefName}`);
  }
  if (input.body) {
    lines.push("", input.body);
  }
  return lines.join("\n");
}

function renderIssueAttachment(input: {
  forge: string;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
}): string {
  const lines = [
    `${formatForgeLabel(input.forge)} Issue ${formatIssueNumber(input.forge, input.number)}: ${input.title}`,
    input.url,
  ];
  if (input.projectPath) {
    lines.push(`Project: ${input.projectPath}`);
  }
  if (input.body) {
    lines.push("", input.body);
  }
  return lines.join("\n");
}

function formatForgeLabel(forge: string): string {
  return getForgeDefinitionOrNeutral(forge).displayName;
}

function formatChangeRequestAbbrev(forge: string): string {
  return getForgeDefinitionOrNeutral(forge).changeRequestAbbrev;
}

function formatChangeRequestNumber(forge: string, number: number): string {
  return `${getForgeDefinitionOrNeutral(forge).changeRequestNumberPrefix}${number}`;
}

function formatIssueNumber(forge: string, number: number): string {
  return `${getForgeDefinitionOrNeutral(forge).issueNumberPrefix}${number}`;
}

function padLineNumber(lineNumber: number | null): string {
  return (lineNumber?.toString() ?? "-").padStart(2);
}

export type WorkspaceNamingContext = FirstAgentContext & { imageCount?: number };

export function buildAgentBranchNameSeed(
  firstAgentContext:
    | { prompt?: string; imageCount?: number; attachments?: readonly AgentAttachment[] }
    | undefined,
): string | undefined {
  if (!firstAgentContext) {
    return undefined;
  }
  const parts: string[] = [];
  const prompt = firstAgentContext.prompt?.trim();
  if (prompt) {
    parts.push(["<user-prompt>", prompt, "</user-prompt>"].join("\n"));
  }
  const renderedAttachments: string[] = [];
  const { imageCount } = firstAgentContext;
  if (imageCount) {
    renderedAttachments.push(
      imageCount === 1 ? "1 image attachment" : String(imageCount) + " image attachments",
    );
  }
  for (const attachment of firstAgentContext.attachments ?? []) {
    const rendered = renderPromptAttachmentAsText(attachment).trim();
    if (rendered) {
      renderedAttachments.push(rendered);
    }
  }
  if (renderedAttachments.length > 0) {
    parts.push(["<attachments>", renderedAttachments.join("\n\n"), "</attachments>"].join("\n"));
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}
