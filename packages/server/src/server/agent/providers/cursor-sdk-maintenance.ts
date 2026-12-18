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
  "Preserve the user's requests, exact facts and identifiers, constraints, decisions,",
  "files changed, verification results, open problems and next steps.",
  "Keep it concise, under 1500 words. Omit raw logs and secrets. Return only the handoff.",
].join(" ");
