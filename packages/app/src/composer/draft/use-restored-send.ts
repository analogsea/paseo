import { useEffect, useState } from "react";
import { useDraftStore } from "@/stores/draft-store";
import {
  draftSendAttemptMatches,
  readDraftSendAttempt,
  type DraftSendAttempt,
} from "./send-attempt";

export function useRestoredSend(draftKey: string | null) {
  const [notice, setNotice] = useState<{ draftKey: string; attempt: DraftSendAttempt } | null>(
    null,
  );
  const unconfirmed = useDraftStore((state) => {
    if (
      !draftKey ||
      notice?.draftKey !== draftKey ||
      !draftSendAttemptMatches(notice.attempt, state.drafts[draftKey])
    ) {
      return null;
    }
    return notice.attempt;
  });

  useEffect(() => {
    if (!draftKey) return;
    let cancelled = false;
    const load = async () => {
      const record = useDraftStore.getState().drafts[draftKey];
      // A storage error is reported on submit, where the user can act on it.
      const attempt = await readDraftSendAttempt(draftKey, record).catch(() => null);
      if (!cancelled) setNotice(attempt && { draftKey, attempt });
    };
    if (useDraftStore.persist.hasHydrated()) void load();
    const unsubscribe = useDraftStore.persist.onFinishHydration(() => void load());
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [draftKey]);

  return { unconfirmed, setNotice };
}
