import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";

import { createPushNotifications } from "./index.js";

function createLogger(): pino.Logger {
  const logger = {
    child: () => logger,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return logger as unknown as pino.Logger;
}

describe("push notifications", () => {
  const homes: string[] = [];

  afterEach(() => {
    for (const home of homes.splice(0)) {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an offline device stops receiving notifications after 48 hours", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const filePath = path.join(home, "push-tokens.json");
    let now = Date.parse("2026-08-10T00:00:00.000Z");
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath,
      now: () => now,
      deliver: async (tokens) => deliveries.push(tokens),
    });

    pushNotifications.renew("ExponentPushToken[offline-device]");
    now += 48 * 60 * 60 * 1000;
    await pushNotifications.send({ title: "Agent finished", body: "Done" });

    expect(deliveries).toEqual([]);
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({ subscriptions: [] });
  });

  test("a device test skips devices that turned notifications off and shortens tokens", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const delivered: string[] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      deliverOne: async (token) => {
        delivered.push(token);
        return token.includes("stale")
          ? { outcome: "failed", error: `"${token}" is not registered` }
          : { outcome: "accepted" };
      },
    });
    pushNotifications.renew("ExponentPushToken[on-aaaaaa]");
    pushNotifications.renew("ExponentPushToken[stale-bbbbbb]");
    pushNotifications.renew("ExponentPushToken[off-cccccc]", null, {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      enabled: false,
    });

    await expect(
      pushNotifications.sendTestToDevices({ title: "Paseo", body: "Test" }),
    ).resolves.toEqual([
      { tokenSuffix: "aaaaaa", outcome: "accepted" },
      { tokenSuffix: "bbbbbb", outcome: "failed", error: '"this device" is not registered' },
      { tokenSuffix: "cccccc", outcome: "disabled" },
    ]);
    expect(delivered).toEqual(["ExponentPushToken[on-aaaaaa]", "ExponentPushToken[stale-bbbbbb]"]);
  });

  test("online revocation stops notifications immediately", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      now: () => Date.parse("2026-08-10T00:00:00.000Z"),
      deliver: async (tokens) => deliveries.push(tokens),
    });

    pushNotifications.renew("ExponentPushToken[online-device]");
    pushNotifications.revoke("ExponentPushToken[online-device]");
    await pushNotifications.send({ title: "Agent finished", body: "Done" });

    expect(deliveries).toEqual([]);
  });

  test("tokens registered without preferences retain legacy push filtering while explicit defaults apply new defaults", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      now: () => Date.parse("2026-08-10T00:00:00.000Z"),
      deliver: async (tokens) => deliveries.push(tokens),
    });

    pushNotifications.renew("ExponentPushToken[legacy-device]");
    pushNotifications.renew(
      "ExponentPushToken[modern-device]",
      undefined,
      DEFAULT_NOTIFICATION_PREFERENCES,
    );

    // Legacy tokens keep finished pushes and skip error pushes; modern defaults flip that.
    await pushNotifications.send({ title: "Agent finished", body: "Done" }, undefined, {
      kind: "agent",
      reason: "finished",
    });
    expect(deliveries).toEqual([["ExponentPushToken[legacy-device]"]]);

    await pushNotifications.send(
      { title: "Agent needs attention", body: "Encountered an error." },
      undefined,
      { kind: "agent", reason: "error" },
    );
    expect(deliveries).toEqual([
      ["ExponentPushToken[legacy-device]"],
      ["ExponentPushToken[modern-device]"],
    ]);
  });

  test("per-token filtering delivers to eligible tokens and skips ineligible ones in the same send call", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      now: () => Date.parse("2026-08-10T00:00:00.000Z"),
      deliver: async (tokens) => deliveries.push(tokens),
    });

    const phoneAPrefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      events: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.events,
        agentFinished: true,
      },
      plugins: {
        enabled: true,
        muted: ["muted-on-a"],
      },
    };
    const phoneBPrefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      events: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.events,
        agentFinished: false,
      },
      plugins: {
        enabled: true,
        muted: [],
      },
    };
    const phoneCPrefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      enabled: false,
      events: {
        agentPermission: true,
        agentError: true,
        agentFinished: true,
        terminalNeedsInput: true,
        terminalFinished: true,
      },
    };

    pushNotifications.renew("ExponentPushToken[phone-a]", undefined, phoneAPrefs);
    pushNotifications.renew("ExponentPushToken[phone-b]", undefined, phoneBPrefs);
    pushNotifications.renew("ExponentPushToken[phone-c]", undefined, phoneCPrefs);

    await pushNotifications.send({ title: "Agent finished", body: "Done" }, undefined, {
      kind: "agent",
      reason: "finished",
    });
    expect(deliveries).toEqual([["ExponentPushToken[phone-a]"]]);

    await pushNotifications.send({ title: "Plugin alert", body: "Check failed" }, undefined, {
      kind: "plugin",
      pluginId: "muted-on-a",
    });
    expect(deliveries).toEqual([["ExponentPushToken[phone-a]"], ["ExponentPushToken[phone-b]"]]);
  });
});

test("only capable Android devices switch delivery ownership, without falling back on closed episodes", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "paseo-routing-"));
  const deliveries: string[][] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ data: [{ status: "ok", id: "ticket" }] })),
  );
  try {
    const push = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "tokens.json"),
      deliver: async (tokens) => {
        deliveries.push(tokens);
      },
    });
    push.renew("legacy");
    push.renew("managed", "11111111-1111-4111-8111-111111111111");
    const payload = {
      title: "Finished",
      body: "Done",
      data: { serverId: "host", agentId: "agent", reason: "finished" },
    };
    await push.send(payload);
    expect(deliveries).toEqual([["legacy"]]);
    expect(fetch).not.toHaveBeenCalled();
    const issuedAt = Date.now();
    await push.send({
      ...payload,
      lifecycle: {
        agentId: "agent",
        lane: "attention",
        episodeId: "22222222-2222-4222-8222-222222222222",
        issuedAt,
        expiresAt: issuedAt + 60000,
      },
    });
    expect(deliveries).toEqual([["legacy"], ["legacy"]]);
    const messages = JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]!.body));
    expect(messages[0].to).toBe("managed");
    expect(messages[0]).not.toHaveProperty("title");

    // An opted-in Android error is an ordinary push. The app-owned protocol
    // accepts finished/question alerts, even though errors also have a durable episode.
    push.renew("managed", "11111111-1111-4111-8111-111111111111", DEFAULT_NOTIFICATION_PREFERENCES);
    await push.send(
      {
        ...payload,
        title: "Agent needs attention",
        data: { ...payload.data, reason: "error" },
        lifecycle: {
          agentId: "agent",
          lane: "attention",
          episodeId: "33333333-3333-4333-8333-333333333333",
          issuedAt,
          expiresAt: issuedAt + 60000,
        },
      },
      undefined,
      { kind: "agent", reason: "error" },
    );
    expect(deliveries).toEqual([["legacy"], ["legacy"], ["managed"]]);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});
