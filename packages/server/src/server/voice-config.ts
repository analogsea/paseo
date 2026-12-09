import { isDeepStrictEqual } from "node:util";
import type { ToolPolicy, ToolRef } from "@getpaseo/protocol/agent-types";

import { PASEO_MCP_SERVER_NAME } from "./agent/runtime-mcp-config.js";

// The speak tool as providers ask about it: over MCP, as a native tool, and as OpenCode names it.
const VOICE_SPEAK_TOOLS: ToolRef[] = [
  { kind: "mcp", server: PASEO_MCP_SERVER_NAME, tool: "speak" },
  { kind: "tool", name: "speak" },
  { kind: "tool", name: "paseo_speak" },
];

const VOICE_PROMPT_BLOCK_START = "<paseo_voice_mode>";
const VOICE_PROMPT_BLOCK_END = "</paseo_voice_mode>";

const SPOKEN_INPUT_INSTRUCTION = [
  "This message was spoken by the user. They are listening and may not be looking at the chat.",
  'Use the speak tool for user-facing replies to this message. If the tool is unavailable and PASEO_CLI is set, run "$PASEO_CLI" speech speak instead.',
  "Before long work, speak one short update. Speak again if the plan changes or the work is done.",
  "Treat this input as transcribed speech. If the intent is clear, proceed. If the transcription seems incomplete, ambiguous, or mistaken, speak a clarifying question before acting.",
  "Use concise plain language suitable for speech.",
].join(" ");

export function stripVoiceModeSystemPrompt(existing?: string): string | undefined {
  if (!existing?.includes(VOICE_PROMPT_BLOCK_START)) return existing;
  const stripped = existing.replace(
    new RegExp(`${VOICE_PROMPT_BLOCK_START}[\\s\\S]*?${VOICE_PROMPT_BLOCK_END}`, "g"),
    "",
  );
  return stripped === existing ? existing : stripped.trim() || undefined;
}

export function buildVoiceModeToolPolicy(base: ToolPolicy | undefined): ToolPolicy {
  return { ...base, preapproved: [...(base?.preapproved ?? []), ...VOICE_SPEAK_TOOLS] };
}

export function stripVoiceModeToolPolicy(existing: ToolPolicy | undefined): ToolPolicy | undefined {
  if (!existing) return undefined;
  // Voice appends its approvals as one block. A caller's own speak approval is not part of it.
  const kept = existing.preapproved.length - VOICE_SPEAK_TOOLS.length;
  if (!isDeepStrictEqual(existing.preapproved.slice(kept), VOICE_SPEAK_TOOLS)) return existing;
  if (kept === 0 && !existing.unmatched && !existing.denyMessage) return undefined;
  return { ...existing, preapproved: existing.preapproved.slice(0, kept) };
}

export function wrapSpokenInput(text: string): string {
  return `<spoken-input>\n${text}\n</spoken-input>\n<instruction>${SPOKEN_INPUT_INSTRUCTION}</instruction>`;
}

export function buildVoiceAgentMcpServerConfig(params: {
  command: string;
  baseArgs: string[];
  socketPath: string;
  env?: Record<string, string>;
}): {
  type: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
} {
  return {
    type: "stdio",
    command: params.command,
    args: [...params.baseArgs, "--socket", params.socketPath],
    ...(params.env ? { env: params.env } : {}),
  };
}
