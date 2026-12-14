import { describe, expect, test } from "vitest";
import type { AgentPermissionRequest } from "./agent/agent-sdk-types.js";
import { isVoicePermissionAllowed } from "./voice-permission-policy.js";

const nativePlayback: AgentPermissionRequest = {
  id: "req-1",
  provider: "opencode",
  name: "paseo_speak",
  kind: "tool",
  metadata: { paseoNativeTool: "speak" },
};

describe("isVoicePermissionAllowed", () => {
  test("allows the native OpenCode bridge's playback request", () => {
    expect(isVoicePermissionAllowed(nativePlayback)).toBe(true);
  });

  test("does not override a static denial", () => {
    expect(isVoicePermissionAllowed(nativePlayback, { preapproved: [], unmatched: "deny" })).toBe(
      false,
    );
  });

  test.each<Partial<AgentPermissionRequest>>([
    { metadata: undefined },
    { name: "paseo_voice.speak" },
    { name: "mcp__external__speak", provider: "claude" },
    { name: "paseo_speak", provider: "codex" },
    { kind: "mode" },
    { name: "paseo_create_agent" },
  ])("keeps normal permission for %j", (request) => {
    expect(isVoicePermissionAllowed({ ...nativePlayback, ...request })).toBe(false);
  });
});
