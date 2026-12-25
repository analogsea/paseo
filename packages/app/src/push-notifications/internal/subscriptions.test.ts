import { QueryClient } from "@tanstack/react-query";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";
import type { ServerInfoStatusPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { ConnectionState } from "@getpaseo/client/internal/daemon-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDesktopBridge, createInMemoryKeyValueStorage } from "@/hooks/use-settings/fakes";
import {
  APP_SETTINGS_QUERY_KEY,
  DEFAULT_CLIENT_SETTINGS,
  saveAppSettings,
  type AppSettings,
  type SettingsDeps,
} from "@/hooks/use-settings/storage";
import { startSubscription } from "./subscriptions";
import type { PushNotificationClient } from "./types";

function createFakePushClient(options?: {
  isConnected?: boolean;
  pushNotificationPreferences?: boolean;
}) {
  let connected = options?.isConnected ?? true;
  let serverInfo: ServerInfoStatusPayload = {
    status: "server_info",
    serverId: "srv-test",
    hostname: "test-host",
    version: "0.18.0",
    ...(options?.pushNotificationPreferences !== undefined
      ? {
          features: {
            pushNotificationPreferences: options.pushNotificationPreferences,
          },
        }
      : {}),
  };

  const connectionListeners = new Set<(state: ConnectionState) => void>();
  const statusListeners = new Set<(message: SessionOutboundMessage) => void>();
  const registrations: Array<{
    token: string;
    preferencesProvided: boolean;
    preferences: NotificationPreferences | undefined;
  }> = [];

  const client: PushNotificationClient = {
    get isConnected() {
      return connected;
    },
    subscribe: () => () => undefined,
    syncNotificationLifecycle: async () => [],
    registerPushToken(
      token: string,
      _registrationId?: string,
      preferences?: NotificationPreferences,
    ) {
      registrations.push({
        token,
        preferencesProvided: arguments.length >= 2 && preferences !== undefined,
        preferences,
      });
    },
    async unregisterPushToken() {},
    getLastServerInfoMessage() {
      return serverInfo;
    },
    subscribeConnectionStatus(listener: (state: ConnectionState) => void) {
      connectionListeners.add(listener);
      return () => {
        connectionListeners.delete(listener);
      };
    },
    on(type: "status", handler: (message: SessionOutboundMessage) => void) {
      if (type === "status") {
        statusListeners.add(handler);
      }
      return () => {
        statusListeners.delete(handler);
      };
    },
  };

  return {
    client,
    registrations,
    setConnected(nextConnected: boolean) {
      connected = nextConnected;
      const state: ConnectionState = nextConnected
        ? { status: "connected" }
        : { status: "disconnected" };
      for (const listener of connectionListeners) {
        listener(state);
      }
    },
    emitServerInfo(nextFeatures?: ServerInfoStatusPayload["features"]) {
      serverInfo = {
        status: "server_info",
        serverId: "srv-test",
        hostname: "test-host",
        version: "0.18.0",
        ...(nextFeatures ? { features: nextFeatures } : {}),
      };
      const message: Extract<SessionOutboundMessage, { type: "status" }> = {
        type: "status",
        payload: serverInfo,
      };
      for (const listener of statusListeners) {
        listener(message);
      }
    },
  };
}

function makeSettingsEnv(initialNotifications?: NotificationPreferences): {
  queryClient: QueryClient;
  settingsDeps: SettingsDeps;
} {
  const queryClient = new QueryClient();
  const settings: AppSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    ...(initialNotifications ? { notifications: initialNotifications } : {}),
  };
  queryClient.setQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY, settings);
  const settingsDeps: SettingsDeps = {
    storage: createInMemoryKeyValueStorage(),
    desktop: createFakeDesktopBridge(),
  };
  return { queryClient, settingsDeps };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("startSubscription push notification preferences sync", () => {
  it("sends current notification preferences on connect when pushNotificationPreferences is supported", async () => {
    const fake = createFakePushClient({
      isConnected: true,
      pushNotificationPreferences: true,
    });
    const { queryClient, settingsDeps } = makeSettingsEnv();

    const stop = startSubscription({
      client: fake.client,
      serverId: "srv-test",
      queryClient,
      settingsDeps,
      resolveToken: async () => "ExponentPushToken[device-1]",
    });

    await flushMicrotasks();

    expect(fake.registrations).toEqual([
      {
        token: "ExponentPushToken[device-1]",
        preferencesProvided: true,
        preferences: DEFAULT_NOTIFICATION_PREFERENCES,
      },
    ]);

    stop();
  });

  it("re-syncs preferences immediately when AppSettings.notifications changes while connected", async () => {
    const fake = createFakePushClient({
      isConnected: true,
      pushNotificationPreferences: true,
    });
    const { queryClient, settingsDeps } = makeSettingsEnv();

    const stop = startSubscription({
      client: fake.client,
      serverId: "srv-test",
      queryClient,
      settingsDeps,
      resolveToken: async () => "ExponentPushToken[device-1]",
    });

    await flushMicrotasks();
    expect(fake.registrations).toHaveLength(1);

    const updatedPreferences: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      events: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.events,
        agentFinished: true,
      },
      plugins: {
        enabled: true,
        muted: ["ci-watchdog"],
      },
    };

    await saveAppSettings({
      queryClient,
      deps: settingsDeps,
      updates: { notifications: updatedPreferences },
    });

    expect(fake.registrations).toHaveLength(2);
    expect(fake.registrations[1]).toEqual({
      token: "ExponentPushToken[device-1]",
      preferencesProvided: true,
      preferences: updatedPreferences,
    });

    stop();
  });

  it("omits preferences against older daemons without pushNotificationPreferences", async () => {
    const fake = createFakePushClient({
      isConnected: true,
      pushNotificationPreferences: undefined,
    });
    const { queryClient, settingsDeps } = makeSettingsEnv();

    const stop = startSubscription({
      client: fake.client,
      serverId: "srv-test",
      queryClient,
      settingsDeps,
      resolveToken: async () => "ExponentPushToken[legacy-device]",
    });

    await flushMicrotasks();

    expect(fake.registrations).toEqual([
      {
        token: "ExponentPushToken[legacy-device]",
        preferencesProvided: false,
        preferences: undefined,
      },
    ]);

    await saveAppSettings({
      queryClient,
      deps: settingsDeps,
      updates: {
        notifications: {
          ...DEFAULT_NOTIFICATION_PREFERENCES,
          enabled: false,
        },
      },
    });

    for (const registration of fake.registrations) {
      expect(registration.preferencesProvided).toBe(false);
      expect(registration.preferences).toBeUndefined();
    }

    stop();
  });

  it("re-syncs preferences on reconnect and when server_info upgrades pushNotificationPreferences", async () => {
    const fake = createFakePushClient({
      isConnected: true,
      pushNotificationPreferences: false,
    });
    const { queryClient, settingsDeps } = makeSettingsEnv();

    const stop = startSubscription({
      client: fake.client,
      serverId: "srv-test",
      queryClient,
      settingsDeps,
      resolveToken: async () => "ExponentPushToken[upgrade-device]",
    });

    await flushMicrotasks();

    expect(fake.registrations).toEqual([
      {
        token: "ExponentPushToken[upgrade-device]",
        preferencesProvided: false,
        preferences: undefined,
      },
    ]);

    fake.emitServerInfo({ pushNotificationPreferences: true });

    expect(fake.registrations).toHaveLength(2);
    expect(fake.registrations[1]).toEqual({
      token: "ExponentPushToken[upgrade-device]",
      preferencesProvided: true,
      preferences: DEFAULT_NOTIFICATION_PREFERENCES,
    });

    fake.setConnected(false);
    fake.setConnected(true);

    expect(fake.registrations).toHaveLength(3);
    expect(fake.registrations[2]).toEqual({
      token: "ExponentPushToken[upgrade-device]",
      preferencesProvided: true,
      preferences: DEFAULT_NOTIFICATION_PREFERENCES,
    });

    stop();
  });
});

const notifications = vi.hoisted(() => ({
  getPermissionsAsync: vi.fn(),
  requestPermissionsAsync: vi.fn(),
  getExpoPushTokenAsync: vi.fn(),
  setNotificationChannelAsync: vi.fn(async () => null),
}));
const storage = vi.hoisted(() => new Map<string, string>());

vi.mock("expo-notifications", () => ({
  ...notifications,
  PermissionStatus: { GRANTED: "granted", DENIED: "denied", UNDETERMINED: "undetermined" },
  AndroidImportance: { DEFAULT: 3 },
}));
vi.mock("../background-lifecycle.native", () => ({
  prepareLifecycle: vi.fn(async () => undefined),
  removeLifecycleHost: vi.fn(async () => undefined),
  watchLifecycle: vi.fn(() => () => undefined),
}));
vi.mock("expo-constants", () => ({ default: { easConfig: { projectId: "project" } } }));
const appStateListeners = vi.hoisted(() => new Set<(state: string) => void>());
vi.mock("react-native", () => ({
  Platform: {
    OS: "android",
    select: (values: Record<string, unknown>) => values.android ?? values.default,
  },
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appStateListeners.add(listener);
      return { remove: () => appStateListeners.delete(listener) };
    },
  },
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => void storage.set(key, value),
    removeItem: async (key: string) => void storage.delete(key),
  },
}));

import { reregisterPushToken, usePushRegistrationStore } from "../registration";
import { prepareLifecycle, watchLifecycle } from "../background-lifecycle.native";

function fakeClient(connected: boolean) {
  const listeners = new Set<(state: { status: string }) => void>();
  const client = {
    isConnected: connected,
    getLastServerInfoMessage: () => ({ features: {} }),
    registerPushToken: vi.fn(),
    subscribeConnectionStatus: (listener: (state: { status: string }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setConnected(next: boolean) {
      client.isConnected = next;
      for (const listener of listeners) listener({ status: next ? "connected" : "disconnected" });
    },
  };
  return client;
}

describe("push subscription registration status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storage.clear();
    appStateListeners.clear();
    usePushRegistrationStore.setState({}, true);
    notifications.getPermissionsAsync.mockResolvedValue({ status: "granted", canAskAgain: true });
    notifications.getExpoPushTokenAsync.mockResolvedValue({ data: "ExponentPushToken[a]" });
  });

  it("reports a build without Firebase once per session instead of warning on every connect", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    notifications.getExpoPushTokenAsync.mockRejectedValue(
      new Error(
        "Unable to get Firebase Messaging instance. Did you configure `googleServicesFile`?",
      ),
    );

    const stops = [
      startSubscription({ client: fakeClient(true) as never, serverId: "a" }),
      startSubscription({ client: fakeClient(true) as never, serverId: "b" }),
    ];
    await expect
      .poll(() => usePushRegistrationStore.getState())
      .toMatchObject({ a: "failed", b: "failed" });

    expect(usePushRegistrationStore.getState()).toMatchObject({ a: "failed", b: "failed" });
    expect(info.mock.calls).toEqual([
      ["[paseo-agent] push register status=unavailable reason=firebase-not-configured"],
    ]);
    expect(warn).not.toHaveBeenCalled();
    for (const stop of stops) stop();

    notifications.getExpoPushTokenAsync.mockRejectedValue(
      new Error("Firebase Installations Service is unavailable"),
    );
    const stop = startSubscription({ client: fakeClient(true) as never, serverId: "c" });
    await expect.poll(() => usePushRegistrationStore.getState().c).toBe("failed");
    expect(warn).toHaveBeenCalledTimes(1);
    stop();
    info.mockRestore();
    warn.mockRestore();
  });

  it("follows the connection once the token resolves", async () => {
    const client = fakeClient(false);
    const stop = startSubscription({ client: client as never, serverId: "host" });
    await expect.poll(() => usePushRegistrationStore.getState().host).toBe("not-connected");
    expect(usePushRegistrationStore.getState().host).toBe("not-connected");

    client.setConnected(true);
    expect(usePushRegistrationStore.getState().host).toBe("sent");
    expect(client.registerPushToken).toHaveBeenCalledWith("ExponentPushToken[a]");

    stop();
    expect(usePushRegistrationStore.getState().host).toBeUndefined();
  });

  it("retries a missing permission when the app returns from system settings", async () => {
    notifications.getPermissionsAsync.mockResolvedValue({ status: "denied", canAskAgain: false });
    startSubscription({ client: fakeClient(true) as never, serverId: "host" });
    await expect.poll(() => usePushRegistrationStore.getState().host).toBe("no-permission");
    notifications.getPermissionsAsync.mockResolvedValue({ status: "granted", canAskAgain: true });

    for (const listener of appStateListeners) listener("active");
    await expect.poll(() => usePushRegistrationStore.getState().host).toBe("sent");

    expect(usePushRegistrationStore.getState().host).toBe("sent");
  });

  it("never prompts for notification access when the app returns to the foreground", async () => {
    notifications.getPermissionsAsync.mockResolvedValue({ status: "denied", canAskAgain: true });
    notifications.requestPermissionsAsync.mockResolvedValue({
      status: "denied",
      canAskAgain: true,
    });
    startSubscription({ client: fakeClient(true) as never, serverId: "host" });
    await expect.poll(() => usePushRegistrationStore.getState().host).toBe("no-permission");
    notifications.requestPermissionsAsync.mockClear();
    const permissionChecks = notifications.getPermissionsAsync.mock.calls.length;

    for (const listener of appStateListeners) listener("active");
    await expect
      .poll(() => notifications.getPermissionsAsync)
      .toHaveBeenCalledTimes(permissionChecks + 1);
    await notifications.getPermissionsAsync.mock.results.at(-1)?.value;

    expect(notifications.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(usePushRegistrationStore.getState().host).toBe("no-permission");
  });

  it("reports a missing permission, then re-registers on request", async () => {
    notifications.getPermissionsAsync.mockResolvedValue({ status: "denied", canAskAgain: false });
    const client = fakeClient(true);
    startSubscription({ client: client as never, serverId: "host" });
    await expect.poll(() => usePushRegistrationStore.getState().host).toBe("no-permission");
    expect(usePushRegistrationStore.getState().host).toBe("no-permission");

    notifications.getPermissionsAsync.mockResolvedValue({ status: "granted", canAskAgain: true });
    reregisterPushToken("host");
    await expect.poll(() => usePushRegistrationStore.getState().host).toBe("sent");
    expect(usePushRegistrationStore.getState().host).toBe("sent");
  });

  it("negotiates managed delivery when a cold disconnected subscription later connects", async () => {
    const client = fakeClient(false);
    vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue({
      features: { androidNotificationLifecycle: true },
    });
    vi.mocked(prepareLifecycle).mockResolvedValue("11111111-1111-4111-8111-111111111111");
    const stop = startSubscription({ client: client as never, serverId: "reconnect" });
    await expect.poll(() => usePushRegistrationStore.getState().reconnect).toBe("not-connected");
    expect(client.registerPushToken).not.toHaveBeenCalled();
    client.setConnected(true);
    await expect.poll(() => client.registerPushToken).toHaveBeenCalled();
    expect(client.registerPushToken).toHaveBeenCalledWith(
      "ExponentPushToken[a]",
      "11111111-1111-4111-8111-111111111111",
    );
    expect(watchLifecycle).toHaveBeenCalled();
    stop();
    vi.mocked(prepareLifecycle).mockResolvedValue(undefined);
  });
});

describe("the notifications=skip agent switch", () => {
  it("leaves the permission unasked in a build with agent switches", async () => {
    vi.resetModules();
    vi.stubEnv("EXPO_PUBLIC_PASEO_AGENT_SWITCHES", "1");
    vi.doMock("@/diagnostics/agent-switches-source", () => ({
      takeLaunchSwitches: () => ({ notifications: "skip" }),
      addSwitchesListener: () => {},
    }));
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    notifications.getPermissionsAsync.mockResolvedValue({ status: "denied", canAskAgain: true });
    const fresh = await import("./subscriptions");

    fresh.startSubscription({ client: fakeClient(true) as never, serverId: "host" });
    await expect
      .poll(() => info.mock.calls.flat())
      .toContain("[paseo-agent] push prompt status=skipped reason=debug-switch");

    expect(notifications.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(info.mock.calls.map(([line]) => line)).toContain(
      "[paseo-agent] push prompt status=skipped reason=debug-switch",
    );
    vi.unstubAllEnvs();
    vi.doUnmock("@/diagnostics/agent-switches-source");
    info.mockRestore();
  });
});
