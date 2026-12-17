import { BROWSER_ROUTE_APPROVAL_TIMEOUT_MS } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type {
  BrowserAutomationExecuteRequest,
  BrowserAutomationExecuteResponse,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type { DesktopHostBridge } from "@/desktop/host";
import { ensureHostBrowserProxy, readHostBrowserRouting } from "@/desktop/browser/proxy";
import {
  ensureWorkspaceBrowserRecord,
  getBrowserRecord,
  resolveBrowserRoutingMode,
  useBrowserStore,
} from "@/desktop/browser/store";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  buildWorkspaceTabPersistenceKey,
  parseWorkspaceTabPersistenceKey,
} from "@/workspace-tabs/model";

type RoutingCommand = Extract<
  BrowserAutomationExecuteRequest["command"],
  { command: "route" | "retry_proxy" }
>;
type Payload = BrowserAutomationExecuteResponse["payload"];
type SupportedRoute = Extract<ReturnType<typeof readHostBrowserRouting>, { support: "supported" }>;

interface Pane {
  serverId: string;
  workspaceId: string;
  browserId: string;
}

const presentedPanes = new Map<string, Pane>();

export function findWorkspaceBrowserTab(input: {
  serverId: string;
  workspaceId: string | undefined;
  browserId: string;
}): { workspaceKey: string; tabId: string } | null {
  if (!input.workspaceId) {
    return null;
  }
  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId: input.serverId,
    workspaceId: input.workspaceId,
  });
  if (!workspaceKey) {
    return null;
  }
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
  const tab = layout
    ? collectAllTabs(layout.root).find((candidate) => {
        return (
          candidate.target.kind === "browser" && candidate.target.browserId === input.browserId
        );
      })
    : null;
  return tab ? { workspaceKey, tabId: tab.tabId } : null;
}

export function preparePresentedBrowserRoutingPane(pane: Pane): (() => void) | undefined {
  if (!findWorkspaceBrowserTab(pane)) return undefined;
  ensureWorkspaceBrowserRecord(pane.browserId);
  return registerPresentedBrowserRoutingPane(pane);
}

export function registerPresentedBrowserRoutingPane(pane: Pane): () => void {
  presentedPanes.set(pane.browserId, pane);
  return () => {
    if (presentedPanes.get(pane.browserId) === pane) presentedPanes.delete(pane.browserId);
  };
}

export function listPresentedHostRouteTabs(
  scope: Omit<Pane, "browserId">,
  ownsTab: (pane: Pane) => boolean,
) {
  return [...presentedPanes.values()].flatMap((pane) => {
    if (
      pane.serverId !== scope.serverId ||
      pane.workspaceId !== scope.workspaceId ||
      !ownsTab(pane)
    ) {
      return [];
    }
    const record = getBrowserRecord(pane.browserId);
    if (!record || resolveBrowserRoutingMode(record, true) !== "host") return [];
    return [
      {
        browserId: pane.browserId,
        workspaceId: pane.workspaceId,
        url: record.url,
        title: record.title,
        isActive: true,
        isLoading: record.isLoading,
      },
    ];
  });
}

function denied(requestId: string, message: string): Payload {
  return { requestId, ok: false, error: { code: "browser_denied", message, retryable: false } };
}

function otherHostRouteExists(serverId: string, browserId: string): boolean {
  return Object.entries(useWorkspaceLayoutStore.getState().layoutByWorkspace).some(
    ([key, layout]) =>
      parseWorkspaceTabPersistenceKey(key)?.serverId === serverId &&
      collectAllTabs(layout.root).some(({ target }) => {
        if (target.kind !== "browser" || target.browserId === browserId) return false;
        const record = getBrowserRecord(target.browserId);
        return !record || resolveBrowserRoutingMode(record, true) === "host";
      }),
  );
}

export function createBrowserRoutingCommands() {
  const pending = new Map<
    string,
    {
      pane: Pane;
      current: () => boolean;
      approved: boolean;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  function drop(requestId: string) {
    const entry = pending.get(requestId);
    if (entry) clearTimeout(entry.timer);
    pending.delete(requestId);
    return entry;
  }

  async function execute(input: {
    request: BrowserAutomationExecuteRequest;
    command: RoutingCommand;
    serverId?: string;
    host?: DesktopHostBridge["browser"];
    readRouting: typeof readHostBrowserRouting;
    ownsTab: (pane: Pane) => boolean;
  }): Promise<Payload | null> {
    const { request, command, serverId, host, readRouting, ownsTab } = input;
    const { requestId, workspaceId } = request;
    const { browserId } = command.args;
    if (request.routingPhase === "cancel") {
      drop(requestId);
      return null;
    }

    if (request.routingPhase === "commit") {
      return commitLocalRoute({ requestId, browserId, serverId, workspaceId, command });
    }

    const pane = presentedPanes.get(browserId);
    const record = getBrowserRecord(browserId);
    if (!pane) {
      return denied(requestId, "Open the selected browser tab in its owning desktop window.");
    }
    if (pane.serverId !== serverId || pane.workspaceId !== workspaceId || !ownsTab(pane)) {
      return denied(requestId, "The selected browser tab is outside this workspace.");
    }
    if (!record) {
      return denied(requestId, "The selected browser tab no longer exists.");
    }
    const routing = readRouting(pane.serverId);
    if (routing.kind !== "remote" || routing.support !== "supported") {
      return denied(
        requestId,
        "The selected tab needs an online remote host that supports browser proxying.",
      );
    }
    const mode = resolveBrowserRoutingMode(record, true);
    const targetKey = JSON.stringify(routing);
    const current = () =>
      presentedPanes.get(browserId) === pane &&
      ownsTab(pane) &&
      getBrowserRecord(browserId) === record &&
      JSON.stringify(readRouting(pane.serverId)) === targetKey;

    if (command.command === "retry_proxy") {
      return retryFailedProxy({ requestId, pane, host, mode, record, routing });
    }
    if (command.args.mode === mode) {
      return { requestId, ok: true, result: { command: "route", browserId, mode } };
    }
    return command.args.mode === "host"
      ? switchToHostRoute({ requestId, pane, record, routing, current })
      : askForLocalRoute({ requestId, pane, host, record, current });
  }

  function commitLocalRoute(input: {
    requestId: string;
    browserId: string;
    serverId: string | undefined;
    workspaceId: string | undefined;
    command: RoutingCommand;
  }): Payload {
    const { requestId, browserId, serverId, workspaceId, command } = input;
    const entry = drop(requestId);
    if (
      !entry?.approved ||
      !entry.current() ||
      command.command !== "route" ||
      command.args.mode !== "local" ||
      entry.pane.browserId !== browserId ||
      entry.pane.serverId !== serverId ||
      entry.pane.workspaceId !== workspaceId
    ) {
      return denied(requestId, "The browser route changed or the approval expired.");
    }
    useBrowserStore.getState().setBrowserRoutingMode(browserId, "local");
    return { requestId, ok: true, result: { command: "route", browserId, mode: "local" } };
  }

  async function askForLocalRoute(input: {
    requestId: string;
    pane: Pane;
    host: DesktopHostBridge["browser"];
    record: NonNullable<ReturnType<typeof getBrowserRecord>>;
    current: () => boolean;
  }): Promise<Payload> {
    const { requestId, pane, host, record, current } = input;
    const { browserId } = pane;
    if (
      !host?.confirmLocalBrowserRoute ||
      [...pending.values()].some((entry) => entry.pane === pane)
    ) {
      return denied(requestId, "Desktop route approval is unavailable or already pending.");
    }
    const entry = {
      pane,
      current,
      approved: false,
      timer: setTimeout(() => drop(requestId), BROWSER_ROUTE_APPROVAL_TIMEOUT_MS + 2_000),
    };
    pending.set(requestId, entry);
    try {
      const approved = await host.confirmLocalBrowserRoute({ ...pane, url: record.url });
      if (!approved || pending.get(requestId) !== entry || !current()) {
        drop(requestId);
        return denied(
          requestId,
          "The desktop declined the route change or the browser tab changed.",
        );
      }
      entry.approved = true;
      return {
        requestId,
        ok: true,
        routingConsent: "approved",
        result: { command: "route", browserId, mode: "local" },
      };
    } catch (error) {
      drop(requestId);
      throw error;
    }
  }

  return {
    execute,
    dispose: () => {
      for (const requestId of pending.keys()) drop(requestId);
    },
  };
}

async function switchToHostRoute(input: {
  requestId: string;
  pane: Pane;
  record: NonNullable<ReturnType<typeof getBrowserRecord>>;
  routing: SupportedRoute;
  current: () => boolean;
}): Promise<Payload> {
  const { requestId, pane, record, routing, current } = input;
  const { browserId } = pane;
  const prepared = await ensureHostBrowserProxy({
    serverId: pane.serverId,
    target: routing.target,
    profileSlug: record.profileSlug,
  });
  if (prepared?.status !== "ready" || !current()) {
    return denied(requestId, "The host proxy could not be prepared for this browser tab.");
  }
  useBrowserStore.getState().setBrowserRoutingMode(browserId, "host");
  return { requestId, ok: true, result: { command: "route", browserId, mode: "host" } };
}

async function retryFailedProxy(input: {
  requestId: string;
  pane: Pane;
  host?: DesktopHostBridge["browser"];
  mode: "local" | "host";
  record: NonNullable<ReturnType<typeof getBrowserRecord>>;
  routing: SupportedRoute;
}): Promise<Payload> {
  const { requestId, pane, host, mode, record, routing } = input;
  if (mode !== "host" || !host?.retryFailedBrowserProxy) {
    return denied(requestId, "Retry requires a host-routed browser tab and a compatible desktop.");
  }
  if (otherHostRouteExists(pane.serverId, pane.browserId)) {
    return denied(requestId, "The browser proxy route is shared.");
  }
  const status = await host.retryFailedBrowserProxy({
    ...pane,
    target: routing.target,
    profileSlug: record.profileSlug,
  });
  if (status !== "ready") {
    return denied(
      requestId,
      "The proxy is shared, is not in a retryable failed state, or retry failed.",
    );
  }
  return {
    requestId,
    ok: true,
    result: { command: "retry_proxy", browserId: pane.browserId, mode: "host" },
  };
}
