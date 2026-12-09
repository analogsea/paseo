import type { AgentPermissionRequest } from "./agent/agent-sdk-types.js";

/** Only OpenCode's native bridge asks Paseo to approve playback. */
export function isVoicePermissionAllowed(request: AgentPermissionRequest): boolean {
  return (
    request.kind === "tool" &&
    request.provider === "opencode" &&
    request.name === "paseo_speak" &&
    request.metadata?.paseoNativeTool === "speak"
  );
}
