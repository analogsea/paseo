import { useCallback, useRef, useState } from "react";
import type { UserComposerAttachment } from "@/attachments/types";
import { useDraftStore } from "@/stores/draft-store";
import type { DraftRecord } from "@/stores/draft-store/state";

type UpdateAttachments =
  | UserComposerAttachment[]
  | ((current: UserComposerAttachment[]) => UserComposerAttachment[]);
interface PendingEditor {
  draftKey: string;
  record: DraftRecord | undefined;
}
const emptyAttachments: UserComposerAttachment[] = [];

/** The visible editor can start fresh while the saved draft still owns the pending Send. */
export function useOptimisticDraftSend(
  draftKey: string | null,
  attachments: UserComposerAttachment[],
  onChangeText: (text: string) => void,
  onChangeAttachments: (update: UpdateAttachments) => void,
) {
  const editor = useRef<PendingEditor | null>(null);
  const [hidden, setHidden] = useState<PendingEditor | null>(null);
  const begin = useCallback((pending: PendingEditor) => {
    editor.current = pending;
    setHidden(pending);
  }, []);
  const finish = useCallback((pending: PendingEditor) => {
    if (editor.current !== pending) return;
    editor.current = null;
    setHidden(null);
  }, []);
  const claim = useCallback(() => {
    const pending = editor.current;
    if (!draftKey || pending?.draftKey !== draftKey) return null;
    finish(pending);
    const store = useDraftStore.getState();
    store.flushDraftText(draftKey);
    return store.drafts[draftKey] === pending.record ? draftKey : null;
  }, [draftKey, finish]);
  const editText = useCallback(
    (text: string) => {
      const key = claim();
      if (!key) {
        onChangeText(text);
        return;
      }
      useDraftStore.getState().updateDraftInput({
        draftKey: key,
        update: () => ({ text, attachments: [] }),
      });
    },
    [claim, onChangeText],
  );
  const editAttachments = useCallback(
    (update: UpdateAttachments) => {
      const key = claim();
      if (!key) {
        onChangeAttachments(update);
        return;
      }
      useDraftStore.getState().updateDraftInput({
        draftKey: key,
        update: () => ({
          text: "",
          attachments: typeof update === "function" ? update([]) : update,
        }),
      });
    },
    [claim, onChangeAttachments],
  );
  return {
    attachments: hidden?.draftKey === draftKey ? emptyAttachments : attachments,
    editText,
    editAttachments,
    begin,
    finish,
  };
}
