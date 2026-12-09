import type { AgentSnapshotPayload } from "./messages.js";

interface LaunchSettings {
  model?: string | null;
  thinkingOptionId?: string | null;
  modeId?: string | null;
}

export function resolvedAgentLaunchSettings(
  snapshot: AgentSnapshotPayload,
): Required<LaunchSettings> {
  return {
    model: snapshot.runtimeInfo?.model ?? snapshot.model,
    thinkingOptionId:
      snapshot.effectiveThinkingOptionId === undefined
        ? (snapshot.thinkingOptionId ?? null)
        : snapshot.effectiveThinkingOptionId,
    modeId: snapshot.currentModeId,
  };
}

export function agentLaunchSettingsMismatches(
  expected: LaunchSettings,
  snapshot: AgentSnapshotPayload,
): string[] {
  const applied = resolvedAgentLaunchSettings(snapshot);
  return [
    ["model", expected.model, applied.model],
    ["thinking", expected.thinkingOptionId, applied.thinkingOptionId],
    ["mode", expected.modeId, applied.modeId],
  ].flatMap(([name, requested, resolved]) =>
    requested == null || requested === resolved
      ? []
      : [`${name}: requested ${requested}, got ${resolved ?? "unset"}`],
  );
}
