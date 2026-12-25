import { useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import Server from "lucide-react-native/icons/server";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  DropdownMenuSeparator,
  DropdownMenuSubTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import type { WorkspaceDescriptor } from "@/stores/session-store";

const PAGE_ID = "remote-execution";
const ThemedServer = withUnistyles(Server);
const TRIGGER_ICON = (
  <ThemedServer size={16} uniProps={(theme) => ({ color: theme.colors.foregroundMuted })} />
);

function RemoteExecutionPage({ cwd }: { cwd: string }) {
  const { t } = useTranslation();
  return (
    <View style={styles.page} testID="workspace-remote-execution">
      <Text style={styles.path}>{cwd}</Text>
      <Text style={styles.note}>{t("remoteExecution.globalInstructions")}</Text>
      <Text style={styles.note}>{t("remoteExecution.unavailable")}</Text>
    </View>
  );
}

/**
 * Where a remote workspace runs and what it lacks, as a page of a header menu. Local workspaces
 * get no row.
 */
export function useRemoteExecutionMenu(execution: WorkspaceDescriptor["execution"]): {
  trigger: ReactElement | null;
  pages: MenuPageDefinition[];
} {
  const { t } = useTranslation();
  const targetId = execution?.targetId;
  const cwd = execution?.cwd;
  return useMemo(() => {
    if (!targetId || !cwd) return { trigger: null, pages: [] };
    return {
      trigger: (
        <>
          <DropdownMenuSubTrigger
            id={PAGE_ID}
            leading={TRIGGER_ICON}
            value={targetId}
            testID="workspace-header-remote-execution"
          >
            {t("remoteExecution.label")}
          </DropdownMenuSubTrigger>
          <DropdownMenuSeparator />
        </>
      ),
      pages: [
        {
          id: PAGE_ID,
          title: t("remoteExecution.workspace", { target: targetId }),
          content: <RemoteExecutionPage cwd={cwd} />,
        },
      ],
    };
  }, [cwd, t, targetId]);
}

const styles = StyleSheet.create((theme) => ({
  page: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    gap: theme.spacing[2],
  },
  path: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  note: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
