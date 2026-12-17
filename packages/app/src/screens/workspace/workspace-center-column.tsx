import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { StreamTopOverlayProvider } from "@/agent-stream/top-overlay";
import { FloatingHeaderLayout } from "@/components/floating-header";
import { WorkspaceTabMeasurementScope } from "@/screens/workspace/workspace-desktop-tabs-row";
import { WindowChromeRegion, type WindowChromeCorners } from "@/utils/desktop-window";

export interface WorkspaceCenterColumnProps {
  /** Top chrome corners owned by the center column (e.g. `"top-left"` when Explorer is docked). */
  corners: WindowChromeCorners;
  /** Header rendered above or floated over the workspace body, or `null` when panes own headers. */
  header: ReactNode;
  /** True only when the compact header floats over a conversation stream on native. */
  floating: boolean;
  /** Deterministic Frame-1 header height from `ShellLayout.center.chrome.headerHeight`. */
  headerHeight?: number;
  /** Optional compact sheet stack mounted beside the content host without changing body ancestry. */
  sheets?: ReactNode;
  execution?: WorkspaceDescriptor["execution"];
  /** Persistent workspace body (chat timeline, composer, terminal, or split container). */
  children: ReactNode;
}

/**
 * Single stable mount topology for the workspace center column across floating, compact, and full
 * chrome transitions so crossing 600pt or rotating 1280 <-> 800pt never unmounts the workspace body.
 * Also hosts the persistent `WorkspaceTabMeasurementScope` so measured tab chip widths stay cached
 * across compact/full header transitions (Frame-1 tab chips).
 */
export function WorkspaceCenterColumn({
  corners,
  header,
  floating,
  headerHeight,
  sheets,
  execution,
  children,
}: WorkspaceCenterColumnProps) {
  return (
    <WorkspaceTabMeasurementScope>
      <WindowChromeRegion corners={corners}>
        <View style={styles.centerColumn}>
          <WorkspaceExecutionDetails execution={execution} />
          <FloatingHeaderLayout header={header} floating={floating} headerHeight={headerHeight}>
            {(topOverlayInset) => (
              <StreamTopOverlayProvider value={topOverlayInset}>
                <View style={styles.centerContent}>
                  <View style={styles.content}>{children}</View>
                </View>
              </StreamTopOverlayProvider>
            )}
          </FloatingHeaderLayout>
          {sheets ?? null}
        </View>
      </WindowChromeRegion>
    </WorkspaceTabMeasurementScope>
  );
}

function WorkspaceExecutionDetails({ execution }: { execution: WorkspaceDescriptor["execution"] }) {
  const { t } = useTranslation();
  if (!execution) return null;
  return (
    <View style={styles.remoteExecution} testID="workspace-remote-execution">
      <Text numberOfLines={1} style={styles.remoteExecutionText}>
        {t("remoteExecution.workspace", { target: execution.targetId })} · {execution.cwd}
      </Text>
      <Text style={styles.remoteExecutionText}>{t("remoteExecution.globalInstructions")}</Text>
      <Text style={styles.remoteExecutionText}>{t("remoteExecution.unavailable")}</Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  remoteExecution: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface0,
  },
  remoteExecutionText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },

  centerColumn: {
    flex: 1,
    minHeight: 0,
  },
  centerContent: {
    flex: 1,
    minHeight: 0,
  },
  content: {
    flex: 1,
    minHeight: 0,
  },
}));
