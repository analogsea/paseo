// Install runtime polyfills before any other module evaluates. Keep this the first import.
// oxlint-disable-next-line import/no-unassigned-import -- Polyfills install on import.
import "./src/polyfills/install-early";
import { keepNativeSplash } from "./src/native-splash";
keepNativeSplash();

import { initializeBackgroundLifecycle } from "./src/push-notifications/background-lifecycle";

// Configure Unistyles before Expo Router pulls in any components using StyleSheet.
import "./src/styles/unistyles";
// oxlint-disable-next-line import/no-unassigned-import -- Preserve Expo's entry side effects.
import "@expo/metro-runtime";
// oxlint-disable-next-line import/no-unassigned-import -- Preserve Expo's entry side effects.
import "expo-router/build/fast-refresh";
import { renderRootComponent } from "expo-router/build/renderRootComponent";
import { preferencesMigrationMode } from "./src/android/preferences-migration/mode";

initializeBackgroundLifecycle();

if (preferencesMigrationMode()) {
  const { PreferencesMigrationStartup } =
    require("./src/android/preferences-migration/startup") as typeof import("./src/android/preferences-migration/startup");
  renderRootComponent(PreferencesMigrationStartup);
} else {
  // Keep the normal application path synchronous and unchanged.
  const { startWatchdog } = require("./src/watchdog") as typeof import("./src/watchdog");
  const { RootApp } = require("./src/root-app") as typeof import("./src/root-app");
  const { sweepOrphanedWorkspaceDrafts } =
    require("./src/workspace-tabs/sweep-orphaned-drafts") as typeof import("./src/workspace-tabs/sweep-orphaned-drafts");
  const { hydrateLastWorkspaceSelection } =
    require("./src/stores/navigation-active-workspace-store") as typeof import("./src/stores/navigation-active-workspace-store");
  const { queryClient } =
    require("./src/data/query-client") as typeof import("./src/data/query-client");
  const { getHostRuntimeStore } =
    require("./src/runtime/host-runtime") as typeof import("./src/runtime/host-runtime");
  const { useSessionStore } =
    require("./src/stores/session-store") as typeof import("./src/stores/session-store");
  const { pluginAudioOutput } =
    require("./src/plugins/audio-output") as typeof import("./src/plugins/audio-output");
  const { startPluginCatalogSync } =
    require("./src/plugins/catalog-sync") as typeof import("./src/plugins/catalog-sync");
  const { pluginExecutionApprovals } =
    require("./src/plugins/execution-approval") as typeof import("./src/plugins/execution-approval");
  const { pluginListQueryKey } =
    require("./src/plugins/plugin-list") as typeof import("./src/plugins/plugin-list");
  const { pluginRegistry } =
    require("./src/plugins/registry") as typeof import("./src/plugins/registry");
  startWatchdog();
  startPluginCatalogSync({
    hosts: getHostRuntimeStore(),
    features: {
      get: (serverId) => useSessionStore.getState().sessions[serverId]?.serverInfo ?? null,
      subscribe: (listener) => useSessionStore.subscribe(listener),
    },
    audio: pluginAudioOutput,
    registry: pluginRegistry,
    approvals: pluginExecutionApprovals,
    onCatalogChanged: (serverId) => {
      void queryClient.invalidateQueries({ queryKey: pluginListQueryKey(serverId) });
    },
  });
  void sweepOrphanedWorkspaceDrafts();
  // Startup routing waits for the remembered workspace; start reading it before the first render.
  void hydrateLastWorkspaceSelection();
  renderRootComponent(RootApp);
}
