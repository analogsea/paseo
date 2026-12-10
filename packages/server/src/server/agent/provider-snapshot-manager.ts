import {
  normalizeAgentModelCatalog,
  type ProviderOptions,
  type ProviderSnapshotEntry,
} from "@getpaseo/protocol/agent-types";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { Logger } from "pino";
import pLimit, { type LimitFunction } from "p-limit";

import { expandTilde } from "../../utils/path.js";
import { withTimeout } from "../../utils/promise-timeout.js";
import {
  filterSelectableAgentModels,
  type AgentClient,
  type AgentClientAvailability,
  type AgentCreateConfigParent,
  type AgentMode,
  type AgentModelDefinition,
  type AgentProvider,
  type FetchCatalogOptions,
  type ProviderCatalog as RawProviderCatalog,
} from "./agent-sdk-types.js";
import { ProviderCatalogCache } from "./provider-catalog-cache.js";
import {
  raceProviderRefreshAbort,
  runProviderRefreshWithDeadline,
} from "./provider-refresh-deadline.js";
import type { ManagedAgent } from "./agent-manager.js";
import type { WorkspaceGitService } from "../workspace-git-service.js";
import type { ManagedProcessRegistry } from "../managed-processes/managed-processes.js";
import {
  CURSOR_SDK_PROVIDER,
  CursorSdkSignIn,
  getCursorSdkEnvKey,
} from "./providers/cursor-sdk-auth.js";
import { CursorSdkAvailabilityError } from "./providers/cursor-sdk-availability.js";
import type { OpenCodeBridge } from "./providers/opencode/bridge.js";
import type {
  AgentProviderRuntimeSettingsMap,
  ProviderOverride,
} from "./provider-launch-config.js";
import {
  applyProviderCatalogModelPolicies,
  buildProviderRegistry,
  sameProviderRuntimeConfig,
  shutdownAgentClients,
  type ProviderDefinition,
} from "./provider-registry.js";
import { providerClientLifetimes } from "./provider-client-lifecycle.js";
import { killExitingClaudeModelDiscoveries } from "./providers/claude/model-discovery.js";
import { OpenCodeServerManager } from "./providers/opencode/server-manager.js";
import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";
import { applyMutableProviderConfigToOverrides } from "../daemon-config-store.js";
import {
  formatProviderDiagnostic,
  formatProviderDiagnosticError,
} from "./providers/diagnostic-utils.js";
import type { MutableDaemonConfig } from "../daemon-config-store.js";
import type { HubExecutionAgentValidationIssue } from "@getpaseo/protocol/messages";
import {
  type AgentConfigurationValidationInput,
  validateAgentConfigurationAgainstProvider,
} from "./agent-configuration-validator.js";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { PluginAgentClientRegistry } from "./plugin-provider.js";
import { convertLegacyClaudeUltracode, resolveAdapter } from "./option-controls.js";
import { ProviderInstallations } from "./provider-installation/provider-installations.js";
import {
  ProviderRefreshSchedule,
  systemProviderRefreshTimers,
  type ProviderRefreshTimers,
} from "./provider-refresh-schedule.js";

const DEFAULT_REFRESH_TIMEOUT_MS = 120_000;
const MAX_REFRESH_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_DIAGNOSTIC_TIMEOUT_MS = 120_000;
const CATALOG_RETRY_DELAY_MS = 60_000;
const SNAPSHOT_TARGET_IDLE_MS = 30 * 60_000;
const MAX_IDLE_WORKSPACE_TARGETS = 64;
const USAGE_PROVIDER_ACTIVITY_TIMEOUT_MS = 5_000;
const USAGE_PROVIDER_ACTIVITY_TTL_MS = 300_000;
const PROVIDER_REFRESH_DEADLINE_ENV = "PASEO_PROVIDER_REFRESH_TIMEOUT_MS";
/** How long shutdown waits for aborted probes; a provider ignoring the abort must not hang it. */
const PROBE_SHUTDOWN_GRACE_MS = 10_000;
export const GLOBAL_PROVIDER_SNAPSHOT_KEY = "paseo:global";

function validRefreshDeadline(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_REFRESH_TIMEOUT_MS
    ? value
    : undefined;
}

function providerRefreshDeadline(configured: number | undefined): number {
  const explicit = validRefreshDeadline(configured);
  if (explicit !== undefined) return explicit;
  return (
    validRefreshDeadline(Number(process.env[PROVIDER_REFRESH_DEADLINE_ENV])) ??
    DEFAULT_REFRESH_TIMEOUT_MS
  );
}

function resolveDiagnosticTimeoutMs(option: number | undefined, refreshTimeoutMs: number): number {
  if (typeof option === "number" && Number.isFinite(option) && option > 0) {
    return option;
  }
  return Math.max(refreshTimeoutMs, DEFAULT_DIAGNOSTIC_TIMEOUT_MS);
}

function omitProviderOverrides(
  overrides: Record<string, ProviderOverride> | undefined,
  providers: readonly string[],
): Record<string, ProviderOverride> | undefined {
  if (!overrides || providers.length === 0) return overrides;
  const nextOverrides = { ...overrides };
  for (const provider of providers) delete nextOverrides[provider];
  return Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
}

/** Published values are shared read-only; provider-owned data is detached at publication. */
export interface ProviderSnapshotRecord {
  readonly entry: ProviderSnapshotEntry;
  readonly contentHash: string;
}

export interface ProviderSnapshot {
  readonly cwd: string;
  readonly records: readonly ProviderSnapshotRecord[];
}

export interface ProviderSnapshotTransition {
  readonly previous: ProviderSnapshot;
  readonly current: ProviderSnapshot;
  readonly policyChanged?: true;
}

type ProviderSnapshotChangeListener = (transition: ProviderSnapshotTransition) => void;

export interface ProviderSnapshotManagerOptions {
  logger: Logger;
  runtimeSettings?: AgentProviderRuntimeSettingsMap;
  providerOverrides?: Record<string, ProviderOverride>;
  workspaceGitService?: Pick<WorkspaceGitService, "resolveRepoRoot">;
  managedProcesses?: ManagedProcessRegistry;
  isDev?: boolean;
  extraClients?: Partial<Record<AgentProvider, AgentClient>>;
  refreshTimeoutMs?: number;
  diagnosticTimeoutMs?: number;
  openCodeBridge?: OpenCodeBridge;
  /** Optional path to persist non-background provider catalogs across daemon restarts. */
  catalogCachePath?: string;
  /** Refreshes enabled providers in the background; omitted, catalogues refresh only on request. */
  backgroundRefresh?: ProviderBackgroundRefreshOptions;
}

export interface ProviderBackgroundRefreshOptions {
  intervalMs: number;
  timers?: ProviderRefreshTimers;
}

/**
 * Why a catalogue is probed although it may hold a result. A background refresh joins discovery
 * in flight and publishes only a changed catalogue; a failure keeps a ready one.
 */
type RefreshReason = "manual" | "background";

interface ProviderSnapshotRefreshOptions {
  cwd: string;
  providers?: AgentProvider[];
}

interface ProviderSnapshotWarmUpOptions {
  cwd?: string | null;
  providers?: AgentProvider[];
}

interface ProviderSnapshotReadOptions {
  cwd?: string | null;
  providers?: AgentProvider[];
  wait?: boolean;
}

interface ApplyMutableProviderConfigOptions {
  removeProviders?: readonly string[];
  replace?: boolean;
}

export interface PreparedMutableProviderConfig {
  agentManagerState: AgentManagerProviderState;
  commit(): void;
  discard(): void;
}

interface ProviderSnapshotProviderOptions {
  cwd?: string | null;
  provider: AgentProvider;
  wait?: boolean;
}

export interface ResolveProviderCreateConfigOptions {
  cwd?: string | null;
  provider: AgentProvider;
  requestedMode: string | undefined;
  providerOptions: ProviderOptions | undefined;
  parent: ManagedAgent | null;
  unattended: boolean;
}

export interface ResolvedProviderCreateConfig {
  modeId: string | undefined;
  providerOptions: ProviderOptions | undefined;
}

interface ResolveDefaultModelOptions {
  provider: AgentProvider;
  requestedModel?: string | null;
  cwd?: string;
}

export interface ProviderDiagnosticResult {
  provider: AgentProvider;
  diagnostic: string;
}

export interface AgentManagerProviderState {
  providerDefinitions: Partial<
    Record<
      AgentProvider,
      Pick<ProviderDefinition, "enabled" | "derivedFromProviderId" | "applyToolPolicy"> & {
        policyCatalog?: (cwd: string) => Promise<AgentModelDefinition[]>;
      }
    >
  >;
  clients: Partial<Record<AgentProvider, AgentClient>>;
  retiredProviders?: readonly AgentProvider[];
}

/** A manual refresh forces the provider; a background one never weakens it. */
function strongerRefresh(
  first: RefreshReason | undefined,
  second: RefreshReason | undefined,
): RefreshReason | undefined {
  return first === "manual" || second === "manual" ? "manual" : (first ?? second);
}

interface ProviderLoadOptions {
  snapshotCwd: string;
  providers: AgentProvider[];
  catalogScope: ProviderCatalogScope;
  refresh?: RefreshReason;
}
interface CatalogBinding {
  key?: string;
  failure?: ProviderSnapshotRecord;
  /** Prevents passive reads from superseding a manual key lookup. */
  refresh?: RefreshReason;
  promise: Promise<void>;
  pending: boolean;
}

interface ProviderCatalog {
  result?: ProviderSnapshotRecord;
  stale?: RefreshReason;
  load?: Promise<void>;
  raw?: RawProviderCatalog;
  failure?: { entry: ProviderSnapshotEntry; retryAt: number };
}

interface RegistryGeneration {
  definitions: Record<AgentProvider, ProviderDefinition>;
  order: readonly AgentProvider[];
  providerStates: ReadonlyMap<
    AgentProvider,
    { initial: ProviderSnapshotRecord; discoveryLimit: LimitFunction }
  >;
}

interface Target {
  observers: number;
  bindings: Map<AgentProvider, CatalogBinding>;
  snapshot: ProviderSnapshot;
  lastReadAt: number;
  pending: number;
}

type ProviderCatalogScope = { scope: "global" } | { scope: "workspace"; cwd: string };

interface ProviderSnapshotTarget {
  snapshotCwd: string;
  catalogScope: ProviderCatalogScope;
}

export class ProviderSnapshotManager {
  private readonly catalogs = new Map<string, Map<AgentProvider, ProviderCatalog>>();
  private readonly targets = new Map<string, Target>();
  private readonly usageActivityCache = new Map<AgentProvider, { at: number; active: boolean }>();
  private readonly events = new EventEmitter();
  private destroyed = false;
  /** Aborts provider work in flight when the manager stops. */
  private readonly stopped = new AbortController();
  private readonly runningProbes = new Set<Promise<void>>();
  private refreshTimeoutMs: number;
  private diagnosticTimeoutMs: number;
  private readonly logger: Logger;
  private readonly workspaceGitService?: Pick<WorkspaceGitService, "resolveRepoRoot">;
  private readonly managedProcesses?: ManagedProcessRegistry;
  private readonly openCodeBridge?: OpenCodeBridge;
  private readonly isDev: boolean;
  private readonly extraClients: Partial<Record<AgentProvider, AgentClient>>;
  private runtimeSettings: AgentProviderRuntimeSettingsMap | undefined;
  private providerOverrides: Record<string, ProviderOverride> | undefined;
  private baseProviderOverrides: Record<string, ProviderOverride> | undefined;
  private generation: RegistryGeneration;
  private providerClients: Record<AgentProvider, AgentClient>;
  private readonly ownedClients = new Set<AgentClient>();
  private readonly retiringClients = new Set<Promise<void>>();
  private usedClaudeClient = false;
  private usedOpenCodeClient = false;
  private readonly pluginProviders: PluginAgentClientRegistry;
  /** Installation links and versions; separate from availability and discovery. */
  readonly installations: ProviderInstallations;
  private pluginProvidersSettled = false;
  private readonly catalogCache: ProviderCatalogCache | null;
  private readonly refreshSchedule: ProviderRefreshSchedule | null;
  private readonly refreshTimers: ProviderRefreshTimers;

  constructor(options: ProviderSnapshotManagerOptions) {
    this.logger = options.logger;
    this.catalogCache = options.catalogCachePath
      ? new ProviderCatalogCache(options.catalogCachePath, this.logger)
      : null;
    this.pluginProviders = new PluginAgentClientRegistry(
      options.logger.child({ module: "plugin-providers" }),
    );
    this.workspaceGitService = options.workspaceGitService;
    this.managedProcesses = options.managedProcesses;
    this.openCodeBridge = options.openCodeBridge;
    this.isDev = options.isDev === true;
    this.extraClients = options.extraClients ?? {};
    this.runtimeSettings = options.runtimeSettings;
    this.providerOverrides = options.providerOverrides;
    this.baseProviderOverrides = options.providerOverrides;
    this.refreshTimeoutMs = providerRefreshDeadline(options.refreshTimeoutMs);
    this.diagnosticTimeoutMs = resolveDiagnosticTimeoutMs(
      options.diagnosticTimeoutMs,
      this.refreshTimeoutMs,
    );
    this.generation = this.createGeneration(
      this.buildRegistry(this.runtimeSettings, this.providerOverrides),
      this.providerOverrides,
    );
    this.providerClients = {
      ...this.extraClients,
    } as Record<AgentProvider, AgentClient>;
    for (const client of Object.values(this.providerClients)) this.ownedClients.add(client);
    this.installations = new ProviderInstallations({
      logger: options.logger.child({ module: "provider-installations" }),
      resolveClient: (provider) => {
        const definition = this.generation.definitions[provider];
        return definition ? this.ensureClient(provider, definition) : null;
      },
      refreshProvider: (provider) => this.refreshSettingsSnapshot({ providers: [provider] }),
    });
    this.refreshTimers = options.backgroundRefresh?.timers ?? systemProviderRefreshTimers;
    this.refreshSchedule = options.backgroundRefresh
      ? new ProviderRefreshSchedule({
          intervalMs: options.backgroundRefresh.intervalMs,
          timers: this.refreshTimers,
          refresh: (provider) => this.refreshAllTargets([provider], "background"),
          logger: options.logger,
        })
      : null;
    this.refreshSchedule?.setProviders(this.getBackgroundRefreshProviderIds());
  }

  readonly cursorSdkSignIn = new CursorSdkSignIn(
    () =>
      Boolean(
        getCursorSdkEnvKey(
          this.generation.definitions[CURSOR_SDK_PROVIDER]?.configuration?.runtimeSettings,
        ),
      ),
    () => {
      void this.refreshSettingsSnapshot({ providers: [CURSOR_SDK_PROVIDER] });
    },
  );

  getSnapshot(cwd?: string): ProviderSnapshot {
    const target = resolveProviderSnapshotTarget(cwd);
    return this.getSnapshotForTarget(target);
  }

  observeWorkspace(cwd: string): () => void {
    const target = this.getOrCreateTarget(resolveSnapshotCwd(cwd));
    target.observers++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      target.observers--;
    };
  }

  private observedWorkspaceTargets(): ProviderSnapshotTarget[] {
    return [...this.targets].flatMap(([cwd, target]) =>
      target.observers > 0 ? [createWorkspaceSnapshotTarget(cwd)] : [],
    );
  }

  async refreshSnapshotForCwd(options: ProviderSnapshotRefreshOptions): Promise<void> {
    const snapshotCwd = resolveSnapshotCwd(options.cwd);
    const target = createWorkspaceSnapshotTarget(snapshotCwd);
    const providers = this.resolveRefreshProviders(options.providers);
    const providersToRefresh = providers ?? this.getProviderIds();
    await this.refreshProviders(target, providersToRefresh, "manual");
  }

  async refreshSettingsSnapshot(
    options: Omit<ProviderSnapshotRefreshOptions, "cwd"> = {},
  ): Promise<void> {
    const providers = this.resolveRefreshProviders(options.providers);
    await this.refreshAllTargets(providers ?? this.getProviderIds(), "manual");
  }

  private async refreshAllTargets(
    providers: AgentProvider[],
    reason: RefreshReason,
  ): Promise<void> {
    const target = createGlobalSnapshotTarget();
    this.pruneTargets();
    await this.refreshProviders(target, providers, reason);
    if (this.destroyed) return;
    const globalBindings = this.targets.get(target.snapshotCwd)?.bindings;
    // The global keys already published everywhere they are bound. Mark other keys
    // stale once, then let the live workspaces share discovery where their keys match.
    for (const [key, catalogs] of this.catalogs) {
      for (const provider of providers) {
        if (globalBindings?.get(provider)?.key === key) continue;
        const catalog = catalogs.get(provider);
        if (catalog) catalog.stale = strongerRefresh(catalog.stale, reason);
      }
    }
    await Promise.all(
      this.observedWorkspaceTargets().map((workspace) => this.warmUp(workspace, providers)),
    );
  }

  async warmUpSnapshotForCwd(options: ProviderSnapshotWarmUpOptions): Promise<void> {
    const target = resolveProviderSnapshotTarget(options.cwd);
    const snapshotCwd = target.snapshotCwd;
    const providers = this.resolveRefreshProviders(options.providers);
    if (options.providers && providers?.length === 0) {
      return;
    }

    const providersToWarm = this.resolveProvidersToWarm(snapshotCwd, providers);
    if (providersToWarm.length === 0) {
      return;
    }
    await this.warmUp(target, providersToWarm);
  }

  async refresh(options: ProviderSnapshotRefreshOptions): Promise<void> {
    await this.refreshSnapshotForCwd(options);
  }

  listRegisteredProviderIds(): AgentProvider[] {
    return this.getProviderIds();
  }

  hasProvider(provider: AgentProvider): boolean {
    return Object.prototype.hasOwnProperty.call(this.generation.definitions, provider);
  }

  supportsConfigRequiredProvider(provider: AgentProvider): boolean {
    return this.pluginProviders.definitions()[provider]?.requiresConfiguration === true;
  }

  getProviderLabel(provider: AgentProvider): string {
    return this.generation.definitions[provider]?.label ?? provider;
  }

  getAgentManagerProviderState(): AgentManagerProviderState {
    return this.createAgentManagerState(this.generation.definitions, this.providerClients);
  }

  private createAgentManagerState(
    definitions: Record<AgentProvider, ProviderDefinition>,
    providerClients: Record<AgentProvider, AgentClient>,
  ): AgentManagerProviderState {
    const providerDefinitions: AgentManagerProviderState["providerDefinitions"] = {};
    const clients: AgentManagerProviderState["clients"] = {};
    for (const [provider, definition] of Object.entries(definitions)) {
      providerDefinitions[provider] = {
        enabled: definition.enabled,
        derivedFromProviderId: definition.derivedFromProviderId,
        applyToolPolicy: definition.applyToolPolicy,
        ...(definition.configuration?.modelPolicies && {
          policyCatalog: async (cwd: string) =>
            (await this.getReadyProvider({ provider, cwd, wait: true })).models ?? [],
        }),
      };
      if (definition.enabled) {
        clients[provider] = this.ensureClient(provider, definition, providerClients);
      }
    }
    for (const [provider, client] of Object.entries(this.extraClients)) {
      if (client) {
        clients[provider] = client;
      }
    }
    return { providerDefinitions, clients };
  }

  /** Called after built-in and configured plugin startup has completed, including disabled plugins. */
  settlePluginProviders(): void {
    if (this.pluginProvidersSettled) return;
    this.pluginProvidersSettled = true;
    this.warnUnknownProviderOverrides();
  }

  private warnUnknownProviderOverrides(): void {
    if (!this.pluginProvidersSettled) return;
    for (const [provider, override] of Object.entries(this.providerOverrides ?? {})) {
      if (!override.extends && !this.generation.definitions[provider]) {
        this.logger.warn({ provider }, "Provider override matches no registered provider");
      }
    }
  }

  replacePluginProviders(
    registrations: readonly ProviderRegistration[],
  ): AgentManagerProviderState {
    for (const registration of registrations) {
      if (BUILTIN_PROVIDER_IDS.includes(registration.id) || this.extraClients[registration.id]) {
        throw new Error(`Plugin provider '${registration.id}' conflicts with a built-in provider`);
      }
    }
    const previousPlugins = this.pluginProviders.definitions();
    const clients = { ...this.providerClients };
    // Materialize fallible installed clients before retiring any plugin runtime.
    this.createAgentManagerState(this.generation.definitions, clients);
    this.pluginProviders.replace(registrations);
    const plugins = this.pluginProviders.definitions();
    const retiredProviders = Object.keys(previousPlugins).filter(
      (provider) =>
        previousPlugins[provider] !== plugins[provider] &&
        !this.providerOverrides?.[provider]?.extends,
    );
    const definitions = this.buildRegistry(this.runtimeSettings, this.providerOverrides);
    const changed = new Set<AgentProvider>();
    for (const provider of new Set([...this.generation.order, ...Object.keys(definitions)])) {
      const before = this.generation.definitions[provider];
      const after = definitions[provider];
      const registrationChanged =
        previousPlugins[provider] !== plugins[provider] &&
        !this.providerOverrides?.[provider]?.extends;
      if (
        registrationChanged ||
        !before ||
        !after ||
        !isDeepStrictEqual(before.configuration, after.configuration)
      ) {
        changed.add(provider);
        delete clients[provider];
      } else {
        definitions[provider] = before;
      }
    }
    const generation = this.createGeneration(definitions, this.providerOverrides);
    const state = this.createAgentManagerState(definitions, clients);
    this.installGeneration(generation, clients, changed);
    return { ...state, retiredProviders };
  }

  private ensureClient(
    provider: AgentProvider,
    definition: ProviderDefinition,
    clients = this.providerClients,
  ): AgentClient {
    const existing = clients[provider];
    if (existing) {
      return existing;
    }
    const client = definition.createClient(this.logger);
    clients[provider] = client;
    this.ownedClients.add(client);
    const base = definition.derivedFromProviderId ?? provider;
    if (base === "claude") this.usedClaudeClient = true;
    if (base === "opencode") this.usedOpenCodeClient = true;
    return client;
  }

  private retireClients(
    previous: Record<AgentProvider, AgentClient>,
    next: Record<AgentProvider, AgentClient>,
  ): void {
    const remaining = new Set(Object.values(next));
    for (const client of new Set(Object.values(previous))) {
      if (remaining.has(client)) continue;
      const retire = () => {
        if (!this.ownedClients.delete(client)) return;
        const task = shutdownAgentClients([client], this.logger, "retire");
        this.retiringClients.add(task);
        void task.then(() => this.retiringClients.delete(task));
      };
      const lifetime = providerClientLifetimes.get(client);
      if (lifetime) lifetime.retire(retire);
      else retire();
    }
  }

  async resolveUsageLaunch(provider: string) {
    const definition = this.generation.definitions[provider];
    if (!definition?.enabled) return undefined;
    return this.ensureClient(provider, definition).resolveUsageLaunch?.();
  }

  /**
   * Whether `provider` (or a custom provider derived from it) is enabled and installed on this
   * host. Used as a hint for whether discovered usage accounts start shown.
   */
  async isProviderActiveForUsage(
    provider: string,
    options: { forceRefresh?: boolean; timeoutMs?: number; ttlMs?: number } = {},
  ): Promise<boolean> {
    const matching = this.generation.order
      .map((id) => ({ id, definition: this.generation.definitions[id] }))
      .filter(
        (candidate): candidate is { id: AgentProvider; definition: ProviderDefinition } =>
          candidate.definition !== undefined &&
          candidate.definition.enabled &&
          (candidate.id === provider || candidate.definition.derivedFromProviderId === provider),
      );
    if (matching.length === 0) return false;

    const forceRefresh = options.forceRefresh === true;
    const ttlMs = options.ttlMs ?? USAGE_PROVIDER_ACTIVITY_TTL_MS;
    const timeoutMs = options.timeoutMs ?? USAGE_PROVIDER_ACTIVITY_TIMEOUT_MS;
    const now = Date.now();

    const unresolved: Array<{ id: AgentProvider; definition: ProviderDefinition }> = [];
    if (forceRefresh) {
      unresolved.push(...matching);
    } else {
      for (const candidate of matching) {
        const cached = this.usageActivityCache.get(candidate.id);
        if (cached && now - cached.at < ttlMs) {
          if (cached.active) return true;
          continue;
        }
        unresolved.push(candidate);
      }
      if (unresolved.length === 0) return false;
    }

    const results = await Promise.all(
      unresolved.map(({ id, definition }) => this.probeUsageActivity(id, definition, timeoutMs)),
    );
    return results.some(Boolean);
  }

  private async probeUsageActivity(
    provider: AgentProvider,
    definition: ProviderDefinition,
    timeoutMs: number,
  ): Promise<boolean> {
    const generation = this.generation;
    const controller = new AbortController();
    const timedOut = Symbol("usage-provider-activity-timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof timedOut>((finish) => {
      timer = setTimeout(() => {
        controller.abort();
        finish(timedOut);
      }, timeoutMs);
    });
    const probe = this.ensureClient(provider, definition)
      .isAvailable(controller.signal, { scope: "global", force: true })
      .then(
        (active) => ({ ok: true as const, active }),
        () => ({ ok: false as const, active: false }),
      );
    try {
      const outcome = await Promise.race([probe, deadline]);
      if (outcome === timedOut) {
        // Fail open without caching when a slow probe misses the deadline; a subsequent read
        // picks up the real status once the provider snapshot finishes loading.
        return true;
      }
      if (outcome.ok && this.generation === generation) {
        this.usageActivityCache.set(provider, { at: Date.now(), active: outcome.active });
      }
      return outcome.active;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async listProviders(input: ProviderSnapshotReadOptions = {}): Promise<ProviderSnapshotEntry[]> {
    const target = resolveProviderSnapshotTarget(input.cwd);
    let snapshot: ProviderSnapshot;
    if (input.wait) {
      const currentTarget = this.getOrCreateTarget(target.snapshotCwd);
      await this.warmUpSnapshotForCwd({ cwd: input.cwd, providers: input.providers });
      snapshot = currentTarget.snapshot;
    } else {
      snapshot = this.getSnapshotForTarget(target, input.providers);
    }
    const providerFilter = input.providers ? new Set(input.providers) : null;
    const entries = snapshot.records.map(({ entry }) => entry);
    return providerFilter ? entries.filter((entry) => providerFilter.has(entry.provider)) : entries;
  }

  async getProvider(input: ProviderSnapshotProviderOptions): Promise<ProviderSnapshotEntry> {
    const entry = (await this.listProviders({ ...input, providers: [input.provider] })).find(
      (candidate) => candidate.provider === input.provider,
    );
    if (!entry) {
      throw new Error(`Provider ${input.provider} is not configured`);
    }
    return entry;
  }

  async validateAgentConfiguration(
    input: AgentConfigurationValidationInput,
  ): Promise<HubExecutionAgentValidationIssue[]> {
    if (!this.hasProvider(input.provider)) {
      return [
        {
          path: ["provider"],
          message: `Provider '${input.provider}' is not configured`,
        },
      ];
    }

    const provider = await this.getProvider({
      provider: input.provider,
      cwd: input.cwd,
      wait: true,
    });
    if (!provider.enabled) {
      return [{ path: ["provider"], message: `Provider '${input.provider}' is disabled` }];
    }
    if (provider.status !== "ready") {
      return [
        {
          path: ["provider"],
          message:
            provider.status === "error" && provider.error
              ? provider.error
              : `Provider '${input.provider}' is not available`,
        },
      ];
    }

    return validateAgentConfigurationAgainstProvider({
      input: convertLegacyClaudeUltracode(
        input,
        resolveAdapter({
          provider: input.provider,
          extendsOf: (id) => this.generation.definitions[id]?.derivedFromProviderId,
        }),
      ),
      provider,
    });
  }

  async listModels(input: ProviderSnapshotProviderOptions): Promise<AgentModelDefinition[]> {
    const entry = await this.getReadyProvider(input);
    return filterSelectableAgentModels(entry.models);
  }

  async listModes(input: ProviderSnapshotProviderOptions): Promise<AgentMode[]> {
    const entry = await this.getReadyProvider(input);
    return entry.modes ?? [];
  }

  async resolveDefaultModel(input: ResolveDefaultModelOptions): Promise<string | undefined> {
    try {
      const trimmed = input.requestedModel?.trim();
      if (trimmed) {
        return trimmed;
      }
      const models = await this.listModels({
        provider: input.provider,
        cwd: input.cwd ? expandTilde(input.cwd) : undefined,
        wait: true,
      });
      const preferred = models.find((model) => model.isDefault) ?? models[0];
      return preferred?.id;
    } catch (error) {
      this.logger.warn({ err: error, provider: input.provider }, "Failed to resolve default model");
      return undefined;
    }
  }

  async validateLaunchModel(input: {
    provider: AgentProvider;
    model?: string | null;
    cwd: string;
    env?: Record<string, string>;
    placementPending?: boolean;
    canReject?: () => Promise<boolean>;
  }): Promise<string | undefined> {
    const model = input.model;
    const definition = this.generation.definitions[input.provider];
    // Derived and overridden providers can have a catalog that differs from their runtime.
    if (!model || !definition?.enabled || definition.derivedFromProviderId || input.env) return;
    const client = this.ensureClient(input.provider, definition);
    const checkModelAvailability = client.checkModelAvailability?.bind(client);
    if (!checkModelAvailability) return;
    const configured = definition.configuration;
    if (
      configured &&
      [...configured.profileModels, ...configured.additionalModels].some((row) => row.id === model)
    ) {
      return;
    }

    const warning = `Could not verify model '${model}' for provider '${input.provider}' because its model catalog was unavailable. Continuing with the requested model.`;
    let result;
    try {
      const entry = await this.getLaunchValidationCatalog(input);
      if (entry.models?.some((row) => row.id === model || row.aliases?.includes(model))) return;
      if (input.placementPending) {
        return `Could not verify model '${model}' before creating the worktree. Continuing with the requested model.`;
      }

      if (input.provider === CURSOR_SDK_PROVIDER && entry.status !== "ready") return warning;

      result = await runProviderRefreshWithDeadline({
        label: definition.label,
        timeoutMs: Math.min(this.refreshTimeoutMs, 5_000),
        signal: this.stopped.signal,
        operation: (context) =>
          checkModelAvailability({ cwd: expandTilde(input.cwd), model }, context),
      });
    } catch (error) {
      this.logger.debug({ err: error, provider: input.provider }, "Model validation unavailable");
      return warning;
    }
    if (result?.available === false) {
      const canReject = await input.canReject?.().catch(() => false);
      if (canReject === false) {
        return `Could not verify model '${model}' before creating the worktree because its provider settings may differ. Continuing with the requested model.`;
      }
      throw Object.assign(
        new Error(
          `Unknown model '${model}' for provider '${input.provider}'. Available models include: ${result.models.slice(0, 5).join(", ")}.`,
        ),
        { code: "UNKNOWN_MODEL" },
      );
    }
  }

  private getLaunchValidationCatalog(input: {
    provider: AgentProvider;
    cwd: string;
    placementPending?: boolean;
  }): Promise<ProviderSnapshotEntry> {
    // Cursor's own check reuses the native rows populated by this shared snapshot load.
    const wait = input.provider === CURSOR_SDK_PROVIDER && !input.placementPending;
    const read = this.getProvider({ provider: input.provider, cwd: input.cwd, wait });
    return wait
      ? withTimeout(
          read,
          Math.min(this.refreshTimeoutMs, 5_000),
          "Cursor catalog validation timed out",
        )
      : read;
  }

  async resolveCreateConfig(
    input: ResolveProviderCreateConfigOptions,
  ): Promise<ResolvedProviderCreateConfig> {
    const request = { cwd: input.cwd, provider: input.provider, wait: true };
    const definition = this.requireProvider(input.provider);
    const snapshot = await this.getProvider(request);
    const allowCatalogFailure =
      snapshot.enabled &&
      snapshot.status === "error" &&
      this.ensureClient(input.provider, definition).checkModelAvailability;
    const entry =
      (snapshot.status === "ready" && snapshot.enabled) || allowCatalogFailure
        ? snapshot
        : await this.getReadyProvider(request);
    const parent = input.parent ? this.resolveParent(input.parent) : null;
    return definition.resolveCreateConfig({
      provider: input.provider,
      requestedMode: input.requestedMode,
      providerOptions: input.providerOptions,
      parent,
      unattended: input.unattended || parent?.isUnattended === true,
      availableModes: entry.modes ?? definition.modes ?? [],
    });
  }

  async getProviderDiagnostic(provider: AgentProvider): Promise<ProviderDiagnosticResult> {
    const definition = this.generation.definitions[provider];
    if (!definition) {
      return {
        provider,
        diagnostic: formatProviderDiagnostic(provider, [
          { label: "Error", value: `Provider ${provider} is not configured` },
        ]),
      };
    }

    const baseDiagnosticPromise = this.getBaseProviderDiagnostic(provider, definition);
    const snapshotEntryPromise = this.refreshDiagnosticSnapshotEntry(provider);
    const [baseDiagnostic, entry] = await Promise.all([
      baseDiagnosticPromise,
      snapshotEntryPromise,
    ]);

    const modelCount = entry.status === "ready" ? String(entry.models?.length ?? 0) : "—";
    const status = formatProviderStatus(entry);
    const globalBinding = this.targets.get(GLOBAL_PROVIDER_SNAPSHOT_KEY)?.bindings.get(provider);
    const failure = globalBinding?.key
      ? this.catalogs.get(globalBinding.key)?.get(provider)?.failure
      : undefined;
    const lastRefresh =
      failure && entry.status === "ready"
        ? `\n  Last refresh: ${formatProviderStatus(failure.entry)}`
        : "";
    const diagnostic = `${baseDiagnostic}\n  Models: ${modelCount}\n  Status: ${status}${lastRefresh}`;
    return { provider, diagnostic };
  }

  applyMutableProviderConfig(
    mutableProviders: MutableDaemonConfig["providers"] | undefined,
    options: ApplyMutableProviderConfigOptions = {},
  ): AgentManagerProviderState {
    const prepared = this.prepareMutableProviderConfig(mutableProviders, options);
    prepared.commit();
    return prepared.agentManagerState;
  }

  prepareMutableProviderConfig(
    mutableProviders: MutableDaemonConfig["providers"] | undefined,
    options: ApplyMutableProviderConfigOptions = {},
  ): PreparedMutableProviderConfig {
    const baseProviderOverrides = options.replace
      ? undefined
      : omitProviderOverrides(this.baseProviderOverrides, options.removeProviders ?? []);
    const runtimeSettings = options.replace ? undefined : this.runtimeSettings;
    const providerOverrides = applyMutableProviderConfigToOverrides(
      baseProviderOverrides,
      mutableProviders,
    );
    const definitions = this.buildRegistry(
      runtimeSettings,
      providerOverrides,
      this.generation.definitions,
    );
    const changed = new Set<AgentProvider>();
    const policyChanged = new Set<AgentProvider>();
    const clients = { ...this.providerClients };
    for (const provider of new Set([...this.generation.order, ...Object.keys(definitions)])) {
      const before = this.generation.definitions[provider];
      const after = definitions[provider];
      if (
        !before ||
        !after ||
        !sameProviderRuntimeConfig(before.configuration, after.configuration)
      ) {
        changed.add(provider);
        delete clients[provider];
      } else if (!isDeepStrictEqual(before.configuration, after.configuration)) {
        policyChanged.add(provider);
      } else {
        definitions[provider] = before;
      }
    }
    Object.assign(clients, this.extraClients);
    const previousClients = this.providerClients;
    const generation = this.createGeneration(definitions, providerOverrides);
    let agentManagerState: AgentManagerProviderState;
    try {
      agentManagerState = this.createAgentManagerState(definitions, clients);
    } catch (error) {
      this.retireClients(clients, previousClients);
      throw error;
    }
    let settled = false;
    return {
      agentManagerState,
      commit: () => {
        if (settled) return;
        settled = true;
        this.baseProviderOverrides = baseProviderOverrides;
        this.runtimeSettings = runtimeSettings;
        this.providerOverrides = providerOverrides;
        this.installGeneration(generation, clients, changed, policyChanged);
      },
      discard: () => {
        if (settled) return;
        settled = true;
        this.retireClients(clients, previousClients);
      },
    };
  }

  private installGeneration(
    generation: RegistryGeneration,
    clients: Record<AgentProvider, AgentClient>,
    changed: ReadonlySet<AgentProvider>,
    policyChanged: ReadonlySet<AgentProvider> = new Set(),
  ): void {
    for (const provider of changed) {
      this.generation.providerStates.get(provider)?.discoveryLimit.clearQueue();
      this.usageActivityCache.delete(provider);
      const before = this.generation.definitions[provider];
      const after = generation.definitions[provider];
      // Clear persisted disk cache when a provider is removed. Config changes that affect
      // discovery (command/args/env/providerOptions) already alter the persisted cache key,
      // while static model overlays (`models`/`additionalModels`) are applied live on hydration.
      if (before && !after) {
        this.catalogCache?.deleteProvider(provider);
      }
    }
    const previousClients = this.providerClients;
    this.generation = generation;
    this.providerClients = clients;
    this.retireClients(previousClients, clients);
    this.warnUnknownProviderOverrides();
    const enabledChanged = [...changed].filter(
      (provider) => generation.definitions[provider]?.enabled,
    );
    const warmAfterInstall: Array<{ target: ProviderSnapshotTarget; providers: AgentProvider[] }> =
      [];
    for (const [cwd, target] of this.targets) {
      const global = cwd === GLOBAL_PROVIDER_SNAPSHOT_KEY;
      const providers =
        global || target.observers > 0
          ? enabledChanged
          : enabledChanged.filter((provider) => {
              const binding = target.bindings.get(provider);
              if (!binding?.pending) return false;
              // A cold reader is still waiting for this catalog, independently of socket interest.
              return !binding.key || !this.catalogs.get(binding.key)?.get(provider)?.result;
            });
      if (providers.length > 0) {
        warmAfterInstall.push({
          target: global ? createGlobalSnapshotTarget() : createWorkspaceSnapshotTarget(cwd),
          providers,
        });
      }
      for (const provider of changed) target.bindings.delete(provider);
    }
    for (const [key, catalogs] of this.catalogs) {
      for (const provider of changed) catalogs.delete(provider);
      if (catalogs.size === 0) this.catalogs.delete(key);
    }
    this.reprojectProviderCatalogs(policyChanged);
    // Inline generation changes so broad subscribers can ignore historical loading
    // snapshots without fetching bodies and accidentally starting discovery there.
    this.publishTargets(this.targets.keys(), changed.size > 0 || policyChanged.size > 0);
    this.refreshSchedule?.setProviders(this.getBackgroundRefreshProviderIds());
    this.refreshSchedule?.recordRefresh([...changed]);
    for (const { target, providers } of warmAfterInstall) {
      void this.warmUp(target, providers);
    }
  }

  setRefreshTimeoutMs(refreshTimeoutMs: number | undefined): void {
    this.refreshTimeoutMs = providerRefreshDeadline(refreshTimeoutMs);
    this.diagnosticTimeoutMs = resolveDiagnosticTimeoutMs(undefined, this.refreshTimeoutMs);
  }

  on(event: "change", listener: ProviderSnapshotChangeListener): this {
    this.events.on(event, listener);
    return this;
  }

  off(event: "change", listener: ProviderSnapshotChangeListener): this {
    this.events.off(event, listener);
    return this;
  }

  async shutdown(): Promise<void> {
    this.stop();
    // A running probe stops at its next activity boundary and cleans up what it started, so no
    // provider starts work after its client shuts down.
    await withTimeout(
      Promise.allSettled(this.runningProbes),
      PROBE_SHUTDOWN_GRACE_MS,
      "Provider probes did not stop before shutdown",
    ).catch((error) =>
      this.logger.warn({ err: error }, "Shutting down providers with probes running"),
    );
    // Materialize a client per enabled provider so provider-owned resources
    // (background processes, sockets, etc.) get a chance to release even when
    // a given provider hasn't been touched yet during this daemon's lifetime.
    this.getAgentManagerProviderState();
    const clients = [...this.ownedClients];
    this.ownedClients.clear();
    await Promise.all([
      shutdownAgentClients(clients, this.logger, "retire"),
      ...this.retiringClients,
      this.catalogCache?.flush(),
    ]);
    // These two legacy resources are shared across client generations.
    await Promise.all([
      this.usedClaudeClient && killExitingClaudeModelDiscoveries(),
      this.usedOpenCodeClient && OpenCodeServerManager.shutdownShared(),
    ]);
  }

  destroy(): void {
    this.stop();
    this.catalogs.clear();
    this.targets.clear();
    this.events.removeAllListeners();
  }

  private stop(): void {
    this.destroyed = true;
    this.refreshSchedule?.dispose();
    this.installations.close();
    this.cursorSdkSignIn.close();
    for (const state of this.generation.providerStates.values()) state.discoveryLimit.clearQueue();
    this.stopped.abort(new Error("Provider snapshot manager stopped"));
  }

  private buildRegistry(
    runtimeSettings: AgentProviderRuntimeSettingsMap | undefined,
    providerOverrides: Record<string, ProviderOverride> | undefined,
    previousDefinitions?: Record<AgentProvider, ProviderDefinition>,
  ): Record<AgentProvider, ProviderDefinition> {
    const registry = buildProviderRegistry(this.logger, {
      previousDefinitions,
      runtimeSettings,
      providerOverrides,
      pluginProviders: this.pluginProviders.definitions(),
      workspaceGitService: this.workspaceGitService,
      managedProcesses: this.managedProcesses,
      openCodeBridge: this.openCodeBridge,
      isDev: this.isDev,
    });

    for (const [provider, client] of Object.entries(this.extraClients) as Array<
      [AgentProvider, AgentClient]
    >) {
      const definition = registry[provider];
      if (!definition || definition === previousDefinitions?.[provider]) continue;
      registry[provider] = {
        ...definition,
        catalogRefresh: client.catalogRefresh ?? definition.catalogRefresh,
        createClient: () => client,
        resolveCreateConfig:
          client.resolveCreateConfig?.bind(client) ?? definition.resolveCreateConfig,
        isCreateConfigUnattended:
          client.isCreateConfigUnattended?.bind(client) ?? definition.isCreateConfigUnattended,
        fetchCatalog: (options, _client, context) => client.fetchCatalog(options, context),
        fetchRawCatalog: undefined,
        applyCatalogConfig: (raw) =>
          applyProviderCatalogModelPolicies(provider, definition.configuration, raw),
      };
    }

    return registry;
  }

  private resolveParent(parent: ManagedAgent): AgentCreateConfigParent {
    const definition = this.requireProvider(parent.provider);
    return {
      provider: parent.provider,
      modeId: parent.currentModeId,
      isUnattended: definition.isCreateConfigUnattended({
        modeId: parent.currentModeId,
        // Provider defaults from `config.json` apply to the parent too, so classify on the
        // effective options while the stored overrides stay as they are.
        config: {
          ...parent.config,
          providerOptions: parent.effectiveOptions ?? parent.config.providerOptions,
        },
        controls: parent.controls,
        availableModes: parent.availableModes ?? definition.modes ?? [],
      }),
    };
  }

  private getSnapshotForTarget(
    target: ProviderSnapshotTarget,
    providers?: AgentProvider[],
  ): ProviderSnapshot {
    const providersToWarm = this.resolveProvidersToWarm(target.snapshotCwd, providers);
    if (providersToWarm.length > 0) {
      void this.warmUp(target, providersToWarm);
    }
    return this.getOrCreateTarget(target.snapshotCwd).snapshot;
  }

  private async getReadyProvider(
    input: ProviderSnapshotProviderOptions,
  ): Promise<ProviderSnapshotEntry> {
    const entry = await this.getProvider(input);
    if (!entry.enabled) {
      throw new Error(`Provider '${entry.provider}' is disabled`);
    }
    if (entry.status === "ready") {
      return entry;
    }
    if (entry.status === "error") {
      throw new Error(entry.error ?? `Failed to load provider '${entry.provider}'`);
    }
    throw new Error(`Provider '${entry.provider}' is not available`);
  }

  private requireProvider(provider: AgentProvider): ProviderDefinition {
    const definition = this.generation.definitions[provider];
    if (!definition) {
      throw new Error(`Provider ${provider} is not configured`);
    }
    return definition;
  }

  private async refreshDiagnosticSnapshotEntry(
    provider: AgentProvider,
  ): Promise<ProviderSnapshotEntry> {
    try {
      const target = createGlobalSnapshotTarget();
      await this.refreshProviders(target, [provider], "manual");
      return await this.getProvider({ provider, wait: false });
    } catch (error) {
      return {
        ...this.generation.providerStates.get(provider)!.initial.entry,
        status: "error",
        error: toErrorMessage(error),
      };
    }
  }

  private async getBaseProviderDiagnostic(
    provider: AgentProvider,
    definition: ProviderDefinition,
  ): Promise<string> {
    try {
      const client = this.ensureClient(provider, definition);
      if (client.getDiagnostic) {
        return (
          await withTimeout(
            client.getDiagnostic({
              // The report and the Installation row show one answer for the version.
              inspectInstallation: async () =>
                (await this.installations.inspect(provider, { refresh: true }))?.inspection,
            }),
            this.diagnosticTimeoutMs,
            `Timed out collecting ${definition.label ?? provider} diagnostic after ${
              this.diagnosticTimeoutMs
            }ms`,
          )
        ).diagnostic;
      }
      return formatProviderDiagnostic(definition.label ?? provider, [
        { label: "Diagnostic", value: "No diagnostic available" },
      ]);
    } catch (error) {
      return formatProviderDiagnosticError(definition.label ?? provider, error);
    }
  }

  private createGeneration(
    definitions: Record<AgentProvider, ProviderDefinition>,
    overrides: Record<string, ProviderOverride> | undefined,
  ): RegistryGeneration {
    const order = Object.keys(definitions);
    const providerStates = new Map<
      AgentProvider,
      { initial: ProviderSnapshotRecord; discoveryLimit: LimitFunction }
    >();
    for (const provider of order) {
      const definition = definitions[provider]!;
      const previous = this.generation?.providerStates.get(provider);
      if (this.generation?.definitions[provider] === definition) {
        providerStates.set(provider, previous!);
        continue;
      }
      const custom =
        this.pluginProviders.has(provider) ||
        (!BUILTIN_PROVIDER_IDS.includes(provider) && !!overrides?.[provider]?.extends);
      providerStates.set(provider, {
        discoveryLimit: previous?.discoveryLimit ?? pLimit({ concurrency: 4, rejectOnClear: true }),
        initial: identifyEntry({
          provider,
          status: definition.enabled ? "loading" : "unavailable",
          enabled: definition.enabled,
          source: custom ? "custom" : "builtin",
          label: definition.label,
          description: definition.description,
          iconSvg: definition.iconSvg,
          docsUrl: definition.docsUrl,
          defaultModeId: definition.defaultModeId ?? null,
          ...(definition.supportsLaunchWrap ? { launchWrap: true } : {}),
        }),
      });
    }
    return { definitions, order, providerStates };
  }

  private async warmUp(target: ProviderSnapshotTarget, providers?: AgentProvider[]): Promise<void> {
    const providersToRefresh = providers ?? this.getProviderIds();

    await this.loadProviders({
      snapshotCwd: target.snapshotCwd,
      catalogScope: target.catalogScope,
      providers: providersToRefresh,
    });
  }

  private async refreshProviders(
    target: ProviderSnapshotTarget,
    providers: AgentProvider[],
    reason: RefreshReason,
  ): Promise<void> {
    this.refreshSchedule?.recordRefresh(providers);
    await this.loadProviders({
      snapshotCwd: target.snapshotCwd,
      catalogScope: target.catalogScope,
      providers,
      refresh: reason,
    });
  }

  private resolveProvidersToWarm(cwd: string, providers?: AgentProvider[]): AgentProvider[] {
    this.getOrCreateTarget(cwd);
    // Identity is provider-owned and may change without a daemon config reload.
    return providers ?? this.getProviderIds();
  }

  private async loadProviders(options: ProviderLoadOptions): Promise<void> {
    await Promise.allSettled(
      options.providers.map((provider) => this.loadProvider({ ...options, provider })),
    );
    // A concurrent burst may have left every target busy at insertion.
    const workspaceCount =
      this.targets.size - Number(this.targets.has(GLOBAL_PROVIDER_SNAPSHOT_KEY));
    if (workspaceCount > MAX_IDLE_WORKSPACE_TARGETS) {
      this.pruneTargets(options.snapshotCwd);
    }
  }

  private loadProvider(options: ProviderLoadOptions & { provider: AgentProvider }): Promise<void> {
    if (this.destroyed || !this.generation.definitions[options.provider]) return Promise.resolve();
    const target = this.getOrCreateTarget(options.snapshotCwd);
    const previous = target.bindings.get(options.provider);
    if (previous?.refresh === "manual" && options.refresh !== "manual") return previous.promise;
    const binding: CatalogBinding = {
      key: previous?.key,
      failure: previous?.failure,
      refresh: options.refresh,
      promise: Promise.resolve(),
      pending: true,
    };
    target.pending++;
    target.bindings.set(options.provider, binding);
    binding.promise = this.resolveCatalog(options, binding).finally(() => {
      binding.pending = false;
      target.pending--;
    });
    return binding.promise;
  }

  private async resolveCatalog(
    options: ProviderLoadOptions & { provider: AgentProvider },
    binding: CatalogBinding,
  ): Promise<void> {
    const { provider, snapshotCwd, refresh } = options;
    const definition = this.generation.definitions[provider]!;
    const initial = this.generation.providerStates.get(provider)!.initial.entry;
    if (!definition.enabled) return;
    const currentBinding = () => this.targets.get(snapshotCwd)?.bindings.get(provider);
    const client = this.ensureClient(provider, definition);
    // Only a requested refresh asks the provider to bypass its own caches or rotate servers.
    const catalogOptions = createFetchCatalogOptions(options.catalogScope, refresh === "manual");
    let key: string;
    try {
      key = await this.resolveCatalogKey(client, catalogOptions, snapshotCwd, provider);
    } catch (error) {
      if (this.destroyed) return;
      if (currentBinding() !== binding) return currentBinding()?.promise;
      binding.refresh = undefined;
      const previousKey = binding.key;
      binding.key = undefined;
      this.retireCatalog(provider, previousKey);
      binding.failure = identifyEntry({
        ...this.generation.providerStates.get(provider)!.initial.entry,
        status: "error",
        error: toErrorMessage(error),
        ...(error instanceof CursorSdkAvailabilityError ? { errorCode: error.code } : {}),
      });
      this.publishTargets([snapshotCwd]);
      return;
    }
    if (this.destroyed) return;
    // Only the latest key resolution for this target may bind it to a catalogue.
    if (currentBinding() !== binding) return currentBinding()?.promise;
    binding.refresh = undefined;
    const previousKey = binding.key;
    binding.key = key;
    if (previousKey !== key) this.retireCatalog(provider, previousKey);
    binding.failure = undefined;
    const catalog = this.getOrCreateCatalog(provider, key);
    this.publishTargets([snapshotCwd]);
    if (refresh !== "manual" && catalog.load) return catalog.load;
    const failure = catalog.failure;
    const retryDue = failure && failure.retryAt <= this.refreshTimers.now();
    if (!refresh && !catalog.stale && catalog.result && !retryDue) return;
    const effectiveRefresh =
      strongerRefresh(refresh, catalog.stale) ?? (retryDue ? "background" : undefined);
    const background = effectiveRefresh === "background";
    catalog.stale = undefined;

    const current = catalog;
    const isCurrent = (): boolean =>
      !this.destroyed && this.catalogs.get(key)?.get(provider) === current && current.load === load;
    const load = this.generation.providerStates
      .get(provider)!
      .discoveryLimit(() => {
        if (!isCurrent()) return;
        return this.trackProbe(
          this.refreshProvider({
            cacheKey: key,
            refresh: effectiveRefresh,
            catalogOptions: { ...catalogOptions, force: effectiveRefresh === "manual" },
            provider,
            definition,
            initial,
            client,
            verifyIdentity:
              client.getCatalogCacheKey &&
              (provider === CURSOR_SDK_PROVIDER ||
                definition.derivedFromProviderId === CURSOR_SDK_PROVIDER)
                ? async () =>
                    key ===
                    (await this.resolveCatalogKey(client, catalogOptions, snapshotCwd, provider))
                : undefined,
            discard: () => {
              if (!isCurrent()) return;
              const affected = [];
              for (const [cwd, target] of this.targets) {
                const bound = target.bindings.get(provider);
                if (bound?.key !== key) continue;
                bound.key = undefined;
                affected.push(cwd);
              }
              this.retireCatalog(provider, key);
              this.publishTargets(affected);
            },
            publish: (entry, { incomplete, raw }) => {
              if (!isCurrent()) return false;
              const result = identifyEntry(structuredClone(entry));
              const boundTargets = [...this.targets].flatMap(([cwd, target]) =>
                target.bindings.get(provider)?.key === key ? [cwd] : [],
              );
              const isGlobal =
                catalogOptions.scope === "global" ||
                boundTargets.includes(resolveProviderSnapshotTarget().snapshotCwd);
              const failed = entry.status !== "ready" || incomplete;
              current.failure = failed
                ? {
                    entry: incomplete
                      ? { ...initial, status: "error", error: "Provider catalog is incomplete" }
                      : result.entry,
                    retryAt: this.refreshTimers.now() + CATALOG_RETRY_DELAY_MS,
                  }
                : undefined;
              const keepReady =
                current.result?.entry.status === "ready" &&
                current.raw?.incomplete !== true &&
                failed &&
                isTransientCatalogFailure(entry);
              if (keepReady) {
                this.logger.warn(
                  {
                    provider,
                    target: catalogOptions,
                    status: entry.status,
                    incomplete,
                    error: entry.error,
                  },
                  "Provider refresh failed; keeping the last catalogue",
                );
                return false;
              }
              current.raw = raw ? structuredClone(raw) : undefined;
              if (isGlobal && (entry.status === "ready" || entry.status === "unavailable")) {
                this.usageActivityCache.set(provider, {
                  at: Date.now(),
                  active: entry.status === "ready",
                });
              }
              if (background && current.result?.contentHash === result.contentHash) {
                return false;
              }
              current.result = result;
              this.publishTargets(boundTargets);
              return true;
            },
          }),
        );
      })
      .finally(() => {
        if (current.load === load) current.load = undefined;
      });
    current.load = load;
    return load;
  }

  private async resolveCatalogKey(
    client: AgentClient,
    options: FetchCatalogOptions,
    cwd: string,
    provider: AgentProvider,
  ): Promise<string> {
    const sharedKey =
      client.getCatalogCacheKey &&
      (await withTimeout(
        client.getCatalogCacheKey(options),
        this.refreshTimeoutMs,
        `Timed out resolving ${provider} catalogue key`,
      ));
    return catalogIdentity(cwd, sharedKey);
  }

  private getOrCreateCatalog(provider: AgentProvider, key: string): ProviderCatalog {
    let catalogs = this.catalogs.get(key);
    if (!catalogs) {
      catalogs = new Map();
      this.catalogs.set(key, catalogs);
    }
    let catalog = catalogs.get(provider);
    if (!catalog) {
      catalog = {};
      catalogs.set(provider, catalog);
    }
    return catalog;
  }

  private trackProbe(probe: Promise<void>): Promise<void> {
    this.runningProbes.add(probe);
    const forget = () => this.runningProbes.delete(probe);
    probe.then(forget, forget);
    return probe;
  }

  private async refreshProvider(options: {
    cacheKey: string;
    refresh?: RefreshReason;
    catalogOptions: FetchCatalogOptions;
    provider: AgentProvider;
    definition: ProviderDefinition;
    initial: ProviderSnapshotEntry;
    client: AgentClient;
    verifyIdentity?: () => Promise<boolean>;
    discard: () => void;
    publish: (
      entry: ProviderSnapshotEntry,
      result: { incomplete: boolean; raw?: RawProviderCatalog },
    ) => boolean;
  }): Promise<void> {
    const {
      cacheKey,
      refresh,
      catalogOptions,
      provider,
      definition,
      initial: base,
      client,
      publish: setEntry,
      verifyIdentity,
      discard,
    } = options;
    const refreshMode = definition.catalogRefresh ?? "background";
    const persistedCacheKey = buildPersistedCatalogKey(
      cacheKey,
      definition.configuration?.providerOptions,
    );
    const project = (raw: RawProviderCatalog, fetchedAt: string) =>
      this.projectCatalog(
        this.generation.definitions[provider] ?? definition,
        base,
        raw,
        fetchedAt,
      );

    // Cursor reads its credential again during discovery. A result from a rotated
    // credential must never be stored under the earlier identity.
    const verifyCatalogIdentity = async () => {
      if (!verifyIdentity) return true;
      const matches = await verifyIdentity().catch(() => false);
      if (!matches) discard();
      return matches;
    };

    try {
      const outcome = await runProviderRefreshWithDeadline({
        label: definition.label,
        timeoutMs: this.refreshTimeoutMs,
        signal: this.stopped.signal,
        operation: async (context) => {
          const availability = await context.runActivity("availability", () =>
            raceProviderRefreshAbort(
              context.signal,
              client.checkAvailability
                ? client.checkAvailability(context.signal, catalogOptions)
                : client
                    .isAvailable(context.signal, catalogOptions)
                    .then((available): AgentClientAvailability => ({
                      status: available ? "available" : "unavailable",
                    })),
            ),
          );
          if (availability.status === "unavailable") {
            return { kind: "unavailable" as const };
          }
          if (availability.status === "error") {
            return { kind: "error" as const, message: availability.message };
          }

          if (!refresh && refreshMode === "on_demand" && this.catalogCache) {
            const persisted = await this.catalogCache.get(provider, persistedCacheKey);
            if (persisted) {
              const currentFingerprint = await context.runActivity("binary-fingerprint", () =>
                raceProviderRefreshAbort(
                  context.signal,
                  client.getCatalogBinaryFingerprint?.(catalogOptions) ??
                    Promise.resolve(undefined),
                ),
              );
              const fingerprintMatches =
                !persisted.binaryFingerprint ||
                !currentFingerprint ||
                persisted.binaryFingerprint === currentFingerprint;
              if (fingerprintMatches) {
                return { kind: "hydrated" as const, persisted };
              }
            }
          }

          const rawResult = definition.fetchRawCatalog
            ? await definition.fetchRawCatalog(catalogOptions, client, context)
            : {
                catalog: await definition.fetchCatalog(catalogOptions, client, context),
                discovered: true,
              };
          const binaryFingerprint =
            this.catalogCache &&
            rawResult.discovered &&
            rawResult.catalog.incomplete !== true &&
            refreshMode === "on_demand"
              ? await context
                  .runActivity("binary-fingerprint", () =>
                    raceProviderRefreshAbort(
                      context.signal,
                      client.getCatalogBinaryFingerprint?.(catalogOptions) ??
                        Promise.resolve(undefined),
                    ),
                  )
                  .catch(() => undefined)
              : undefined;
          return {
            kind: "fetched" as const,
            rawCatalog: rawResult.catalog,
            discovered: rawResult.discovered,
            binaryFingerprint,
          };
        },
      });
      if (!(await verifyCatalogIdentity())) return;
      if (outcome.kind === "unavailable") {
        setEntry({ ...base, status: "unavailable", enabled: true }, { incomplete: false });
        return;
      }
      if (outcome.kind === "error") {
        setEntry(
          { ...base, status: "error", enabled: true, error: outcome.message },
          { incomplete: false },
        );
        return;
      }
      if (outcome.kind === "hydrated") {
        const { persisted } = outcome;
        setEntry(project(persisted.catalog, persisted.fetchedAt), {
          incomplete: false,
          raw: persisted.catalog,
        });
        return;
      }

      const { rawCatalog, discovered, binaryFingerprint } = outcome;
      const fetchedAt = new Date().toISOString();
      const published = setEntry(project(rawCatalog, fetchedAt), {
        incomplete: rawCatalog.incomplete === true,
        raw: rawCatalog,
      });
      if (
        published &&
        this.catalogCache &&
        discovered &&
        rawCatalog.incomplete !== true &&
        refreshMode === "on_demand"
      ) {
        this.catalogCache.set(provider, persistedCacheKey, {
          fetchedAt,
          ...(binaryFingerprint ? { binaryFingerprint } : {}),
          catalog: {
            models: normalizeAgentModelCatalog(rawCatalog.models),
            modes: rawCatalog.modes,
            ...(rawCatalog.defaultModeId !== undefined
              ? { defaultModeId: rawCatalog.defaultModeId }
              : {}),
          },
        });
      }
    } catch (error) {
      if (!(await verifyCatalogIdentity())) return;
      const emitted = setEntry(
        {
          ...base,
          status: "error",
          enabled: true,
          error: toErrorMessage(error),
          ...(error instanceof CursorSdkAvailabilityError ? { errorCode: error.code } : {}),
        },
        { incomplete: false },
      );
      if (emitted) {
        this.logger.warn(
          { err: error, provider, target: catalogOptions },
          "Failed to refresh provider snapshot",
        );
      }
    }
  }

  private projectCatalog(
    definition: ProviderDefinition,
    base: ProviderSnapshotEntry,
    raw: RawProviderCatalog,
    fetchedAt: string,
  ): ProviderSnapshotEntry {
    const catalog = definition.applyCatalogConfig?.(raw) ?? raw;
    const models = normalizeAgentModelCatalog(catalog.models);
    if (models.length !== catalog.models.length) {
      this.logger.warn(
        { provider: base.provider, discardedRows: catalog.models.length - models.length },
        "Provider catalog contains repeated model IDs; retaining the first definition",
      );
    }
    return {
      ...base,
      defaultModeId:
        catalog.defaultModeId === undefined ? base.defaultModeId : catalog.defaultModeId,
      status: "ready",
      enabled: true,
      models,
      modes: catalog.modes,
      fetchedAt,
    };
  }

  private reprojectProviderCatalogs(providers: ReadonlySet<AgentProvider>): void {
    for (const catalogs of this.catalogs.values()) {
      for (const provider of providers) {
        const catalog = catalogs.get(provider);
        const fetchedAt = catalog?.result?.entry.fetchedAt;
        if (!catalog?.raw || !fetchedAt) continue;
        catalog.result = identifyEntry(
          this.projectCatalog(
            this.generation.definitions[provider]!,
            this.generation.providerStates.get(provider)!.initial.entry,
            structuredClone(catalog.raw),
            fetchedAt,
          ),
        );
      }
    }
  }

  private publishTargets(cwds: Iterable<string>, policyChanged = false): void {
    if (this.destroyed) return;
    const transitions: ProviderSnapshotTransition[] = [];
    for (const cwd of cwds) {
      const target = this.targets.get(cwd);
      if (!target) continue;
      const records = this.generation.order.map((provider) => {
        const binding = target.bindings.get(provider);
        const result = binding?.key
          ? this.catalogs.get(binding.key)?.get(provider)?.result
          : undefined;
        return binding?.failure ?? result ?? this.generation.providerStates.get(provider)!.initial;
      });
      const previous = target.snapshot;
      if (sameSnapshotRecords(previous.records, records)) continue;
      const current = { cwd, records };
      target.snapshot = current;
      transitions.push({ previous, current, ...(policyChanged ? { policyChanged } : {}) });
    }
    for (const transition of transitions) {
      for (const listener of this.events.listeners("change")) {
        try {
          listener(transition);
        } catch (error) {
          this.logger.error(
            { err: error, cwd: transition.current.cwd },
            "Provider snapshot subscriber failed",
          );
        }
      }
    }
  }

  private getOrCreateTarget(cwd: string): Target {
    let target = this.targets.get(cwd);
    if (!target) {
      target = {
        observers: 0,
        bindings: new Map(),
        lastReadAt: this.refreshTimers.now(),
        pending: 0,
        snapshot: {
          cwd,
          records: this.generation.order.map(
            (provider) => this.generation.providerStates.get(provider)!.initial,
          ),
        },
      };
      this.targets.set(cwd, target);
      this.pruneTargets(cwd);
    } else {
      target.lastReadAt = this.refreshTimers.now();
    }
    return target;
  }

  private pruneTargets(keepCwd?: string): void {
    const expiredBefore = this.refreshTimers.now() - SNAPSHOT_TARGET_IDLE_MS;
    const idle = [...this.targets]
      .filter(
        ([cwd, target]) =>
          cwd !== GLOBAL_PROVIDER_SNAPSHOT_KEY && !target.pending && !target.observers,
      )
      .sort(([, a], [, b]) => a.lastReadAt - b.lastReadAt);
    let remaining = idle.length;
    for (const [cwd, target] of idle) {
      if (
        cwd === keepCwd ||
        (remaining <= MAX_IDLE_WORKSPACE_TARGETS && target.lastReadAt > expiredBefore)
      )
        continue;
      remaining--;
      this.targets.delete(cwd);
      for (const [provider, binding] of target.bindings) {
        this.retireCatalog(provider, binding.key);
      }
    }
  }

  private retireCatalog(provider: AgentProvider, key: string | undefined): void {
    if (!key || !this.catalogs.get(key)?.has(provider)) return;
    for (const target of this.targets.values()) {
      if (target.bindings.get(provider)?.key === key) return;
    }
    const catalogs = this.catalogs.get(key)!;
    catalogs.delete(provider);
    if (catalogs.size === 0) this.catalogs.delete(key);
  }

  private getProviderIds(): AgentProvider[] {
    return [...this.generation.order];
  }

  private getBackgroundRefreshProviderIds(): AgentProvider[] {
    return this.generation.order.filter((provider) => {
      const definition = this.generation.definitions[provider]!;
      return definition.enabled && (definition.catalogRefresh ?? "background") === "background";
    });
  }

  private resolveRefreshProviders(providers?: AgentProvider[]): AgentProvider[] | undefined {
    if (!providers || providers.length === 0) {
      return undefined;
    }

    const providerIds = new Set(this.getProviderIds());
    return Array.from(new Set(providers)).filter((provider) => providerIds.has(provider));
  }
}

export function resolveSnapshotCwd(cwd?: string | null): string {
  const trimmed = cwd?.trim();
  if (!trimmed) {
    return homedir();
  }
  let expanded =
    trimmed === "~" || trimmed.startsWith("~/") ? `${homedir()}${trimmed.slice(1)}` : trimmed;
  if (process.platform === "win32" && /^[A-Za-z]:$/.test(expanded)) {
    expanded = `${expanded}\\`;
  }
  let resolved = resolve(expanded);
  if (process.platform === "win32" && /^[A-Za-z]:$/.test(resolved)) {
    resolved = `${resolved}\\`;
  }
  return resolved;
}

function resolveProviderSnapshotTarget(cwd?: string | null): ProviderSnapshotTarget {
  const trimmed = cwd?.trim();
  if (!trimmed) {
    return createGlobalSnapshotTarget();
  }
  return createWorkspaceSnapshotTarget(resolveSnapshotCwd(trimmed));
}

function createGlobalSnapshotTarget(): ProviderSnapshotTarget {
  return {
    snapshotCwd: GLOBAL_PROVIDER_SNAPSHOT_KEY,
    catalogScope: { scope: "global" },
  };
}

function createWorkspaceSnapshotTarget(cwd: string): ProviderSnapshotTarget {
  const snapshotCwd = resolveSnapshotCwd(cwd);
  return {
    snapshotCwd,
    catalogScope: { scope: "workspace", cwd: snapshotCwd },
  };
}

function buildPersistedCatalogKey(
  cacheKey: string,
  providerOptions: ProviderOptions | undefined,
): string {
  if (!providerOptions || Object.keys(providerOptions).length === 0) {
    return cacheKey;
  }
  return JSON.stringify([cacheKey, canonicalizeForCacheKey(providerOptions)]);
}

function canonicalizeForCacheKey(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForCacheKey(item));
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeForCacheKey(entry);
      }
    }
    return sorted;
  }
  return value;
}

function createFetchCatalogOptions(
  scope: ProviderCatalogScope,
  force: boolean,
): FetchCatalogOptions {
  return scope.scope === "global"
    ? { scope: "global", force }
    : { scope: "workspace", cwd: scope.cwd, force };
}

export function isGlobalProviderSnapshotKey(cwd: string): boolean {
  return cwd === GLOBAL_PROVIDER_SNAPSHOT_KEY;
}

function identifyEntry(entry: ProviderSnapshotEntry): ProviderSnapshotRecord {
  const { fetchedAt: _fetchedAt, ...content } = entry;
  const contentHash = createHash("sha256")
    .update(JSON.stringify(["paseo.provider-result/1", content]))
    .digest("base64url");
  return { entry, contentHash };
}

function catalogIdentity(cwd: string, sharedKey: string | undefined): string {
  return JSON.stringify(sharedKey === undefined ? ["target", cwd] : ["provider", sharedKey]);
}

function isTransientCatalogFailure(entry: ProviderSnapshotEntry): boolean {
  return (
    entry.errorCode === undefined ||
    entry.errorCode === "catalog_unavailable" ||
    entry.errorCode === "catalog_rate_limited"
  );
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string" && error) {
    return error;
  }
  return "Unknown error";
}

function formatProviderStatus(entry: ProviderSnapshotEntry): string {
  if (!entry.enabled) return "Disabled";
  if (entry.status === "ready") return "Ready";
  if (entry.status === "error") return `Error: ${entry.error ?? "Unknown error"}`;
  if (entry.status === "unavailable") return "Unavailable";
  return "Loading";
}

export function sameSnapshotRecords(
  previous: readonly ProviderSnapshotRecord[],
  current: readonly ProviderSnapshotRecord[],
): boolean {
  return (
    previous.length === current.length &&
    previous.every((before, index) => {
      const after = current[index]!;
      return (
        before === after ||
        (before.entry.provider === after.entry.provider &&
          before.contentHash === after.contentHash &&
          before.entry.fetchedAt === after.entry.fetchedAt)
      );
    })
  );
}
