import { randomBytes } from "node:crypto";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";

type Takeover = Extract<
  SessionOutboundMessage,
  { type: "session.write_authority.takeover.response" }
>;
type Transfer = Extract<Takeover["payload"]["result"], { kind: "transferred" }>;
type Outcome = Transfer["outcomes"][number];
type Refusal = Extract<Takeover["payload"]["result"], { kind: "declined" }>["reason"];

const GRANT_LIFETIME_MS = 120_000;
const MAX_ACTIONS = 32;

const sourceObservations = new Set<SessionInboundMessage["type"]>([
  "ping",
  "agent.timeline.set_subscription.request",
  "subscription.release.request",
  "agent.status.get.request",
  "permission.list.request",
  "fetch_agents_request",
  "agent.directory.query.request",
  "fetch_workspace_request",
  "fetch_workspaces_request",
  "hosts.list.request",
  "agent.queue.sync.request",
  "push.lifecycle.sync.request",
  "workspace.archive.sync.request",
  "agent.archive.sync.request",
  "get_daemon_config_request",
  "profile.list.request",
]);

export function isWriteAuthorityRead(message: SessionInboundMessage): boolean {
  if (message.type === "fetch_agent_timeline_request") return message.visibleRecovery === true;
  if (message.type === "session.events.set_subscription.request") {
    return !message.events.includes("checkout_status_update");
  }
  return sourceObservations.has(message.type);
}

export function isWriteAuthorityPresence(message: SessionInboundMessage): boolean {
  // Presence may renew notification registration synchronously. A terminal-focused
  // heartbeat also starts an async attention write and stays outside this exception.
  return (
    message.type === "register_push_token" ||
    (message.type === "client_heartbeat" && !message.focusedTerminalId)
  );
}

// Ordinary owner operations can start source-local or awaited work. They block
// transfer while running and are excluded from staged verification.
const awaitedMaintenance = new Set<SessionInboundMessage["type"]>([
  "session.events.set_subscription.request",
  "agent.activity.get.request",
  "daemon.get_status.request",
  "get_providers_snapshot_request",
  "usage.list_reports.request",
  "fetch_agent_timeline_request",
  "agent.timeline.list_prompts.request",
  "list_commands_request",
  "checkout_status_request",
  "checkout_pr_status_request",
  "subscribe_terminals_request",
  "list_terminals_request",
  "plugin.list.request",
  "plugin.catalog.get.request",
  "project.list.request",
  "schedule/list",
  "workspace.label.list.request",
  "workspace.script.list.request",
  "agent.provider_subagents.list.request",
  "agent.background_work.list.request",
]);

function guardedAction(message: SessionInboundMessage) {
  if (
    message.type === "send_agent_message_request" &&
    message.messageId &&
    message.expectedWorkspaceId &&
    !message.sourceAgentId
  )
    return { requestId: message.requestId, reply: "send_agent_message_response" };
  if (message.type === "cancel_agent_request" && message.expectedTurnId)
    return { requestId: message.requestId, reply: "cancel_agent_response" };
  if (message.type === "agent.permission.respond.request")
    return { requestId: message.requestId, reply: "agent.permission.respond.response" };
  return undefined;
}

export class SocketWriteAuthority {
  private readonly actions = new Map<string, { reply: string; outcome?: Outcome }>();
  private activeMutations = 0;
  private unresolved = false;
  revoked = false;
  grant?: {
    value: string;
    requestId: string;
    previousGrant?: string;
    confirmedRequestIds: readonly string[];
    expires: number;
  };
  committed?: { requestId: string; grant: string; result: Transfer };

  constructor(
    public mode: "owner" | "candidate" | "retired",
    readonly passwordVersion: number,
    readonly initialPermissions: readonly string[],
  ) {}

  begin(message?: SessionInboundMessage): (() => void) | null {
    const action = message && guardedAction(message);
    if (action?.requestId && this.actions.has(action.requestId)) return null;
    // These handlers are awaited at the fence. Ordinary history can reconcile
    // stored state or load a provider, so it is not allowed on the staged source.
    if (!message || !awaitedMaintenance.has(message.type)) {
      if (!action?.requestId || action.requestId.length > 128 || this.actions.size >= MAX_ACTIONS) {
        // Ordinary work may still execute. The fence only declines a later takeover.
        this.unresolved = true;
      } else {
        this.actions.set(action.requestId, { reply: action.reply });
      }
    }
    this.activeMutations++;
    return () => {
      this.activeMutations--;
    };
  }

  record(message: SessionOutboundMessage): void {
    if (
      message.type !== "send_agent_message_response" &&
      message.type !== "cancel_agent_response" &&
      message.type !== "agent.permission.respond.response"
    )
      return;
    const payload = message.payload;
    const requestId = payload.requestId;
    if (!requestId) return;
    const action = this.actions.get(requestId);
    if (!action || action.reply !== message.type) return;
    let kind: Outcome["kind"] | undefined;
    switch (message.type) {
      case "send_agent_message_response":
        if (
          message.payload.accepted &&
          !message.payload.deliveryStatus &&
          (message.payload.disposition || message.payload.replayed)
        )
          kind = "send_accepted";
        break;
      case "cancel_agent_response":
        if (!message.payload.error && typeof message.payload.cancelled === "boolean")
          kind = message.payload.cancelled ? "stop_settled" : "stop_declined";
        break;
      case "agent.permission.respond.response":
        kind = "permission_resolved";
        break;
    }
    if (kind) action.outcome = { requestId, kind };
  }

  refuse(): Refusal | undefined {
    if (this.activeMutations > 0) return "busy";
    if (this.unresolved || [...this.actions.values()].some((action) => !action.outcome))
      return "unresolved";
  }

  acceptsArm(
    requestId: string,
    now: number,
    confirmed: readonly string[],
    previousGrant?: string,
  ): boolean {
    const grant = this.grant;
    if (!grant) return previousGrant === undefined;
    if (grant.requestId !== requestId) {
      return grant.value === previousGrant || (previousGrant === undefined && grant.expires <= now);
    }
    return (
      grant.expires > now &&
      grant.previousGrant === previousGrant &&
      confirmed.length === grant.confirmedRequestIds.length &&
      confirmed.every((id, index) => id === grant.confirmedRequestIds[index])
    );
  }

  arm(requestId: string, now: number, confirmed: readonly string[], previousGrant?: string) {
    for (const id of confirmed) {
      if (this.actions.get(id)?.outcome) this.actions.delete(id);
    }
    return (this.grant = {
      value: randomBytes(32).toString("base64url"),
      requestId,
      previousGrant,
      confirmedRequestIds: confirmed,
      expires: now + GRANT_LIFETIME_MS,
    });
  }

  outcomes(): Outcome[] {
    return [...this.actions.values()].flatMap((action) => (action.outcome ? [action.outcome] : []));
  }

  revoke(): void {
    this.revoked = true;
  }
}
