import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import type { DismissToast } from "@/components/toast-host";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-context";
import {
  checkedModels,
  NO_MODEL_PICKS,
  picksForHost,
  togglePick,
  type ModelPicks,
} from "./shown-models";

const RESET_UNDO_WINDOW_MS = 6000;

export interface ShownModelsEditor {
  /** The models pickers show first, including a change still being saved. */
  shownModels: readonly string[];
  /** The user has changed the default choice, so there is something to reset. */
  customized: boolean;
  toggle: (modelId: string) => void;
  reset: () => void;
  /** Changes when the list is replaced as a whole (reset, undo), so the page can re-sort it. */
  revision: number;
}

/**
 * Edits one provider's shown models. A check shows at once and is saved in the background; a
 * failed save puts the last saved list back and says so. Reset can be undone from its toast.
 */
export function useShownModelsEditor(input: {
  provider: string;
  config: MutableDaemonConfig | null;
  patchConfig: (patch: MutableDaemonConfigPatch) => Promise<unknown>;
  models: readonly AgentModelDefinition[];
  /** The host records unchecked models. */
  supportsUnchecked: boolean;
}): ShownModelsEditor {
  const { provider, config, patchConfig, models, supportsUnchecked } = input;
  const { t } = useTranslation();
  const toast = useToast();
  // The list being saved. Each save sends the whole list, so the latest one wins.
  const [pending, setPending] = useState<ModelPicks | null>(null);
  const [revision, setRevision] = useState(0);
  const saved = config?.providers?.[provider];
  const picks = useMemo<ModelPicks>(
    () =>
      pending ??
      picksForHost(
        { shownModels: saved?.shownModels ?? [], uncheckedModels: saved?.uncheckedModels },
        supportsUnchecked,
      ),
    [pending, saved?.shownModels, saved?.uncheckedModels, supportsUnchecked],
  );
  const shownModels = useMemo(() => checkedModels(models, picks), [models, picks]);

  const save = useCallback(
    (nextPicks: ModelPicks) => {
      const next = picksForHost(nextPicks, supportsUnchecked);
      setPending(next);
      const settle = () => setPending((current) => (current === next ? null : current));
      const patch = {
        shownModels: [...next.shownModels],
        ...(next.uncheckedModels ? { uncheckedModels: [...next.uncheckedModels] } : {}),
      };
      void patchConfig({ providers: { [provider]: patch } }).then(settle, (error: unknown) => {
        settle();
        toast.error(
          error instanceof Error && error.message
            ? error.message
            : t("settings.providers.models.failedToSaveShown"),
        );
      });
    },
    [patchConfig, provider, supportsUnchecked, t, toast],
  );

  const toggle = useCallback(
    (modelId: string) => save(togglePick(models, picks, modelId)),
    [models, picks, save],
  );

  const dismissResetToast = useRef<DismissToast>(() => {});
  const restore = useCallback(
    (previous: ModelPicks) => {
      dismissResetToast.current();
      save(previous);
      setRevision((value) => value + 1);
    },
    [save],
  );

  const reset = useCallback(() => {
    save(NO_MODEL_PICKS);
    setRevision((value) => value + 1);
    dismissResetToast.current = toast.show(<ShownResetToast previous={picks} onUndo={restore} />, {
      layout: "action",
      durationMs: RESET_UNDO_WINDOW_MS,
      testID: "provider-shown-reset-toast",
    });
  }, [picks, restore, save, toast]);

  return {
    shownModels,
    customized: picks.shownModels.length + (picks.uncheckedModels?.length ?? 0) > 0,
    toggle,
    reset,
    revision,
  };
}

function ShownResetToast(props: { previous: ModelPicks; onUndo: (previous: ModelPicks) => void }) {
  const { previous, onUndo } = props;
  const { t } = useTranslation();
  const undo = useCallback(() => onUndo(previous), [onUndo, previous]);
  return (
    <View style={styles.row}>
      <Text style={styles.message}>{t("settings.providers.models.shownReset")}</Text>
      <Button size="sm" onPress={undo} testID="provider-shown-reset-undo">
        {t("modelSelector.undo")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  message: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
}));
