import equal from "fast-deep-equal";
import { create } from "zustand";
import { DaemonRpcError } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import { useSessionStore } from "@/stores/session-store";

interface LegacyPermissionAttempt {
  serverId: string;
  agentId: string;
  request: AgentPermissionRequest;
  phase: "submitting" | "unknown" | "checked";
}

// A legacy error identifies only the permission. Remember earlier writes for
// this SDK client even after an authoritative read retires the displayed card.
const legacyWritesByClient = new WeakMap<DaemonClient, Set<string>>();

const useLegacyPermissionAttempts = create<{
  attempts: ReadonlyMap<string, LegacyPermissionAttempt>;
}>(() => ({ attempts: new Map() }));

function permissionKey(serverId: string, agentId: string, permissionId: string) {
  return JSON.stringify([serverId, agentId, permissionId]);
}

function replaceAttempt(
  key: string,
  previous: LegacyPermissionAttempt | undefined,
  next?: LegacyPermissionAttempt,
) {
  useLegacyPermissionAttempts.setState((state) => {
    if (state.attempts.get(key) !== previous || previous === next) return state;
    const attempts = new Map(state.attempts);
    if (next) attempts.set(key, next);
    else attempts.delete(key);
    return { attempts };
  });
}

export function useLegacyPermissionPhase(serverId: string, agentId: string, permissionId: string) {
  return useLegacyPermissionAttempts(
    (state) => state.attempts.get(permissionKey(serverId, agentId, permissionId))?.phase,
  );
}

export function hasLegacyPermissionAttempt(
  serverId: string,
  agentId: string,
  permissionId: string,
) {
  return useLegacyPermissionAttempts
    .getState()
    .attempts.has(permissionKey(serverId, agentId, permissionId));
}

/** Retire host-scoped writes when the agent is deleted. */
export function retireLegacyPermissionAttempts(serverId: string, agentId: string) {
  for (const [key, attempt] of useLegacyPermissionAttempts.getState().attempts) {
    if (attempt.serverId === serverId && attempt.agentId === agentId) {
      replaceAttempt(key, attempt);
    }
  }
}

function getPermissionCard(serverId: string, agentId: string, permissionId: string) {
  return useSessionStore
    .getState()
    .sessions[serverId]?.pendingPermissions.get(`${agentId}:${permissionId}`);
}

export async function reconcileLegacyPermissionCard(
  client: DaemonClient,
  serverId: string,
  agentId: string,
  permissionId: string,
  mode: "reconcile" | "check" = "reconcile",
): Promise<void> {
  const key = permissionKey(serverId, agentId, permissionId);
  const previous = useLegacyPermissionAttempts.getState().attempts.get(key);
  if (mode === "check" && previous?.phase !== "unknown") return;

  const card = getPermissionCard(serverId, agentId, permissionId);
  try {
    const snapshot = await client.fetchAgent({ agentId, timeout: 5000 });
    if (
      (snapshot && snapshot.agent.id !== agentId) ||
      !isCurrentPermissionClient(client, serverId)
    ) {
      return;
    }
    if (
      useLegacyPermissionAttempts.getState().attempts.get(key) !== previous ||
      getPermissionCard(serverId, agentId, permissionId) !== card
    )
      return;

    const pending = snapshot?.agent.pendingPermissions.find(({ id }) => id === permissionId);
    if (!pending) {
      replaceAttempt(key, previous);
      replacePermissionCard(serverId, agentId, permissionId);
    } else if (!equal(previous?.request ?? card?.request, pending)) {
      replaceAttempt(key, previous);
      replacePermissionCard(serverId, agentId, permissionId, pending);
    } else if (previous && mode === "check") {
      // An explicit check lets the user choose again. The previous outcome
      // remains unknown even though the permission still appears pending.
      replaceAttempt(key, previous, { ...previous, phase: "checked" });
    }
  } catch (error) {
    console.error("[PermissionRequestCard] Could not reconcile permission state:", error);
  }
}

function isCurrentPermissionClient(client: DaemonClient, serverId: string): boolean {
  return useSessionStore.getState().sessions[serverId]?.client === client;
}

function replacePermissionCard(
  serverId: string,
  agentId: string,
  permissionId: string,
  request?: AgentPermissionRequest,
): void {
  useSessionStore.getState().setPendingPermissions(serverId, (current) => {
    const key = `${agentId}:${permissionId}`;
    if (!current.has(key)) return current;
    const next = new Map(current);
    if (request) next.set(key, { key, agentId, request });
    else next.delete(key);
    return next;
  });
}

function rememberLegacyWrite(client: DaemonClient, key: string, afterUnconfirmedWrite: boolean) {
  const previous = legacyWritesByClient.get(client);
  const writes = previous ?? new Set<string>();
  const canAttributeError = !afterUnconfirmedWrite && !writes.has(key);
  writes.add(key);
  if (!previous) legacyWritesByClient.set(client, writes);
  return { writes, canAttributeError };
}

function acceptLegacyRejection(
  key: string,
  attempt: LegacyPermissionAttempt,
  writes: Set<string>,
  canAttributeError: boolean,
): boolean {
  if (!canAttributeError || useLegacyPermissionAttempts.getState().attempts.get(key) !== attempt) {
    return false;
  }
  writes.delete(key);
  replaceAttempt(key, attempt);
  return true;
}

function markLegacyPermissionUnknown(key: string, attempt: LegacyPermissionAttempt) {
  if (useLegacyPermissionAttempts.getState().attempts.get(key) !== attempt) return;
  replaceAttempt(key, attempt, { ...attempt, phase: "unknown" });
  const { serverId, agentId, request } = attempt;
  const current = useSessionStore.getState().sessions[serverId]?.client;
  if (current?.isConnected)
    void reconcileLegacyPermissionCard(current, serverId, agentId, request.id);
}

export async function submitPermissionResponse(
  client: DaemonClient,
  serverId: string,
  agentId: string,
  request: AgentPermissionRequest,
  response: AgentPermissionResponse,
): Promise<void> {
  const permissionId = request.id;
  const card = getPermissionCard(serverId, agentId, permissionId);
  if (!isCurrentPermissionClient(client, serverId) || !equal(card?.request, request)) {
    throw new Error("The permission request changed");
  }
  const key = permissionKey(serverId, agentId, permissionId);
  const previous = useLegacyPermissionAttempts.getState().attempts.get(key);
  if (previous && previous.phase !== "checked") {
    throw new Error("The previous permission response is unconfirmed");
  }
  if (client.getLastServerInfoMessage()?.features?.permissionResponseAttempts === true) {
    replaceAttempt(key, previous);
    await client.respondToPermissionAttempt(agentId, permissionId, response);
    return;
  }
  // COMPAT(permissionResponseAttempts): legacy receipts only identify the
  // permission, so reconcile the card from the daemon's actual pending state.
  if (!client.isConnected) throw new Error("The daemon is disconnected");
  const { writes, canAttributeError } = rememberLegacyWrite(client, key, previous !== undefined);
  const attempt = { serverId, agentId, request, phase: "submitting" } as const;
  replaceAttempt(key, previous, attempt);
  try {
    await client.respondToLegacyPermission(agentId, permissionId, response);
    if (
      isCurrentPermissionClient(client, serverId) &&
      useLegacyPermissionAttempts.getState().attempts.get(key) === attempt &&
      getPermissionCard(serverId, agentId, permissionId) === card
    ) {
      replaceAttempt(key, attempt);
      replacePermissionCard(serverId, agentId, permissionId);
    } else {
      markLegacyPermissionUnknown(key, attempt);
    }
  } catch (error) {
    if (
      error instanceof DaemonRpcError &&
      acceptLegacyRejection(key, attempt, writes, canAttributeError)
    ) {
      throw error;
    }
    markLegacyPermissionUnknown(key, attempt);
    if (error instanceof DaemonRpcError) {
      // A legacy error after a new choice could still belong to the earlier write.
      throw new Error("The daemon could not confirm this permission response", { cause: error });
    }
    throw error;
  }
}
