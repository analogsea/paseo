import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { useIsCompactFormFactor } from "@/constants/layout";
import { HostBadge } from "@/hosts/host-badge";
import { useHostBadges } from "@/hosts/use-host-badges";

/**
 * Which project the workspace belongs to, and which machine it runs on.
 *
 * Compact gets both, on their own line under the workspace name: this header is the only thing on
 * screen that says where the workspace lives, because the sidebar that normally carries the host
 * badge is closed. It still follows the host's own badge setting, so a purely local setup stays
 * quiet. A project name that only repeats the workspace name is dropped on wide, where the two sit
 * side by side, and kept on compact, where the line exists for the host anyway.
 *
 * A remote workspace also names the executor it runs on. A project named after that executor is
 * dropped, because the marker already says it.
 */
export function WorkspaceHeaderProjectRow({
  subtitle,
  isSubtitleDistinct,
  serverId,
  remoteTarget,
}: {
  subtitle: string;
  isSubtitleDistinct: boolean;
  serverId: string;
  remoteTarget: string | null;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const hostBadge = useHostBadges({ enabled: isCompact }).get(serverId) ?? null;
  const showProject = (isSubtitleDistinct || isCompact) && subtitle !== remoteTarget;
  if (!showProject && !remoteTarget && !hostBadge) {
    return null;
  }
  const textStyle = [styles.project, isCompact ? styles.projectCompact : styles.projectWide];
  return (
    <View style={styles.row}>
      {showProject ? (
        <Text testID="workspace-header-subtitle" style={textStyle} numberOfLines={1}>
          {subtitle}
        </Text>
      ) : null}
      {showProject && remoteTarget ? <Text style={styles.separator}>·</Text> : null}
      {remoteTarget ? (
        <Text testID="workspace-header-remote" style={textStyle} numberOfLines={1}>
          {t("remoteExecution.marker", { target: remoteTarget })}
        </Text>
      ) : null}
      {(showProject || remoteTarget) && hostBadge ? <Text style={styles.separator}>·</Text> : null}
      {hostBadge ? <HostBadge badge={hostBadge} /> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // The compact header stretches this row to its available title width. Within that width,
  // the project truncates and HostBadge yields its label while retaining its fixed icon.
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
    flexShrink: 1,
  },
  project: {
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
    minWidth: 0,
  },
  projectCompact: {
    fontSize: theme.fontSize.sm,
  },
  projectWide: {
    fontSize: theme.fontSize.base,
  },
  separator: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 0,
  },
}));
