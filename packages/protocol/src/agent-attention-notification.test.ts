import { describe, expect, it } from "vitest";
import { boundNotificationPreview, NotificationPreviewSchema } from "./notification-preview.js";
import {
  buildAgentAttentionNotificationPayload,
  findLatestAssistantMessageFromTimeline,
  findLatestPermissionRequest,
  parseAgentAttentionTitle,
  resolveAgentAttentionTitle,
} from "./agent-attention-notification.js";

describe("buildAgentAttentionNotificationPayload", () => {
  it("carries the workspace needed to open a cold agent destination", () => {
    const payload = buildAgentAttentionNotificationPayload({
      reason: "finished",
      serverId: "srv-1",
      workspaceId: "workspace-1",
      agentId: "agent-1",
    });

    expect(payload.data).toEqual({
      serverId: "srv-1",
      workspaceId: "workspace-1",
      agentId: "agent-1",
      reason: "finished",
    });
  });

  it("builds finished notifications from markdown assistant text", () => {
    const payload = buildAgentAttentionNotificationPayload({
      reason: "finished",
      serverId: "srv-1",
      workspaceId: "workspace-1",
      agentId: "agent-1",
      assistantMessage: "**Done**. Updated `README.md` and [link](https://example.com).",
    });

    expect(payload).toEqual({
      title: "Agent finished",
      body: "Done. Updated README.md and link.",
      data: {
        serverId: "srv-1",
        workspaceId: "workspace-1",
        agentId: "agent-1",
        reason: "finished",
      },
    });
  });

  it("keeps underscores that sit inside a word", () => {
    const body = (assistantMessage: string) =>
      buildAgentAttentionNotificationPayload({
        reason: "finished",
        serverId: "srv-1",
        workspaceId: "workspace-1",
        agentId: "agent-1",
        assistantMessage,
      }).body;

    expect(body("Pick one:\n\n![Blue theme](mockups/blue.png)\n\n![](mockups/green.png)")).toBe(
      "Pick one: [image: Blue theme] [image]",
    );
    expect(body("[![CI](https://x/badge.svg)](https://x/actions) is green")).toBe(
      "[image: CI] is green",
    );
    expect(body("![chart](c.png)(see note)")).toBe("[image: chart](see note)");
    expect(body("![a b](<my img.png>) and ![snake_case](s.png)")).toBe(
      "[image: a b] and [image: snake_case]",
    );
    expect(body("SECOND_REPLY_TOKEN")).toBe("SECOND_REPLY_TOKEN");
    expect(body("Updated agent_manager.ts.")).toBe("Updated agent_manager.ts.");
    expect(body("snake_case_name and other_identifiers")).toBe(
      "snake_case_name and other_identifiers",
    );
    // Underscore emphasis outside a word is still stripped.
    expect(body("see _italic_ here")).toBe("see italic here");
  });

  it.each([
    ["Updated _snake_case_name_ today.", "Updated snake_case_name today."],
    ["_Use agent_manager.ts here._", "Use agent_manager.ts here."],
    ["Updated _test__agent_manager.py_.", "Updated test__agent_manager.py."],
    ["[_README_](docs/README.md)を確認しました。", "READMEを確認しました。"],
  ])("removes outer emphasis from %s", (assistantMessage, expected) => {
    const payload = buildAgentAttentionNotificationPayload({
      reason: "finished",
      serverId: "srv-1",
      workspaceId: "workspace-1",
      agentId: "agent-1",
      assistantMessage,
    });

    expect(payload.body).toBe(expected);
  });

  it("builds permission notifications from request details", () => {
    const payload = buildAgentAttentionNotificationPayload({
      reason: "permission",
      serverId: "srv-2",
      workspaceId: "workspace-2",
      agentId: "agent-2",
      permissionRequest: {
        id: "perm-1",
        provider: "claude",
        name: "exec",
        kind: "tool",
        title: "**Approve command**",
        description: "Run `git push`",
      },
    });

    expect(payload).toEqual({
      title: "❓️ Agent needs permission",
      body: "Approve command - Run git push",
      data: {
        serverId: "srv-2",
        workspaceId: "workspace-2",
        agentId: "agent-2",
        reason: "permission",
        preview: {
          v: 1,
          kind: "permission",
          requestId: "perm-1",
          text: "Approve command - Run git push",
          truncated: true,
        },
      },
    });
  });

  it("includes the tool input when a permission has a reason but no title", () => {
    const payload = buildAgentAttentionNotificationPayload({
      reason: "permission",
      serverId: "srv-1",
      workspaceId: "workspace-1",
      agentId: "agent-1",
      permissionRequest: {
        id: "perm-1",
        provider: "claude",
        name: "Bash",
        kind: "tool",
        input: { command: "echo hello" },
        description: "Hook requires approval",
      },
    });

    expect(payload.body).toBe('{"command":"echo hello"} - Hook requires approval');
  });

  it("shows the first question instead of input JSON when a question has no title", () => {
    const build = (description?: string) =>
      buildAgentAttentionNotificationPayload({
        reason: "permission",
        serverId: "srv-1",
        workspaceId: "workspace-1",
        agentId: "agent-1",
        permissionRequest: {
          id: "perm-1",
          provider: "cursor-sdk",
          name: "ask_question",
          kind: "question",
          description,
          input: {
            questions: [
              { header: "Question 1", question: "  ", options: [{ label: "A" }] },
              { header: "Question 2", question: "How should we proceed?", options: [] },
            ],
          },
        },
      }).body;

    expect(build()).toBe("How should we proceed?");
    expect(build("Pick one")).toBe("How should we proceed? - Pick one");
  });

  it("uses error-specific defaults when reason is error", () => {
    const payload = buildAgentAttentionNotificationPayload({
      reason: "error",
      serverId: "srv-3",
      workspaceId: "workspace-3",
      agentId: "agent-3",
    });

    expect(payload).toEqual({
      title: "❗️ Agent needs attention",
      body: "Encountered an error.",
      data: {
        serverId: "srv-3",
        workspaceId: "workspace-3",
        agentId: "agent-3",
        reason: "error",
      },
    });
  });

  it.each([
    ["finished", "Fix login redirect"],
    ["permission", "❓️ Fix login redirect"],
    ["error", "❗️ Fix login redirect"],
  ] as const)("titles %s notifications with the thread title", (reason, title) => {
    const payload = buildAgentAttentionNotificationPayload({
      reason,
      serverId: "srv-4",
      workspaceId: "workspace-4",
      agentId: "agent-4",
      agentTitle: "  Fix login\nredirect ",
    });

    expect(payload.title).toBe(title);
  });

  it("ignores the placeholder thread title", () => {
    const payload = buildAgentAttentionNotificationPayload({
      reason: "finished",
      serverId: "srv-5",
      workspaceId: "workspace-5",
      agentId: "agent-5",
      agentTitle: "New agent",
    });

    expect(payload.title).toBe("Agent finished");
  });
});

describe("notification preview wire budget", () => {
  const preview = {
    v: 1 as const,
    kind: "assistant" as const,
    epoch: "epoch",
    seqStart: 2,
    seqEnd: 10,
    timestamp: "2026-11-06T00:00:00.000Z",
    text: '🙂漢字"\\\n'.repeat(1000),
    truncated: false,
  };

  it("bounds serialized UTF-8 including escapes without splitting an emoji", () => {
    const payload = { title: "Done", data: { preview } };
    const bounded = boundNotificationPreview(payload, 1000);
    expect(new TextEncoder().encode(JSON.stringify(bounded)).byteLength).toBeLessThanOrEqual(1000);
    expect(bounded.data.preview.text.length).toBeGreaterThan(0);
    expect(bounded.data.preview.truncated).toBe(true);
    expect(bounded.data.preview.text).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(preview.text.startsWith(bounded.data.preview.text)).toBe(true);
    expect(payload.data.preview.truncated).toBe(false);
  });

  it("removes the optional snapshot when even its metadata cannot fit", () => {
    const bounded = boundNotificationPreview(
      { title: "Done", data: { agentId: "a", preview } },
      70,
    );
    expect(bounded.data).toEqual({ agentId: "a" });
  });

  it("accepts supported snapshots and rejects unknown or malformed versions at the feature boundary", () => {
    expect(NotificationPreviewSchema.safeParse({ ...preview, text: "Done" }).success).toBe(true);
    expect(NotificationPreviewSchema.safeParse({ ...preview, v: 2 }).success).toBe(false);
    expect(NotificationPreviewSchema.safeParse({ ...preview, seqEnd: -1 }).success).toBe(false);
  });
});

describe("findLatestAssistantMessageFromTimeline", () => {
  it("joins the latest contiguous assistant chunks", () => {
    expect(
      findLatestAssistantMessageFromTimeline([
        { type: "user_message", text: "start" },
        { type: "assistant_message", text: "Part " },
        { type: "assistant_message", text: "one" },
        { type: "reasoning", text: "thinking..." },
        { type: "assistant_message", text: "Done " },
        { type: "assistant_message", text: "now" },
      ]),
    ).toBe("Done now");
  });
});

describe("findLatestPermissionRequest", () => {
  it("returns the most recently inserted request", () => {
    const pending = new Map([
      ["first", { id: "first", provider: "claude", name: "a", kind: "tool" } as const],
      ["second", { id: "second", provider: "claude", name: "b", kind: "tool" } as const],
    ]);

    expect(findLatestPermissionRequest(pending)?.id).toBe("second");
  });
});

describe("agent attention titles", () => {
  it("writes each reason's title byte for byte and reads the reason back", () => {
    const cases = (["finished", "error", "permission"] as const).flatMap((reason) => [
      { reason, agentTitle: null },
      { reason, agentTitle: "Fix the build" },
    ]);
    const titles = cases.map(({ reason, agentTitle }) => {
      const title = resolveAgentAttentionTitle(reason, agentTitle);
      return { reason, title, parsed: parseAgentAttentionTitle(title) };
    });
    expect(titles).toEqual([
      { reason: "finished", title: "Agent finished", parsed: "finished" },
      { reason: "finished", title: "Fix the build", parsed: "finished" },
      { reason: "error", title: "\u2757\ufe0f Agent needs attention", parsed: "error" },
      { reason: "error", title: "\u2757\ufe0f Fix the build", parsed: "error" },
      { reason: "permission", title: "\u2753\ufe0f Agent needs permission", parsed: "permission" },
      { reason: "permission", title: "\u2753\ufe0f Fix the build", parsed: "permission" },
    ]);
  });
});
