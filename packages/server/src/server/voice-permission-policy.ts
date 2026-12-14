import { answerFromToolPolicy } from "./agent/tool-policy.js";
import type { ToolPolicy } from "@getpaseo/protocol/agent-types";
import type { AgentPermissionRequest } from "./agent/agent-sdk-types.js";

/** Only OpenCode's native bridge asks Paseo to approve playback. */
export function isVoicePermissionAllowed(
  request: AgentPermissionRequest,
  policy?: ToolPolicy,
): boolean {
  return (
    answerFromToolPolicy(policy, request) === null &&
    request.kind === "tool" &&
    request.provider === "opencode" &&
    request.name === "paseo_speak" &&
    request.metadata?.paseoNativeTool === "speak"
  );
}
