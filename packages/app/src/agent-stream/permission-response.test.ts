import { DaemonRpcError } from "@getpaseo/client";
import { afterEach, expect, test, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import type { PendingPermission } from "@/types/shared";
import {
  hasLegacyPermissionAttempt,
  reconcileLegacyPermissionCard,
  retireLegacyPermissionAttempts,
  submitPermissionResponse,
} from "./permission-response";

const hosts = vi.hoisted(
  () =>
    new Map<
      string,
      {
        client: DaemonClient;
        pendingPermissions: Map<string, PendingPermission>;
      }
    >(),
);
vi.mock("@/stores/session-store", () => ({
  useSessionStore: {
    getState: () => ({
      sessions: Object.fromEntries(hosts),
      setPendingPermissions: (
        serverId: string,
        update: (pending: Map<string, PendingPermission>) => Map<string, PendingPermission>,
      ) => {
        const host = hosts.get(serverId);
        if (host) host.pendingPermissions = update(host.pendingPermissions);
      },
    }),
  },
}));

const request: AgentPermissionRequest = {
  id: "approval",
  provider: "mock",
  kind: "tool",
  name: "shell",
  input: { command: "pwd" },
};

function peer(serverId: string, pending = request) {
  let connected = true;
  const fetchAgent = vi.fn();
  const respondToLegacyPermission = vi.fn<() => Promise<unknown>>(async () => {
    connected = false;
    throw new Error("Socket closed before the receipt");
  });
  const client = {
    fetchAgent,
    respondToLegacyPermission,
    getLastServerInfoMessage: () => null,
    get isConnected() {
      return connected;
    },
  } as unknown as DaemonClient;
  hosts.set(serverId, {
    client,
    pendingPermissions: new Map([
      ["agent:approval", { key: "agent:approval", agentId: "agent", request: pending }],
    ]),
  });
  return { client, respondToLegacyPermission, fetchAgent };
}

afterEach(() => {
  for (const host of hosts.keys()) retireLegacyPermissionAttempts(host, "agent");
  hosts.clear();
});

test("a legacy fence is host scoped and retires when its permission is removed", async () => {
  const first = peer("first");
  const second = peer("second");
  await expect(
    submitPermissionResponse(first.client, "first", "agent", request, {
      behavior: "allow",
    }),
  ).rejects.toThrow("Socket closed");

  expect(hasLegacyPermissionAttempt("second", "agent", request.id)).toBe(false);
  await expect(
    submitPermissionResponse(second.client, "second", "agent", request, {
      behavior: "deny",
    }),
  ).rejects.toThrow("Socket closed");

  retireLegacyPermissionAttempts("second", "agent");
  expect(hasLegacyPermissionAttempt("first", "agent", request.id)).toBe(true);
  expect(hasLegacyPermissionAttempt("second", "agent", request.id)).toBe(false);

  const reconnect = peer("first");
  reconnect.fetchAgent.mockResolvedValueOnce({ agent: { id: "agent", pendingPermissions: [] } });
  await reconcileLegacyPermissionCard(reconnect.client, "first", "agent", request.id, "check");
  expect(hasLegacyPermissionAttempt("first", "agent", request.id)).toBe(false);
  expect(hosts.get("first")?.pendingPermissions.size).toBe(0);
  const replacement = peer("first");
  await expect(
    submitPermissionResponse(replacement.client, "first", "agent", request, {
      behavior: "deny",
    }),
  ).rejects.toThrow("Socket closed");
  expect(first.respondToLegacyPermission).toHaveBeenCalledTimes(1);
  expect(replacement.respondToLegacyPermission).toHaveBeenCalledTimes(1);
});

test("a stale read cannot release a recycled permission or remove its new card", async () => {
  const first = peer("host");
  await expect(
    submitPermissionResponse(first.client, "host", "agent", request, {
      behavior: "allow",
    }),
  ).rejects.toThrow("Socket closed");

  const read = Promise.withResolvers<{ agent: { id: string; pendingPermissions: unknown[] } }>();
  first.fetchAgent.mockReturnValueOnce(read.promise);
  const checking = reconcileLegacyPermissionCard(
    first.client,
    "host",
    "agent",
    request.id,
    "check",
  );

  const replacementRequest = { ...request, input: { command: "ls" } };
  const replacement = peer("host", replacementRequest);
  replacement.fetchAgent.mockResolvedValueOnce({
    agent: {
      id: "agent",
      pendingPermissions: [replacementRequest],
    },
  });
  await reconcileLegacyPermissionCard(replacement.client, "host", "agent", request.id);
  expect(hasLegacyPermissionAttempt("host", "agent", request.id)).toBe(false);
  await expect(
    submitPermissionResponse(replacement.client, "host", "agent", replacementRequest, {
      behavior: "deny",
    }),
  ).rejects.toThrow("Socket closed");

  read.resolve({ agent: { id: "agent", pendingPermissions: [] } });
  await checking;
  expect(hasLegacyPermissionAttempt("host", "agent", request.id)).toBe(true);
  await expect(
    submitPermissionResponse(replacement.client, "host", "agent", replacementRequest, {
      behavior: "allow",
    }),
  ).rejects.toThrow("The previous permission response is unconfirmed");
  expect(replacement.respondToLegacyPermission).toHaveBeenCalledTimes(1);
});

test("an older authoritative answer does not remove a newer card on the same connection", async () => {
  const { client, fetchAgent } = peer("same-host");
  const read = Promise.withResolvers<{ agent: { id: string; pendingPermissions: unknown[] } }>();
  fetchAgent.mockReturnValueOnce(read.promise);
  const checking = reconcileLegacyPermissionCard(client, "same-host", "agent", request.id);
  const replacement = { ...request, metadata: { planText: "Revised plan" } };
  const card = { key: "agent:approval", agentId: "agent", request: replacement };
  hosts.get("same-host")?.pendingPermissions.set(card.key, card);

  read.resolve({ agent: { id: "agent", pendingPermissions: [] } });
  await checking;
  expect(hosts.get("same-host")?.pendingPermissions.get(card.key)).toBe(card);
});

test("a delayed legacy error cannot reject a new card reusing a retired permission ID", async () => {
  const { client, fetchAgent, respondToLegacyPermission } = peer("reused");
  const earlier = Promise.withResolvers<void>();
  respondToLegacyPermission.mockReturnValueOnce(earlier.promise);
  const first = submitPermissionResponse(client, "reused", "agent", request, { behavior: "allow" });
  const firstFailed = first.catch((error: unknown) => error);

  fetchAgent.mockResolvedValueOnce({ agent: { id: "agent", pendingPermissions: [] } });
  await reconcileLegacyPermissionCard(client, "reused", "agent", request.id);
  expect(hasLegacyPermissionAttempt("reused", "agent", request.id)).toBe(false);

  const replacement = { ...request, input: { command: "ls" } };
  const card = { key: "agent:approval", agentId: "agent", request: replacement };
  hosts.get("reused")?.pendingPermissions.set(card.key, card);
  respondToLegacyPermission.mockRejectedValueOnce(
    new DaemonRpcError({
      requestId: request.id,
      error: "Delayed error for the earlier Allow",
      code: "handler_error",
    }),
  );
  fetchAgent.mockResolvedValue({ agent: { id: "agent", pendingPermissions: [replacement] } });

  await expect(
    submitPermissionResponse(client, "reused", "agent", replacement, {
      behavior: "deny",
    }),
  ).rejects.toThrow("The daemon could not confirm this permission response");
  earlier.reject(new Error("Previous receipt lost"));
  expect(await firstFailed).toMatchObject({ message: "Previous receipt lost" });
  expect(hasLegacyPermissionAttempt("reused", "agent", request.id)).toBe(true);
  await expect(
    submitPermissionResponse(client, "reused", "agent", replacement, {
      behavior: "deny",
    }),
  ).rejects.toThrow("The previous permission response is unconfirmed");
  expect(respondToLegacyPermission).toHaveBeenCalledTimes(2);
});
