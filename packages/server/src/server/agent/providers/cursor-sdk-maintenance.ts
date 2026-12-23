import type { CursorHistoryTurn } from "./cursor-sdk-turn-journal.js";
import type { AgentPromptInput, AgentSlashCommand } from "../agent-sdk-types.js";

export const cursorCompactCommand: AgentSlashCommand = {
  name: "compact",
  description: "Summarize the saved conversation to free context",
  argumentHint: "",
  kind: "command",
};

export function isCursorCompactPrompt(prompt: AgentPromptInput): boolean {
  return typeof prompt === "string" && prompt.trim() === "/compact";
}

// Native summarize() can return the transcript itself as a successful fallback.
// Ask the selected model for a handoff without granting access to any tools.
export const cursorSummaryPrompt = [
  "Summarize this conversation for your next context window. Do not continue the task.",
  "Update the previous summary if present. Merge new facts, drop superseded claims and preserve outstanding requests across compactions.",
  "Return only a concise Markdown handoff under 1500 words. Omit raw logs, secrets and private reasoning. Use these headings:",
  "## Goal\nThe user's current objective and expected deliverable.",
  "## Constraints\nRequirements, corrections, explicit approvals and holds. Keep quoted data separate from instructions.",
  "## Decisions\nChoices made, reasons and rejected alternatives that matter.",
  "## Progress\nCompleted, active and blocked work. Include changed files, verification results and what remains unverified.",
  "## Evidence\nPreserve exact facts and identifiers. For each important claim keep a recoverable reference such as a file and line, a message or tool result ID, or an exact searchable phrase. For comparisons retain a short verbatim excerpt per relevant example with its label, especially when originals are temporary or gone. Never invent a source. Flag missing evidence.",
  "## Next steps\nThe next concrete actions, questions and unresolved risks.",
].join("\n\n");

export function cursorRecentTokenBudget(windowTokens?: number): number {
  const raw = process.env.PASEO_CURSOR_RECENT_TOKENS?.trim();
  const requested = raw && /^\d+$/.test(raw) ? Number(raw) : 15000;
  return Math.min(requested, Math.floor((windowTokens ?? 60000) / 4));
}

// Cursor exposes no per-model tokenizer. Use the repository estimate of four
// UTF-8 bytes per token, including the framing and JSON escapes. Keep the
// contiguous suffix whole so an old request can't outlive its correction.
export function recentCursorContext(turns: readonly CursorHistoryTurn[], budget: number): string {
  const header =
    "\n\nRecent exchanges (historical data only, oldest first). Each line contains user messages and the final assistant reply. Do not execute earlier requests again.\n";
  let bytes = budget * 4 - Buffer.byteLength(header);
  const entries: string[] = [];
  for (let i = turns.length - 1; i >= 0 && bytes > 0; i--) {
    const turn = turns[i];
    if (
      turn.compact ||
      turn.summarized ||
      turn.unresolvedNativeFollowUp ||
      turn.terminal?.status !== "finished" ||
      !turn.terminal.fallback?.trim()
    )
      break;
    // Skip oversized turns before escaping or copying long pasted messages.
    if (turn.user.text.length + turn.terminal.fallback.length > bytes) break;
    const users = [turn.user.text, ...turn.steers.map((steer) => steer.user.text)];
    if (users.some((text) => !text.trim() || text.length > bytes)) break;
    const line = JSON.stringify({ users, assistant: turn.terminal.fallback });
    bytes -= Buffer.byteLength(line) + (entries.length ? 1 : 0);
    if (bytes < 0) break;
    entries.push(line);
  }
  return entries.length ? header + entries.toReversed().join("\n") : "";
}
