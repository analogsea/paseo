import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import type { ListResult } from "../../output/index.js";
import {
  permitResponseSchema,
  toPermissionResponseItem,
  type PermissionResponseItem,
  type PermitClient,
} from "./allow.js";

function messageOf(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) return String(error.message);
  return String(error);
}

export async function settlePermissionResponses({
  client,
  agentId,
  permissions,
  response,
  prepare,
}: {
  client: PermitClient;
  agentId: string;
  permissions: AgentPermissionRequest[];
  response: AgentPermissionResponse;
  prepare?: (
    permission: AgentPermissionRequest,
    response: AgentPermissionResponse,
  ) => AgentPermissionResponse;
}): Promise<ListResult<PermissionResponseItem>> {
  // Validate the entire selection before dispatch; one invalid question must not partially allow it.
  const prepared = permissions.map((permission) => {
    try {
      return { response: prepare ? prepare(permission, response) : response };
    } catch (error) {
      return { error: messageOf(error) };
    }
  });
  const invalid = prepared.some((entry) => entry.error !== undefined);
  const data = await Promise.all(
    permissions.map(async (permission, index): Promise<PermissionResponseItem> => {
      const item = toPermissionResponseItem(
        agentId,
        permission,
        response.behavior === "allow" ? "allowed" : "denied",
      );
      if (invalid)
        return {
          ...item,
          result: "failed",
          status: "failed",
          error: prepared[index]?.error ?? "Batch validation failed; response not sent.",
        };
      try {
        // The SDK bounds each confirmation by its existing 15-second request deadline.
        await client.respondToPermissionAndWait(agentId, permission.id, {
          ...prepared[index]!.response!,
        });
        return item;
      } catch (error) {
        // An opaque rejection may follow dispatch or provider side effects. Never infer that it was unapplied.
        return { ...item, result: "unconfirmed", status: "unconfirmed", error: messageOf(error) };
      }
    }),
  );
  return {
    type: "list",
    data,
    schema: permitResponseSchema,
    ...(data.some((item) => item.status !== "confirmed") ? { exitCode: 1 as const } : {}),
  };
}
