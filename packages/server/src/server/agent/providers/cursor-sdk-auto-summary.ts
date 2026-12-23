import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";
import type { LocalAgentRunDocument, LocalAgentStore } from "@cursor/sdk";

// Cursor SDK 1.6.1 exposes checkpoint blobs but omits the summary from both
// SDKSummaryMessage and onDelta. Read only the two length-delimited fields
// we need. Never deserialize archived conversation messages.
function bytesFields(data: Uint8Array, field: number): Uint8Array[] {
  const reader = new BinaryReader(data);
  const values: Uint8Array[] = [];
  while (reader.pos < reader.len) {
    const [number, type] = reader.tag();
    if (number === field && type === WireType.LengthDelimited) values.push(reader.bytes());
    else reader.skip(type, number);
  }
  return values;
}

export async function cursorAutoSummary(
  store: LocalAgentStore,
  run: LocalAgentRunDocument,
  ordinal: number,
  expectedCount = ordinal + 1,
): Promise<string | undefined> {
  const { agentId, startCheckpointRef, latestCheckpointRef } = run;
  if (!latestCheckpointRef || latestCheckpointRef.rootBlobId === startCheckpointRef?.rootBlobId)
    return;
  const read = async (blobId: string) => {
    const data = await store.checkpoints.get({ agentId, blobId });
    if (!data) throw new Error("Missing Cursor checkpoint blob");
    return data;
  };
  // ConversationStateStructure.summary_archives is an ordered list of
  // content IDs. Earlier turns' summaries are carried forward unchanged.
  const archives = async (id: string) =>
    bytesFields(await read(id), 13).map((bytes) => Buffer.from(bytes).toString("hex"));
  const before = startCheckpointRef ? await archives(startCheckpointRef.rootBlobId) : [];
  const after = await archives(latestCheckpointRef.rootBlobId);
  if (after.length !== before.length + expectedCount) return;
  if (before.some((id, i) => after[i] !== id)) return;
  const id = after[before.length + ordinal];
  if (!id || after.indexOf(id) !== before.length + ordinal) return;
  // ConversationSummaryArchive.summary (field 2), never summarized_messages.
  const texts = bytesFields(await read(id), 2);
  if (texts.length !== 1) return;
  const text = new TextDecoder("utf-8", { fatal: true }).decode(texts[0]);
  return text.trim() ? text : undefined;
}

// The SDK emits completion before its asynchronous checkpoint write drains.
// Wait for this run's archive only, with a bounded delay for the live row.
// Cold history can still recover an archive saved after this window.
export async function liveCursorAutoSummary(
  store: LocalAgentStore,
  agentId: string,
  runId: string,
  ordinal: number,
): Promise<string | undefined> {
  for (const delay of [0, 10, 30, 90, 270]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const saved = await store.runs.get({ agentId, runId });
    if (!saved) return;
    const text = await cursorAutoSummary(store, saved, ordinal);
    if (text || saved.status !== "running") return text;
  }
}
