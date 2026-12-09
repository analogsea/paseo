import { describe, expect, test } from "vitest";

import {
  buildVoiceAgentMcpServerConfig,
  wrapSpokenInput,
  stripVoiceModeSystemPrompt,
} from "./voice-config.js";

describe("voice MCP stdio config", () => {
  test("builds stdio MCP config for voice agent", () => {
    const config = buildVoiceAgentMcpServerConfig({
      command: "/usr/local/bin/node",
      baseArgs: ["/tmp/mcp-stdio-socket-bridge-cli.mjs"],
      socketPath: "/tmp/paseo-voice.sock",
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        PASEO_HOME: "/tmp/paseo-home",
      },
    });

    expect(config.type).toBe("stdio");
    expect(config.command).toBe("/usr/local/bin/node");
    expect(config.args).toEqual([
      "/tmp/mcp-stdio-socket-bridge-cli.mjs",
      "--socket",
      "/tmp/paseo-voice.sock",
    ]);
    expect(config.env).toEqual({
      ELECTRON_RUN_AS_NODE: "1",
      PASEO_HOME: "/tmp/paseo-home",
    });
  });
});

describe("voice mode prompt instructions", () => {
  test("carries per-turn speech guidance with the transcript", () => {
    const prompt = wrapSpokenInput("Read the latest change");

    expect(prompt).toContain("<spoken-input>\nRead the latest change\n</spoken-input>");
    expect(prompt).toContain("listening and may not be looking at the chat");
    expect(prompt).toContain("Before long work");
    expect(prompt).toContain("if the plan changes or the work is done");
    expect(prompt).toContain("speak a clarifying question before acting");
    expect(prompt).toContain("concise plain language");
  });

  test("preserves a system prompt without a legacy block verbatim", () => {
    expect(stripVoiceModeSystemPrompt("  Base system prompt\n")).toBe("  Base system prompt\n");
    expect(stripVoiceModeSystemPrompt("")).toBe("");
    expect(stripVoiceModeSystemPrompt(undefined)).toBeUndefined();
  });

  test("strips voice blocks from persisted prompt", () => {
    const existing = [
      "Base system prompt",
      "<paseo_voice_mode>",
      "legacy voice instruction",
      "</paseo_voice_mode>",
    ].join("\n\n");

    expect(stripVoiceModeSystemPrompt(existing)).toBe("Base system prompt");
    expect(
      stripVoiceModeSystemPrompt(
        ["<paseo_voice_mode>", "legacy voice instruction", "</paseo_voice_mode>"].join("\n\n"),
      ),
    ).toBeUndefined();
  });
});
