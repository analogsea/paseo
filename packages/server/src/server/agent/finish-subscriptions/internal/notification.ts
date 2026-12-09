import type { AgentPermissionRequest } from "../../agent-sdk-types.js";
import type { PendingWork } from "../index.js";
export type FinishNotificationReason =
  /** The turn ended while work that will wake the child is pending. The subscription stays. */
  | "ended its turn but is still working"
  /** The follow limit passed while the child was still working. The subscription ends. */
  | "is still working"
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
  // Use the existing failure event so older clients still parse agent-message metadata.
  "was canceled": "errored",
  // Not a finish: the existing neutral event keeps older clients parsing the metadata.
  "ended its turn but is still working": "message",
  "is still working": "message",
} as const;

/** Permission requests and the still-working notice leave the subscription in place. */
export function endsSubscription(reason: FinishNotificationReason): boolean {
  return reason !== "needs permission" && reason !== "ended its turn but is still working";
}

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
  pendingWork?: readonly PendingWork[];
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
  const work = params.pendingWork?.length
    ? `: ${params.pendingWork.map((item) => PENDING_WORK_DESCRIPTIONS[item]).join(", ")}`
    : "";
  const statusLine = `Agent ${params.childAgentId} (${params.title}) ${params.reason}${work}.`;
  const sections = [statusLine];
  if (params.serverId) sections.push(`Server: ${params.serverId}`);
  if (params.reason === "ended its turn but is still working")
    sections.push(
      "This is not its final reply. You will be notified when it finishes, errors, or needs permission.",
    );
  const guidance = finishNotificationGuidance(params);
  if (params.reason === "is still working") {
    sections.push("This finish subscription has ended without a final reply.");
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
