import type { AgentAttentionEvent } from "./agent/agent-manager.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationKind,
} from "@getpaseo/protocol/notification-preferences";
import type { NotificationDelivery } from "./push/notification-delivery.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { SessionDelivery } from "./session/owned-subscriptions/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server as HTTPServer } from "http";
import type pino from "pino";
import type { AgentManager } from "./agent/agent-manager.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { ScheduleService } from "./schedule/service.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import { createProviderSnapshotManagerStub, asAgentStorage } from "./test-utils/session-stubs.js";
import {
  createPushNotifications,
  type PushNotificationSender,
  type PushPayload,
} from "./push/index.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { ReplyRuleMatcher } from "./agent/reply-rule-matcher.js";
import {
  createPersistedWorkspaceRecord,
  type PersistedWorkspaceRecord,
  type WorkspaceRegistry,
} from "./workspace-registry.js";

const WORKSPACE_ID = "workspace-1";

const wsModuleMock = vi.hoisted(() => {
  class MockWebSocketServer {
    readonly handlers = new Map<string, (...args: unknown[]) => void>();

    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, handler);
      return this;
    }

    close() {
      // no-op
    }
  }

  return { MockWebSocketServer };
});

vi.mock("ws", () => ({
  WebSocketServer: wsModuleMock.MockWebSocketServer,
}));

vi.mock("./session.js", () => ({
  Session: function Session() {
    return {};
  },
}));

import { VoiceAssistantWebSocketServer } from "./websocket-server.js";

interface WebSocketServerInternals {
  sessions: Map<unknown, unknown>;
  broadcastAgentAttention(params: AgentAttentionEvent): Promise<void>;
  broadcastDaemonConfigChanged(config: {
    replyRules?: Array<{ source: string; flags: string }>;
  }): void;
}

function createLogger() {
  const logger = {
    child: vi.fn(() => logger),
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return logger;
}

function createWorkspaceAutoNameStub(): WorkspaceAutoName {
  return createStub<WorkspaceAutoName>({
    scheduleForWorktree: () => {},
    scheduleForDirectory: () => {},
  });
}

class RecordingPushNotificationSender implements PushNotificationSender {
  readonly sent: PushPayload[] = [];
  readonly sentWithKind: Array<{ payload: PushPayload; kind?: NotificationKind }> = [];

  async send(payload: PushPayload, _signal?: AbortSignal, kind?: NotificationKind): Promise<void> {
    this.sent.push(payload);
    this.sentWithKind.push({ payload, kind });
  }
}

function createServer(
  agentManagerOverrides?: Record<string, unknown>,
  workspaceRegistry?: WorkspaceRegistry,
  daemonConfigStoreOverrides?: Record<string, unknown>,
  agentStorageRecord: { title: string } | null = null,
  agentStorageOverrides: Record<string, unknown> = {},
  customPushSender?: PushNotificationSender,
) {
  const pushNotifications = new RecordingPushNotificationSender();
  const sender = customPushSender ?? pushNotifications;
  const logger = createLogger();
  const agentManager = {
    subscribe: vi.fn(() => () => {}),
    onStop: () => () => {},
    setQueuedFollowUpHook: vi.fn(),
    releasePendingTurnClaim: vi.fn(),
    setAgentAttentionCallback: vi.fn(),
    getAgent: vi.fn(() => ({ workspaceId: WORKSPACE_ID, pendingPermissions: new Map() })),
    getLastAssistantMessage: vi.fn(async () => null),
    getNotificationPreview: vi.fn(() => undefined),
    getMetricsSnapshot: vi.fn(() => ({
      total: 0,
      byLifecycle: {},
      withActiveForegroundTurn: 0,
      timelineStats: {
        totalItems: 0,
        maxItemsPerAgent: 0,
      },
    })),
    ...agentManagerOverrides,
  };
  const daemonConfigStore = {
    onApply: vi.fn(() => () => {}),
    onChange: vi.fn(() => () => {}),
    getReplyRules: vi.fn(() => []),
    matchesReplyRules: vi.fn(() => false),
    ...daemonConfigStoreOverrides,
  };

  const server = new VoiceAssistantWebSocketServer(
    createStub<HTTPServer>({}),
    createStub<pino.Logger>(logger),
    "srv-test",
    createStub<AgentManager>(agentManager),
    asAgentStorage({onRecordChange: () => () => {},  get: vi.fn(async () => agentStorageRecord), ...agentStorageOverrides }),
    createStub<DownloadTokenStore>({}),
    "/tmp/paseo-test",
    createStub<DaemonConfigStore>(daemonConfigStore),
    { allowedOrigins: new Set() },
    createWorkspaceAutoNameStub(),
    createWorkspaceRuntimeStore(),
    undefined,
    undefined,
    undefined,
    undefined,
    "1.2.3-test",
    undefined,
    undefined,
    workspaceRegistry,
    createStub<ScheduleService>({}),
    createStub<CheckoutDiffManager>({
      subscribe: vi.fn(),
      scheduleRefreshForCwd: vi.fn(),
      getMetrics: vi.fn(() => ({
        checkoutDiffTargetCount: 0,
        checkoutDiffSubscriptionCount: 0,
        checkoutDiffWatcherCount: 0,
        checkoutDiffFallbackRefreshTargetCount: 0,
      })),
      dispose: vi.fn(),
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    sender,
    createProviderSnapshotManagerStub().manager,
  );

  return { server, agentManager, pushNotifications, daemonConfigStore, logger };
}

function createOpenSocket() {
  return {
    readyState: 1,
    send: vi.fn(),
    close: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
  };
}

function createSessionWithActivity(
  activity: {
    deviceType: "web" | "mobile";
    focusedAgentId: string | null;
    lastActivityAt: Date;
    appVisible: boolean;
    appVisibilityChangedAt?: Date;
  } | null,
  options: {
    subscribed?: boolean;
    modern?: boolean;
    replyRuleNotifications?: boolean;
    subscribe?: (agent: { workspaceId?: string }) => Promise<boolean>;
  } = {},
) {
  return {
    getClientActivity: vi.fn(() => activity),
    supports: () => false,
    supportsForSource: (capability: string) =>
      capability === "reply_rule_notifications" && options.replyRuleNotifications === true,
    subscribesToAgent: vi.fn(
      (agent: { workspaceId?: string }) =>
        options.subscribe?.(agent) ?? Promise.resolve(options.subscribed ?? true),
    ),
    wantsSourceEvent: vi.fn(() => true),
    publishToSource: vi.fn(),
  };
}

function connectClient(
  server: VoiceAssistantWebSocketServer,
  activity: {
    deviceType: "web" | "mobile";
    focusedAgentId: string | null;
    lastActivityAt: Date;
    appVisible: boolean;
    appVisibilityChangedAt?: Date;
  } | null,
  options: Parameters<typeof createSessionWithActivity>[1] = {},
) {
  const ws = createOpenSocket();
  const delivery = new SessionDelivery(() => {});
  delivery.attach(ws, options.modern === true);
  asInternals<WebSocketServerInternals>(server).sessions.set(ws, {
    kind: "trusted",
    session: {
      ...createSessionWithActivity(activity, options),
      delivery,
      wantsSourceNotification: () => true,
    },
    clientId: "client-test",
    appVersion: null,
    connectionLogger: createLogger(),
    sockets: new Set([ws]),
    externalDisconnectCleanupTimeout: null,
  });
  return ws;
}

function readModernAttentionPayload(server: VoiceAssistantWebSocketServer, ws: object) {
  const connection = asInternals<{ sessions: Map<unknown, unknown> }>(server).sessions.get(ws) as
    | { session: { publishToSource: ReturnType<typeof vi.fn> } }
    | undefined;
  const message = connection?.session.publishToSource.mock.calls[0]?.[1] as
    | {
        type: string;
        payload: { shouldNotify: boolean; notification: { data: { workspaceId: string } } };
      }
    | undefined;
  expect(message?.type).toBe("agent_attention_required");
  return message?.payload;
}

function readAttentionRequiredMessage(ws: ReturnType<typeof createOpenSocket>) {
  const rawMessage = ws.send.mock.calls[0]?.[0];
  expect(typeof rawMessage).toBe("string");
  if (typeof rawMessage !== "string") throw new Error("Expected string WebSocket frame");
  const message = JSON.parse(rawMessage);
  expect(message.type).toBe("session");
  expect(message.message.type).toBe("agent_stream");
  expect(message.message.payload.event.type).toBe("attention_required");
  return message.message.payload.event;
}

describe("VoiceAssistantWebSocketServer notification payloads", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("does not emit attention or include presence without an agent-directory subscription", async () => {
    const { server, pushNotifications } = createServer();
    const now = new Date();
    const unsubscribed = connectClient(
      server,
      {
        deviceType: "web",
        appVisible: true,
        focusedAgentId: "agent-1",
        lastActivityAt: now,
      },
      { subscribed: false },
    );

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(unsubscribed.send).not.toHaveBeenCalled();
    expect(pushNotifications.sent).toHaveLength(1);
  });

  it("titles push notifications by thread with markdown-free assistant previews", async () => {
    const getLastAssistantMessage = vi.fn(
      async () => "**Done**. Updated `README.md` and [link](https://example.com).",
    );
    const { server, pushNotifications } = createServer(
      {
        getAgent: vi.fn(() => ({
          config: { title: null },
          cwd: "/tmp/worktree",
          workspaceId: WORKSPACE_ID,
          pendingPermissions: new Map(),
        })),
        getLastAssistantMessage,
      },
      undefined,
      undefined,
      undefined,
      { title: "Fix login redirect" },
    );

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      finishedTurnId: "turn-1",
      attentionTimestamp: new Date(),
    });

    expect(pushNotifications.sent).toEqual([
      {
        title: "Fix login redirect",
        body: "Done. Updated README.md and link.",
        data: {
          serverId: "srv-test",
          workspaceId: WORKSPACE_ID,
          agentId: "agent-1",
          reason: "finished",
        },
      },
    ]);
    expect(getLastAssistantMessage).toHaveBeenCalledWith("agent-1", "turn-1");
  });

  it("publishes committed rules only to subscribed clients that opted into the field", () => {
    const { server } = createServer();
    const legacy = connectClient(server, null);
    const capable = connectClient(server, null, { replyRuleNotifications: true });
    const config = {
      replyRules: [{ source: "^No news\\.$", flags: "i" }],
    };

    asInternals<WebSocketServerInternals>(server).broadcastDaemonConfigChanged.call(server, config);

    const connections = asInternals<{
      sessions: Map<object, { session: { publishToSource: ReturnType<typeof vi.fn> } }>;
    }>(server).sessions;
    const legacyMessage = connections.get(legacy)?.session.publishToSource.mock.calls[0]?.[1];
    const capableMessage = connections.get(capable)?.session.publishToSource.mock.calls[0]?.[1];

    expect(legacyMessage).toMatchObject({
      type: "status",
      payload: { status: "daemon_config_changed" },
    });
    expect(legacyMessage.payload.config).not.toHaveProperty("replyRules");
    expect(capableMessage).toMatchObject({
      type: "status",
      payload: { status: "daemon_config_changed", config: { replyRules: config.replyRules } },
    });
  });

  it("suppresses a matching complete subject for local attention", async () => {
    const matcher = ReplyRuleMatcher.compile([{ source: "^No news\\.$", flags: "i" }]);
    const rules = [{ source: "^No news\\.$", flags: "i" }];
    const workspaceIds = ["workspace-1", "workspace-2"];
    const workspaces = new Map(
      workspaceIds.map((workspaceId) => [
        workspaceId,
        createPersistedWorkspaceRecord({
          workspaceId,
          projectId: "project-1",
          cwd: "/tmp/shared-workspace",
          kind: "directory",
          displayName: "Project",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      ]),
    );
    const workspaceRegistry = createStub<WorkspaceRegistry>({
      subscribeToMutations: () => () => {},
      get: vi.fn(async (workspaceId) => workspaces.get(workspaceId) ?? null),
    });
    const { server, pushNotifications } = createServer(
      {
        getAgent: vi.fn((agentId: string) => ({
          config: { title: null },
          cwd: "/tmp/shared-workspace",
          workspaceId: agentId === "agent-2" ? "workspace-2" : "workspace-1",
          pendingPermissions: new Map(),
        })),
      },
      workspaceRegistry,
      {
        getReplyRules: () => rules,
        matchesReplyRules: (subject: Parameters<typeof matcher.matches>[0]) =>
          matcher.matches(subject),
      },
    );
    const ws = connectClient(server, {
      deviceType: "web",
      appVisible: false,
      focusedAgentId: null,
      lastActivityAt: new Date(),
    });

    for (const agentId of ["agent-1", "agent-2"]) {
      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId,
        provider: "claude",
        reason: "finished",
        attentionTimestamp: new Date(),
        completionSubject: {
          turnId: `turn-${agentId}`,
          text: "No news.",
          completeness: "complete",
        },
      });
    }

    const events = ws.send.mock.calls.map(([raw]) => {
      expect(typeof raw).toBe("string");
      if (typeof raw !== "string") throw new Error("Expected string WebSocket frame");
      return JSON.parse(raw).message.payload.event;
    });
    expect(
      events.map((event) => [
        event.shouldNotify,
        event.notification.data.workspaceId,
        event.notification.data.agentId,
      ]),
    ).toEqual([
      [false, "workspace-1", "agent-1"],
      [false, "workspace-2", "agent-2"],
    ]);
    expect(workspaceRegistry.get).toHaveBeenCalledWith("workspace-1");
    expect(workspaceRegistry.get).toHaveBeenCalledWith("workspace-2");
    expect(pushNotifications.sent).toEqual([]);
  });

  it("reads the current rule matcher after asynchronous notification lookups", async () => {
    let resolveWorkspace: (workspace: null) => void = () => undefined;
    const workspaceRegistry = createStub<WorkspaceRegistry>({
      subscribeToMutations: () => () => {},
      get: vi.fn(
        () =>
          new Promise<null>((resolve) => {
            resolveWorkspace = resolve;
          }),
      ),
    });
    let rules: Array<{ source: string; flags: string }> = [];
    let matcher = ReplyRuleMatcher.compile(rules);
    const store = {
      getReplyRules: () => rules,
      matchesReplyRules: (subject: Parameters<typeof matcher.matches>[0]) =>
        matcher.matches(subject),
    };
    const { server, pushNotifications } = createServer(undefined, workspaceRegistry, store);
    const decision = asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
      completionSubject: {
        turnId: "turn-1",
        text: "No news.",
        completeness: "complete",
      },
    });
    await vi.waitFor(() => expect(workspaceRegistry.get).toHaveBeenCalledWith(WORKSPACE_ID));

    rules = [{ source: "^No news\\.$", flags: "i" }];
    matcher = ReplyRuleMatcher.compile(rules);
    resolveWorkspace(null);
    await decision;

    expect(pushNotifications.sent).toEqual([]);
  });

  it("does not fall back to latest assistant text when the completion subject is missing", async () => {
    const matcher = ReplyRuleMatcher.compile([{ source: "^No news\\.$", flags: "i" }]);
    const { server, pushNotifications, logger } = createServer(
      { getLastAssistantMessage: vi.fn(async () => "No news.") },
      undefined,
      {
        getReplyRules: () => [{ source: "^No news\\.$", flags: "i" }],
        matchesReplyRules: (subject: Parameters<typeof matcher.matches>[0]) =>
          matcher.matches(subject),
      },
    );

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(pushNotifications.sent).toHaveLength(1);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: "reply_rule_match_fail_open", reason: "missing_subject" }),
      "Reply-rule evaluation failed open",
    );
    const serializedLogs = JSON.stringify(logger.info.mock.calls);
    expect(serializedLogs).not.toContain("No news.");
    expect(serializedLogs).not.toContain("^No news");
  });

  it("sends push notifications regardless of UI label presence", async () => {
    const getLastAssistantMessage = vi.fn(async () => "Done.");
    const { server, pushNotifications } = createServer({
      getAgent: vi.fn(() => ({
        config: { title: null },
        cwd: "/tmp/worktree",
        workspaceId: WORKSPACE_ID,
        labels: {},
        pendingPermissions: new Map(),
      })),
      getLastAssistantMessage,
    });

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-2",
      provider: "claude",
      reason: "finished",
      finishedTurnId: "turn-2",
      attentionTimestamp: new Date(),
    });

    expect(pushNotifications.sent).toHaveLength(1);
    expect(getLastAssistantMessage).toHaveBeenCalledWith("agent-2", "turn-2");
  });

  it("routes a hidden stale focused browser tab's notification to the present Electron web client", async () => {
    const { server, pushNotifications } = createServer();
    const nowMs = Date.now();
    const electronWs = connectClient(server, {
      deviceType: "web",
      appVisible: false,
      focusedAgentId: "agent-Y",
      lastActivityAt: new Date(nowMs - 5_000),
    });
    const firefoxWs = connectClient(server, {
      deviceType: "web",
      appVisible: false,
      focusedAgentId: "agent-X",
      lastActivityAt: new Date(nowMs - 300_000),
    });

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-X",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(readAttentionRequiredMessage(electronWs).shouldNotify).toBe(true);
    expect(readAttentionRequiredMessage(firefoxWs).shouldNotify).toBe(false);
    expect(pushNotifications.sent).toEqual([]);
  });

  it("pushes non-error attention when the only connected client has never sent a heartbeat", async () => {
    const { server, pushNotifications } = createServer();
    const ws = connectClient(server, null);

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-no-heartbeat",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(readAttentionRequiredMessage(ws).shouldNotify).toBe(false);
    expect(pushNotifications.sent).toHaveLength(1);
  });

  it("pushes error attention with agent error NotificationKind when the only connected client has never sent a heartbeat", async () => {
    const { server, pushNotifications } = createServer();
    const ws = connectClient(server, null);

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-no-heartbeat",
      provider: "claude",
      reason: "error",
      attentionTimestamp: new Date(),
    });

    expect(readAttentionRequiredMessage(ws).shouldNotify).toBe(false);
    expect(pushNotifications.sentWithKind).toEqual([
      {
        payload: {
          title: "❗️ Agent needs attention",
          body: "Encountered an error.",
          data: {
            serverId: "srv-test",
            workspaceId: WORKSPACE_ID,
            agentId: "agent-no-heartbeat",
            reason: "error",
          },
        },
        kind: { kind: "agent", reason: "error" },
      },
    ]);
  });

  it("filters agent finished, permission, and error pushes per token preferences", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-ws-agent-prefs-"));
    try {
      const deliveries: Array<{ tokens: string[]; payload: PushPayload }> = [];
      const realPush = createPushNotifications({
        logger: createStub<pino.Logger>(createLogger()),
        filePath: path.join(home, "push-tokens.json"),
        deliver: async (tokens, payload) => {
          deliveries.push({ tokens, payload });
        },
      });
      // Phone A: explicit default preferences (permission: true, error: true, finished: false)
      realPush.renew(
        "ExponentPushToken[phone-default]",
        undefined,
        DEFAULT_NOTIFICATION_PREFERENCES,
      );
      // Phone B: finished enabled, error disabled
      realPush.renew("ExponentPushToken[phone-finished-only]", undefined, {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        events: {
          ...DEFAULT_NOTIFICATION_PREFERENCES.events,
          agentPermission: false,
          agentError: false,
          agentFinished: true,
        },
      });

      const { server } = createServer(undefined, undefined, undefined, null, {}, realPush);

      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: new Date(1_000),
      });
      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "permission",
        attentionTimestamp: new Date(2_000),
      });
      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "error",
        attentionTimestamp: new Date(3_000),
      });

      expect(deliveries.map((d) => ({ tokens: d.tokens, reason: d.payload.data.reason }))).toEqual([
        { tokens: ["ExponentPushToken[phone-finished-only]"], reason: "finished" },
        { tokens: ["ExponentPushToken[phone-default]"], reason: "permission" },
        { tokens: ["ExponentPushToken[phone-default]"], reason: "error" },
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("notifies once while an agent's finish stays unread", async () => {
    const { server, pushNotifications } = createServer();
    const broadcast = (attentionTimestamp: Date) =>
      asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "finished",
        attentionTimestamp,
      });
    const firstUnreadFinish = new Date(1_000);

    await broadcast(firstUnreadFinish);
    await broadcast(firstUnreadFinish);
    await broadcast(firstUnreadFinish);
    expect(pushNotifications.sent).toHaveLength(1);

    // After the user reads the agent (or marks it unread), its next unread finish is new.
    await broadcast(new Date(2_000));
    expect(pushNotifications.sent).toHaveLength(2);
  });

  it("notifies a repeated finish when the user had the agent on screen for the first one", async () => {
    const { server, pushNotifications } = createServer();
    const activity = {
      deviceType: "web" as const,
      appVisible: true,
      focusedAgentId: "agent-1" as string | null,
      lastActivityAt: new Date(),
    };
    connectClient(server, activity);
    const unreadFinish = new Date(1_000);
    const broadcast = () =>
      asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: unreadFinish,
      });

    await broadcast();
    expect(pushNotifications.sent).toEqual([]);

    // The user leaves; the agent keeps finishing turns it starts on its own.
    activity.appVisible = false;
    activity.focusedAgentId = null;
    activity.lastActivityAt = new Date(Date.now() - 600_000);
    await broadcast();
    await broadcast();
    expect(pushNotifications.sent).toHaveLength(1);
  });

  it("bounds notifiedUnreadFinishAt and clears entries when an agent is evicted", async () => {
    const { server, pushNotifications } = createServer();
    const internals = asInternals<
      WebSocketServerInternals & {
        notifiedUnreadFinishAt: { size: number };
      }
    >(server);
    const serverWithEvict = server as unknown as {
      evictAgentNotificationState?: (agentId: string) => void;
    };

    const unreadFinish = new Date(1_000);
    const CAP = 2048;
    for (let i = 0; i < CAP + 5; i++) {
      await internals.broadcastAgentAttention({
        agentId: `agent-${i}`,
        provider: "claude",
        reason: "finished",
        attentionTimestamp: unreadFinish,
      });
    }
    expect(internals.notifiedUnreadFinishAt.size).toBe(CAP);
    expect(pushNotifications.sent).toHaveLength(CAP + 5);

    // Most recent agent is still deduplicated.
    await internals.broadcastAgentAttention({
      agentId: `agent-${CAP + 4}`,
      provider: "claude",
      reason: "finished",
      attentionTimestamp: unreadFinish,
    });
    expect(pushNotifications.sent).toHaveLength(CAP + 5);

    // Oldest agent was evicted by the cap, so re-broadcasting notifies again.
    await internals.broadcastAgentAttention({
      agentId: "agent-0",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: unreadFinish,
    });
    expect(pushNotifications.sent).toHaveLength(CAP + 6);

    // Explicit lifecycle eviction removes the agent immediately.
    serverWithEvict.evictAgentNotificationState?.(`agent-${CAP + 4}`);
    expect(internals.notifiedUnreadFinishAt.size).toBe(CAP - 1);
    await internals.broadcastAgentAttention({
      agentId: `agent-${CAP + 4}`,
      provider: "claude",
      reason: "finished",
      attentionTimestamp: unreadFinish,
    });
    expect(pushNotifications.sent).toHaveLength(CAP + 7);
  });
  it.each(["finished", "permission"] as const)(
    "reads current workspace mute after asynchronous routing for %s attention and preserves source events",
    async (reason) => {
      let resolveAssistantMessage: (message: string | null) => void = () => undefined;
      const assistantMessage = new Promise<string | null>((resolve) => {
        resolveAssistantMessage = resolve;
      });
      const agent = { workspaceId: WORKSPACE_ID, pendingPermissions: new Map() };
      const workspace = createPersistedWorkspaceRecord({
        workspaceId: WORKSPACE_ID,
        projectId: "project-1",
        cwd: "/tmp/shared-workspace",
        kind: "directory",
        displayName: "Project",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        notifications: "on",
      });
      const workspaces = new Map<string, PersistedWorkspaceRecord>([[WORKSPACE_ID, workspace]]);
      const workspaceRegistry = createStub<WorkspaceRegistry>({
        subscribeToMutations: () => () => {},
        get: vi.fn(async (workspaceId) => workspaces.get(workspaceId) ?? null),
      });
      const getLastAssistantMessage = vi.fn(() => assistantMessage);
      const { server, pushNotifications } = createServer(
        {
          getAgent: vi.fn(() => agent),
          getLastAssistantMessage,
        },
        workspaceRegistry,
      );
      const activity = {
        deviceType: "web" as const,
        focusedAgentId: null,
        lastActivityAt: new Date(),
        appVisible: false,
      };
      let resolveSubscription: (subscribed: boolean) => void = () => undefined;
      const subscription = new Promise<boolean>((resolve) => {
        resolveSubscription = resolve;
      });
      const routedWorkspaceIds: Array<string | undefined> = [];
      const legacyWs = connectClient(server, activity, {
        subscribe: async (routedAgent) => {
          routedWorkspaceIds.push(routedAgent.workspaceId);
          return subscription;
        },
      });
      const secondLegacyWs = connectClient(server, activity, {
        subscribe: async (routedAgent) => {
          routedWorkspaceIds.push(routedAgent.workspaceId);
          return true;
        },
      });
      const modernWs = connectClient(server, activity, { modern: true });
      const broadcast = asInternals<WebSocketServerInternals>(server).broadcastAgentAttention;
      const pendingBroadcast = broadcast.call(server, {
        agentId: "agent-1",
        provider: "claude",
        reason,
        ...(reason === "finished" ? { finishedTurnId: "turn-mute" } : {}),
        attentionTimestamp: new Date(),
      });

      await vi.waitFor(() => expect(routedWorkspaceIds).toHaveLength(1));
      agent.workspaceId = "workspace-on";
      const mute = () => workspaces.set(WORKSPACE_ID, { ...workspace, notifications: "off" });
      // Permissions have no assistant lookup. Mute while subscription resolution is pending.
      if (reason === "permission") mute();
      resolveSubscription(true);
      if (reason === "finished") {
        await vi.waitFor(() =>
          expect(getLastAssistantMessage).toHaveBeenCalledWith("agent-1", "turn-mute"),
        );
        mute();
        resolveAssistantMessage("Done.");
      }
      await pendingBroadcast;

      expect(workspaceRegistry.get).toHaveBeenCalledWith(WORKSPACE_ID);
      expect(pushNotifications.sent).toEqual([]);
      const legacyPayload = readAttentionRequiredMessage(legacyWs);
      const secondLegacyPayload = readAttentionRequiredMessage(secondLegacyWs);
      const modernPayload = readModernAttentionPayload(server, modernWs);
      expect(routedWorkspaceIds).toEqual([WORKSPACE_ID, WORKSPACE_ID]);
      expect(legacyPayload.shouldNotify).toBe(false);
      expect(legacyPayload.notification.data.workspaceId).toBe(WORKSPACE_ID);
      expect(secondLegacyPayload.notification.data.workspaceId).toBe(WORKSPACE_ID);
      expect(modernPayload?.shouldNotify).toBe(false);
      expect(modernPayload?.notification.data.workspaceId).toBe(WORKSPACE_ID);
    },
  );
});

it("an old broadcast keeps its exact committed episode across a read and newer finish", async () => {
  const issuedAt = Date.now();
  const a = {
    agentId: "agent-1",
    lane: "attention" as const,
    episodeId: "11111111-1111-4111-8111-111111111111",
    issuedAt,
    expiresAt: issuedAt + 60000,
  };
  const b = { ...a, episodeId: "22222222-2222-4222-8222-222222222222" };
  let release: (episodes: (typeof a)[]) => void = () => undefined;
  const sourceCommit = new Promise<(typeof a)[]>((resolve) => {
    release = resolve;
  });
  const applySnapshot = vi.fn(() => sourceCommit);
  const active = vi.fn(async () => [a]);
  const { server, pushNotifications } = createServer(undefined, undefined, undefined, null, {
    applySnapshot,
    notificationLifecycle: {
      subscribe: () => () => {},
      pending: async () => [],
      active,
      delivered: async () => {},
    },
  });
  const broadcast = asInternals<WebSocketServerInternals>(server).broadcastAgentAttention;
  const pending = broadcast.call(server, {
    agentId: "agent-1",
    provider: "claude",
    reason: "finished",
    attentionTimestamp: new Date(1_000),
  });
  expect(applySnapshot).toHaveBeenCalledOnce();
  // A was cleared and a new unread B now exists before A's continuation is resumed.
  active.mockResolvedValue([b]);
  release([a]);
  await pending;
  expect(pushNotifications.sent).toHaveLength(1);
  expect(pushNotifications.sent[0]!.lifecycle?.episodeId).toBe(a.episodeId);
  expect(active).not.toHaveBeenCalled();
});

it("shutdown drains an admitted attention snapshot and refuses late publication", async () => {
  let release!: () => void;
  const snapshot = new Promise<[]>((resolve) => {
    release = () => resolve([]);
  });
  const applySnapshot = vi.fn(() => snapshot);
  const { server, pushNotifications } = createServer(undefined, undefined, undefined, null, {
    applySnapshot,
  });
  const broadcast = asInternals<WebSocketServerInternals>(server).broadcastAgentAttention;
  const publication = broadcast.call(server, {
    agentId: "agent-1",
    provider: "claude",
    reason: "finished",
    attentionTimestamp: new Date(1_000),
  });
  expect(applySnapshot).toHaveBeenCalledOnce();
  let closed = false;
  const closing = server.close().then(() => {
    closed = true;
    return undefined;
  });
  try {
    await Promise.resolve();
    await Promise.resolve();
    expect(closed).toBe(false);
  } finally {
    release();
    await Promise.all([publication, closing]);
  }
  expect(pushNotifications.sent).toEqual([]);
  await broadcast.call(server, {
    agentId: "agent-1",
    provider: "claude",
    reason: "finished",
    attentionTimestamp: new Date(1_000),
  });
  expect(applySnapshot).toHaveBeenCalledOnce();
});

it("shutdown prevents an attention send paused after snapshot persistence", async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const assistant = new Promise<null>((resolve) => {
    release = () => resolve(null);
  });
  const { server, pushNotifications } = createServer({
    getLastAssistantMessage: () => {
      entered();
      return assistant;
    },
  });
  const publication = asInternals<WebSocketServerInternals>(server).broadcastAgentAttention.call(
    server,
    {
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(1_000),
    },
  );
  await started;
  try {
    await server.close();
  } finally {
    release();
    await publication;
  }
  expect(pushNotifications.sent).toEqual([]);
});

it("shutdown aborts and drains a resolution without acknowledging its durable outbox entry", async () => {
  const episode = {
    agentId: "agent-1",
    lane: "attention" as const,
    episodeId: "11111111-1111-4111-8111-111111111111",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60000,
  };
  const pending = vi.fn(async () => [] as (typeof episode)[]);
  const delivered = vi.fn(async () => {});
  const { server } = createServer(undefined, undefined, undefined, null, {
    notificationLifecycle: {
      subscribe: () => () => {},
      pending,
      active: async () => [],
      delivered,
    },
  });
  const internals = asInternals<{
    notificationDelivery: NotificationDelivery;
    pushNotifications: {
      resolveLifecycle(server: string, episode: unknown, signal?: AbortSignal): Promise<boolean>;
    };
  }>(server);
  await internals.notificationDelivery.flushResolutions();
  let release!: (accepted: boolean) => void;
  let entered!: () => void;
  let signal: AbortSignal | undefined;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  internals.pushNotifications.resolveLifecycle = async (_server, _episode, abort) => {
    signal = abort;
    entered();
    return new Promise<boolean>((resolve) => {
      release = resolve;
      abort?.addEventListener("abort", () => resolve(false), { once: true });
    });
  };
  pending.mockResolvedValue([episode]);
  const drain = internals.notificationDelivery.flushResolutions();
  await started;
  const closing = server.close();
  try {
    expect(signal?.aborted).toBe(true);
  } finally {
    release(false);
    await Promise.all([closing, drain]);
  }
  expect(delivered).not.toHaveBeenCalled();
  expect(await pending()).toEqual([episode]);
});

it("shutdown waits for an already launched attention send to acknowledge cancellation", async () => {
  const { server, pushNotifications } = createServer();
  let release!: () => void;
  let entered!: () => void;
  let signal: AbortSignal | undefined;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  vi.spyOn(pushNotifications, "send").mockImplementation((_payload, abort) => {
    signal = abort;
    entered();
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  const publication = asInternals<WebSocketServerInternals>(server).broadcastAgentAttention.call(
    server,
    {
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(1_000),
    },
  );
  await started;
  let closed = false;
  const closing = server.close().then(() => {
    closed = true;
    return undefined;
  });
  try {
    await Promise.resolve();
    await Promise.resolve();
    expect(signal?.aborted).toBe(true);
    expect(closed).toBe(false);
  } finally {
    release();
    await Promise.all([publication, closing]);
  }
});

it("retries a failed lifecycle drain and shares an in-flight retry", async () => {
  const episode = {
    agentId: "agent-1",
    lane: "attention" as const,
    episodeId: "11111111-1111-4111-8111-111111111111",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
  const pending = vi.fn(async () => [] as (typeof episode)[]);
  const delivered = vi.fn(async () => {});
  const { server } = createServer(undefined, undefined, undefined, null, {
    notificationLifecycle: {
      subscribe: () => () => {},
      pending,
      active: async () => [],
      delivered,
    },
  });
  const internals = asInternals<{
    notificationDelivery: NotificationDelivery;
    pushNotifications: {
      resolveLifecycle(serverId: string, episode: unknown, signal?: AbortSignal): Promise<boolean>;
    };
  }>(server);
  const delivery = internals.notificationDelivery;
  await delivery.flushResolutions();
  const failure = new Error("delivery unavailable");
  const resolveLifecycle = vi.fn(async () => true).mockRejectedValueOnce(failure);
  internals.pushNotifications.resolveLifecycle = resolveLifecycle;
  pending.mockResolvedValue([episode]);
  try {
    await expect(delivery.flushResolutions()).rejects.toBe(failure);
    expect(delivered).not.toHaveBeenCalled();
    let entered!: () => void;
    let release!: (accepted: boolean) => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const response = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    resolveLifecycle.mockImplementationOnce(() => {
      entered();
      return response;
    });
    const retry = delivery.flushResolutions();
    expect(delivery.flushResolutions()).toBe(retry);
    await started;
    release(true);
    await retry;
    expect(resolveLifecycle).toHaveBeenCalledTimes(2);
    expect(delivered).toHaveBeenCalledExactlyOnceWith(episode.episodeId);
  } finally {
    await server.close();
  }
});
