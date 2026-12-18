import type { AgentTimelineItem } from "../../agent-sdk-types.js";
import { projectedMessageIds, type AgentPromptSource } from "../envelope.js";

interface Candidate {
  id: string;
  text: string;
  source: AgentPromptSource | null;
  expectedWorkspaceId?: string;
  requiresCorrelation?: boolean;
}

/** The ids of the messages a recipient's history shows it already received. */
export function findSubmitted(
  history: readonly AgentTimelineItem[],
  candidates: readonly Candidate[],
): Set<string> {
  const projected = new Set(history.flatMap(projectedMessageIds));
  const submitted = new Set(
    candidates.filter(({ id }) => projected.has(id)).map((candidate) => candidate.id),
  );
  // A person's prompt sent alone carries no marker, and not every provider keeps its
  // clientMessageId. A guarded message requires its own ID: matching only text or an
  // empty image message could treat unrelated workspace history as proof of delivery.
  const [only] = candidates;
  const last = history.findLast((item) => item.type === "user_message");
  if (
    candidates.length === 1 &&
    only!.source === null &&
    only!.expectedWorkspaceId === undefined &&
    !only!.requiresCorrelation &&
    last &&
    !last.clientMessageId &&
    last.text.trim() === only!.text.trim()
  )
    submitted.add(only!.id);
  return submitted;
}
