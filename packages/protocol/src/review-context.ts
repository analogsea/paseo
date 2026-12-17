import type { ParsedDiffFile, ReviewAttachment } from "./messages.js";

type Hunk = ParsedDiffFile["hunks"][number];
type Comment = ReviewAttachment["comments"][number];
type ContextLine = Comment["context"]["targetLine"];
type Selection = Pick<Comment, "filePath" | "side" | "lineNumber" | "body">;
const CONTEXT_RADIUS = 3;

export function numberDiffHunk(hunk: Hunk) {
  let old = hunk.oldStart;
  let next = hunk.newStart;
  return {
    hunkHeader: hunk.lines.find((line) => line.type === "header")?.content ?? "@@",
    lines: hunk.lines.map((line) => ({
      line,
      oldLineNumber: line.type === "remove" || line.type === "context" ? old++ : null,
      newLineNumber: line.type === "add" || line.type === "context" ? next++ : null,
    })),
  };
}

type NumberedLine = ReturnType<typeof numberDiffHunk>["lines"][number];

function toContextLine({ line, oldLineNumber, newLineNumber }: NumberedLine): ContextLine[] {
  return line.type === "header"
    ? []
    : [{ oldLineNumber, newLineNumber, type: line.type, content: line.content }];
}

export function buildReviewComment(
  selection: Selection,
  files: readonly ParsedDiffFile[],
): Comment | null {
  const file = files.find((candidate) => candidate.path === selection.filePath);
  if (!file) return null;
  for (const hunk of file.hunks) {
    const { hunkHeader, lines } = numberDiffHunk(hunk);
    const targetIndex = lines.findIndex(
      ({ oldLineNumber, newLineNumber }) =>
        (selection.side === "old" ? oldLineNumber : newLineNumber) === selection.lineNumber,
    );
    const target = lines[targetIndex];
    if (!target) continue;
    const [targetLine] = toContextLine(target);
    if (!targetLine) continue;
    const context = lines
      .slice(Math.max(0, targetIndex - CONTEXT_RADIUS), targetIndex + CONTEXT_RADIUS + 1)
      .flatMap(toContextLine);
    const { filePath, side, lineNumber, body } = selection;
    return {
      filePath,
      side,
      lineNumber,
      body,
      context: { hunkHeader, targetLine, lines: context },
    };
  }
  return null;
}
