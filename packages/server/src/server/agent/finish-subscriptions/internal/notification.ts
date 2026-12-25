import type { AgentPermissionRequest } from "../../agent-sdk-types.js";
import type { PendingWork } from "../index.js";
export type FinishNotificationReason =
  | "host unreachable"
  | "host removed"
  | "finished"
  | "errored"
  | "needs permission"
  | "is unavailable"
  | "was closed"
  | "was canceled";

export const finishNotificationEvents = {
  "host unreachable": "errored",
  "host removed": "errored",
  finished: "finished",
  errored: "errored",
  "needs permission": "permission-required",
  "was closed": "closed",
  "is unavailable": "closed",
  "was canceled": "errored",
} as const;

const PENDING_WORK_DESCRIPTIONS: Record<PendingWork, string> = {
  turn: "a turn in progress",
  "background work": "background work that will wake it",
  "queued messages": "queued messages",
  "delegated agents": "agents it is waiting on",
};

const FINISH_NOTIFICATION_MESSAGE_LIMIT = 4000;

export interface FinishNotificationSurface {
  cli?: boolean;
  native?: boolean;
  disabledTools?: readonly string[];
}

interface FinishNotificationBodyInput {
  surface: FinishNotificationSurface;
  remote?: boolean;
  childAgentId: string;
  serverId?: string;
  title: string;
  reason: FinishNotificationReason;
  lastAssistantMessage: string | null;
  permissionRequest?: AgentPermissionRequest;
  /** The turn ended with this work pending; the subscription stays. */
  pendingWork?: readonly PendingWork[];
  /** The follow limit ended the subscription while the child still had pending work. */
  followLimit?: true;
}

function shellArg(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function finishNotificationGuidance(params: FinishNotificationBodyInput) {
  const { cli, native, disabledTools } = params.surface;
  if (!cli && !native) return { fullResponse: "" };

  const command = '"$PASEO_CLI"' + (params.remote ? " --host DAEMON_ENDPOINT" : "");
  const endpointHelp = params.remote
    ? " Replace `DAEMON_ENDPOINT` with an authorized direct endpoint for the server above."
    : "";
  const agent = shellArg(params.childAgentId);
  const hasNative = (tool: string) => native && !disabledTools?.includes(tool);
  const cliStatus = cli
    ? `Check with \`${command} agent status ${agent} --json\`.${endpointHelp}`
    : undefined;
  const cliFullResponse = cli
    ? `; use ${command} agent logs ${agent} --full for the full response.${endpointHelp}`
    : "";
  const status = hasNative("get_agent_status") ? "Check with `get_agent_status`." : cliStatus;
  const cliActivity = cli
    ? `Use \`${command} agent logs ${agent} --full\` to inspect its activity.${endpointHelp}`
    : undefined;
  const activity = hasNative("get_agent_activity")
    ? "Use `get_agent_activity` to inspect its activity."
    : cliActivity;
  const fullResponse = hasNative("get_agent_activity")
    ? "; use get_agent_activity for the full response"
    : cliFullResponse;
  let permission: string | undefined;
  if (params.permissionRequest) {
    if (hasNative("respond_to_permission") && !params.remote) {
      permission =
        "Respond with `respond_to_permission` using the `agentId` and `requestId` below.";
    } else if (cli) {
      const request = shellArg(params.permissionRequest.id);
      const input =
        params.permissionRequest.kind === "question"
          ? ' --input \'{"answers":{"Question header":"answer"}}\''
          : "";
      permission = `To allow this request, use \`${command} permit allow ${agent} ${request}${input}\`.${endpointHelp}`;
      if (params.permissionRequest.kind === "question") {
        permission += " Use each question header as a key and supply its answer.";
      } else if (params.permissionRequest.actions?.some((action) => action.behavior === "allow")) {
        permission += " Include `--selected-action-id` with the chosen approval action ID.";
      }
    }
  }
  return { status, fullResponse, activity, permission };
}

export function formatFinishNotificationBody(params: FinishNotificationBodyInput): string {
  if (params.reason === "host unreachable" || params.reason === "host removed") {
    const host =
      params.reason === "host removed"
        ? `Host ${params.serverId} was removed or is unavailable.`
        : `Could not observe child agent ${params.childAgentId} on host ${params.serverId} after three failed attempts.`;
    return `${host}\n\nStatus of child agent ${params.childAgentId} (${params.title}) is unknown.\n\nServer: ${params.serverId}\n\nThis finish subscription has ended. Reassess the delegated work; reconnecting will not resume notifications.`;
  }
  const statusLine = `Agent ${params.childAgentId} (${params.title}) ${params.reason}.`;
  const sections = [statusLine];
  if (params.serverId) sections.push(`Server: ${params.serverId}`);
  if (params.pendingWork?.length)
    sections.push(
      `It still has ${params.pendingWork.map((work) => PENDING_WORK_DESCRIPTIONS[work]).join(", ")}. You will be notified again when it settles, errors, or needs permission.`,
    );
  const guidance = finishNotificationGuidance(params);
  if (params.followLimit) {
    sections.push("Paseo stopped following it while it still had pending work.");
    if (guidance.status) sections.push(guidance.status);
  }
  if (params.reason === "needs permission" && params.permissionRequest) {
    if (guidance.permission) sections.push(guidance.permission);
    sections.push(
      `<permission-request>\n${JSON.stringify(
        {
          agentId: params.childAgentId,
          ...(params.serverId ? { serverId: params.serverId } : {}),
          requestId: params.permissionRequest.id,
          request: params.permissionRequest,
        },
        null,
        2,
      )}\n</permission-request>`,
    );
  }
  let lastAssistantMessage = params.lastAssistantMessage?.trim();
  if (lastAssistantMessage) {
    if (lastAssistantMessage.length > FINISH_NOTIFICATION_MESSAGE_LIMIT) {
      const omitted = lastAssistantMessage.length - FINISH_NOTIFICATION_MESSAGE_LIMIT;
      lastAssistantMessage = `${lastAssistantMessage.slice(0, FINISH_NOTIFICATION_MESSAGE_LIMIT)}\n[truncated ${omitted} chars${guidance.fullResponse}]`;
    }
    sections.push(`<agent-response>\n${lastAssistantMessage}\n</agent-response>`);
  } else if (params.reason === "finished") {
    sections.push("The agent finished without a final assistant message.");
    if (guidance.activity) sections.push(guidance.activity);
  }
  return sections.join("\n\n");
}

const HELD_ERROR_LIMIT = 500;

export function formatHeldPromptNotificationBody(params: {
  childAgentId: string;
  serverId: string;
  error: string;
}): string {
  return [
    `Your message to agent ${params.childAgentId} was not delivered: ${params.error.length > HELD_ERROR_LIMIT ? `${params.error.slice(0, HELD_ERROR_LIMIT)}...` : params.error}`,
    `Server: ${params.serverId}`,
    "It stays queued and is held until another prompt reaches that agent. You will be notified when the agent finishes it.",
  ].join("\n\n");
}
