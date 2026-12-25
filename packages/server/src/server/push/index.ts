import type { NotificationEpisode } from "./lifecycle-store.js";
import type pino from "pino";
import {
  normalizeNotificationPreferences,
  shouldDeliverNotification,
  type NotificationKind,
  type NotificationPreferences,
  type NotificationPreferencesInput,
} from "@getpaseo/protocol/notification-preferences";

import { PushService, type PushDeliveryOutcome, type PushPayload } from "./push-service.js";
import { PushTokenStore } from "./token-store.js";

export type { PushDeliveryOutcome, PushPayload };

const PUSH_TOKEN_LEASE_MS = 48 * 60 * 60 * 1000;

// COMPAT(pushNotificationPreferences): added in v0.18.0, remove after 2027-06-01.
// Mobile apps predating notification preferences cannot opt back into finished pushes, so
// tokens registered without explicit preferences retain the pre-v0.18 push filter.
const LEGACY_PUSH_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  enabled: true,
  events: {
    agentPermission: true,
    agentError: false,
    agentFinished: true,
    terminalNeedsInput: true,
    terminalFinished: true,
  },
  plugins: {
    enabled: true,
    muted: [],
  },
};

export interface PushNotifications {
  renew(
    token: string,
    registrationId?: string | null,
    preferences?: NotificationPreferencesInput,
  ): void;
  resolveLifecycle?(
    serverId: string,
    episode: NotificationEpisode,
    signal?: AbortSignal,
  ): Promise<boolean>;
  revoke(token: string): void;
  send(payload: PushPayload, signal?: AbortSignal, kind?: NotificationKind): Promise<void>;
  /** Send to one registered device and report Expo's answer. */
  sendTest(token: string, payload: PushPayload): Promise<PushDeliveryOutcome>;
  /** Send to every registered device that has notifications on, and report each answer. */
  sendTestToDevices(payload: PushPayload): Promise<PushDeviceTestResult[]>;
}

export interface PushDeviceTestResult {
  /** The last characters of the push token, so the token itself stays on the host. */
  tokenSuffix: string;
  outcome: PushDeliveryOutcome["outcome"] | "disabled";
  error?: string;
}

/** Expo quotes the token in some refusals. */
function redactToken(message: string, token: string): string {
  const id = token.match(/\[(.+)\]$/)?.[1] ?? token;
  return message.replaceAll(token, "this device").replaceAll(id, "this device");
}

export type PushNotificationSender = Pick<PushNotifications, "send">;

export function createPushNotifications(options: {
  logger: pino.Logger;
  filePath: string;
  now?: () => number;
  deliver?: (tokens: string[], payload: PushPayload, signal?: AbortSignal) => Promise<void>;
  deliverOne?: (token: string, payload: PushPayload) => Promise<PushDeliveryOutcome>;
}): PushNotifications {
  const now = options.now ?? Date.now;
  const store = new PushTokenStore(options.logger, options.filePath, now, PUSH_TOKEN_LEASE_MS);
  const service = new PushService({
    logger: options.logger,
    revokeToken: (token) => store.revokeToken(token),
  });
  const deliver =
    options.deliver ??
    ((tokens: string[], payload: PushPayload, signal?: AbortSignal) =>
      service.sendPush(tokens, payload, signal));
  const deliverOne =
    options.deliverOne ??
    ((token: string, payload: PushPayload) => service.sendOne(token, payload));

  return {
    renew(token, registrationId, preferences) {
      store.renewToken(token, registrationId, preferences);
    },
    revoke(token) {
      store.revokeToken(token);
    },
    async send(payload, signal, kind) {
      if (signal?.aborted) return;
      const subscriptions = store.getActiveSubscriptions().filter((entry) => {
        const preferences =
          entry.preferences !== undefined
            ? normalizeNotificationPreferences(entry.preferences)
            : LEGACY_PUSH_NOTIFICATION_PREFERENCES;
        return kind ? shouldDeliverNotification(preferences, kind) : preferences.enabled;
      });
      // Only explicitly capable Android registrations receive app-owned payloads.
      const managedKind =
        typeof payload.data?.serverId === "string" &&
        typeof payload.data.agentId === "string" &&
        (payload.data.reason === "finished" || payload.data.reason === "permission");
      const legacy = subscriptions.filter((sub) => !sub.registrationId || !managedKind);
      if (legacy.length)
        await deliver(
          legacy.map((sub) => sub.token),
          payload,
          signal,
        );
      if (payload.lifecycle && typeof payload.data?.serverId === "string") {
        const managed = subscriptions.filter(
          (sub): sub is typeof sub & { registrationId: string } => !!sub.registrationId,
        );
        if (
          !(await service.sendLifecycle(
            managed,
            payload.data.serverId,
            payload.lifecycle,
            payload,
            signal,
          ))
        )
          throw new Error("Expo did not accept managed alert");
      }
    },
    resolveLifecycle(serverId, episode, signal) {
      const subscriptions = store
        .getActiveSubscriptions()
        .filter((sub): sub is typeof sub & { registrationId: string } => !!sub.registrationId);
      return service.sendLifecycle(subscriptions, serverId, episode, undefined, signal);
    },
    sendTest(token, payload) {
      return deliverOne(token, payload);
    },
    sendTestToDevices(payload) {
      return Promise.all(
        store.getActiveSubscriptions().map(async ({ token, preferences }) => {
          const tokenSuffix = token.replace(/\]$/, "").slice(-6);
          // A real notification would never reach this device, so a test must not either.
          if (preferences && !normalizeNotificationPreferences(preferences).enabled)
            return { tokenSuffix, outcome: "disabled" as const };
          const result = await deliverOne(token, payload);
          return result.outcome === "failed"
            ? { tokenSuffix, outcome: result.outcome, error: redactToken(result.error, token) }
            : { tokenSuffix, outcome: result.outcome };
        }),
      );
    },
  };
}
