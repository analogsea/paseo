import type { createDaemonListeners } from "./listeners.js";
import { REMOTE_CONFIG_PATHS, editRemoteConfig } from "./remote-config-edit.js";
import {
  loadPersistedConfig,
  savePersistedConfigAsync,
  loadPersistedConfigAsync,
  type PersistedConfig,
} from "./persisted-config.js";
import { ProviderOverrideSchema } from "./agent/provider-launch-config.js";
import {
  convertLegacyClaudeUltracode,
  convertLegacyOptions,
  foldProfileFeatureValues,
  resolveAdapter,
  withLegacyProfileFeatureValues,
} from "./agent/option-controls.js";
import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import {
  MutableDaemonConfigSchema,
  MutableDaemonConfigPatchSchema,
} from "@getpaseo/protocol/mutable-daemon-config";
import type { AgentSkillSelection } from "@getpaseo/protocol/messages";
import type { SpeechSettingsPatch } from "@getpaseo/protocol/speech/rpc-schemas";
import { mergeSpeechSettingsPatch, type SpeechSettingsOwner } from "./speech/speech-settings.js";
import { resolveDaemonToolsFromMutableConfig } from "./tools-config.js";
import { ReplyRuleMatcher, type ReplyRule } from "./agent/reply-rule-matcher.js";

export type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";

type MutableDaemonConfig = import("@getpaseo/protocol/messages").MutableDaemonConfig;
type MutableDaemonConfigPatch = import("@getpaseo/protocol/messages").MutableDaemonConfigPatch;
type ProviderOverride = import("./agent/provider-launch-config.js").ProviderOverride;

interface SupportedMutableConfigPatch {
  relay?: { enabled?: boolean; requireProtectedSecurity?: boolean; keepAwake?: boolean };
  agentTools?: { enabled?: boolean };
  tools?: MutableDaemonConfigPatch["tools"];
  mcp?: MutableDaemonConfigPatch["mcp"];
  usage?: { enabled: boolean };
  // COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
  browserTools?: { enabled?: boolean };
  providers?: MutableDaemonConfig["providers"];
  removeProviders?: string[];
  metadataGeneration?: Partial<MutableDaemonConfig["metadataGeneration"]>;
  autoArchiveAfterMerge?: boolean;
  enableTerminalAgentHooks?: boolean;
  idleRuntimeCleanup?: boolean;
  resumeOnStartup?: boolean;
  resumePrompt?: string;
  appendSystemPrompt?: string;
  terminalProfiles?: MutableDaemonConfig["terminalProfiles"];
  agentProfiles?: MutableDaemonConfig["agentProfiles"];
  skills?: MutableDaemonConfig["skills"];
  pluginsEnabled?: boolean;
  plugins?: MutableDaemonConfig["plugins"];
  features?: SpeechSettingsPatch;
  replyRules?: ReplyRule[];
}

const SPEECH_PERSISTED_PATHS = ["features.dictation", "features.voiceMode"];

interface LoggerLike {
  child(bindings: Record<string, unknown>): LoggerLike;
  info(...args: unknown[]): void;
}

export interface DaemonConfigChangeDetails {
  removedProviders: readonly string[];
}

export interface DaemonConfigReloadResult {
  appliedPaths: string[];
  restartRequiredPaths: string[];
  overrideControlledPaths: string[];
}

export interface DaemonConfigReloadSource {
  resolve(persisted: PersistedConfig): {
    mutable: MutableDaemonConfig;
    listen?: string;
    overrideControlledPaths: readonly string[];
  };
}

type ConfigListener = (config: MutableDaemonConfig, details: DaemonConfigChangeDetails) => void;
type ConfigApplyRollback = () => void;
type ConfigApplyListener = (
  config: MutableDaemonConfig,
  previous: MutableDaemonConfig,
  details: DaemonConfigChangeDetails,
) => ConfigApplyRollback;
type FieldChangeHandler = (value: unknown) => void;

interface AppliedFieldChange {
  handler: FieldChangeHandler;
  previousValue: unknown;
}

function getLogger(logger: LoggerLike | undefined): LoggerLike | undefined {
  return logger?.child({ module: "daemon-config-store" });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge<T extends Record<string, unknown>>(
  current: T,
  patch: Record<string, unknown>,
): T {
  const next: Record<string, unknown> = { ...current };

  for (const [key, patchValue] of Object.entries(patch)) {
    if (patchValue === undefined) {
      continue;
    }
    const currentValue = next[key];
    if (isRecord(currentValue) && isRecord(patchValue)) {
      next[key] = deepMerge(currentValue, patchValue);
      continue;
    }
    next[key] = patchValue;
  }

  return next as T;
}

function omitProvidersFromConfig<T extends { providers?: Record<string, unknown> }>(
  config: T,
  providers: readonly string[],
): T {
  if (providers.length === 0 || !config.providers) {
    return config;
  }

  let changed = false;
  const nextProviders = { ...config.providers };
  for (const provider of providers) {
    if (provider in nextProviders) {
      delete nextProviders[provider];
      changed = true;
    }
  }

  return changed ? ({ ...config, providers: nextProviders } as T) : config;
}

function omitMetadataGenerationProvidersFromConfig<
  T extends { metadataGeneration?: { providers?: Array<{ provider?: unknown }> } },
>(config: T, providers: readonly string[]): T {
  if (providers.length === 0 || !config.metadataGeneration?.providers) {
    return config;
  }

  const removedProviderIds = new Set(providers);
  const nextProviders = config.metadataGeneration.providers.filter((entry) => {
    return typeof entry.provider !== "string" || !removedProviderIds.has(entry.provider);
  });
  if (nextProviders.length === config.metadataGeneration.providers.length) {
    return config;
  }

  return {
    ...config,
    metadataGeneration: {
      ...config.metadataGeneration,
      providers: nextProviders,
    },
  } as T;
}

function normalizeMetadataGeneration<
  T extends { metadataGeneration?: { providers?: unknown[]; instructions?: string } },
>(config: T): T {
  const metadataGeneration = config.metadataGeneration;
  if (!metadataGeneration || metadataGeneration.instructions === undefined) {
    return config;
  }

  const trimmed = metadataGeneration.instructions.trim();
  const { instructions: _ignored, ...rest } = metadataGeneration;
  return {
    ...config,
    metadataGeneration: trimmed.length > 0 ? { ...rest, instructions: trimmed } : rest,
  };
}

function omitProvidersFromOverrides(
  overrides: Record<string, ProviderOverride> | undefined,
  providers: readonly string[],
): Record<string, ProviderOverride> | undefined {
  if (!overrides) {
    return undefined;
  }

  const nextOverrides = { ...overrides };
  for (const provider of providers) {
    delete nextOverrides[provider];
  }

  return Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
}

// COMPAT(agentProfileSystemPrompt): added in v0.17.6, remove after 2027-06-01.
// Apps predating `systemPrompt` omit the key when saving an edited profile; preserve
// the stored prompt unless the write explicitly sends `systemPrompt` (empty clears it).
function foldProfileSystemPrompt(
  profile: AgentProfile,
  stored: AgentProfile | undefined,
  source: "stored" | "client write",
): AgentProfile {
  if (profile.systemPrompt === undefined) {
    if (source === "client write" && stored?.systemPrompt) {
      return { ...profile, systemPrompt: stored.systemPrompt };
    }
    return profile;
  }
  const trimmed = profile.systemPrompt.trim();
  const { systemPrompt: _ignored, ...rest } = profile;
  return trimmed.length > 0 ? { ...rest, systemPrompt: trimmed } : rest;
}

/**
 * Profiles are held and persisted with `options` only, in the current keys: a profile is old
 * data entering, so it is converted for the adapter its provider runs on, which `config.json`'s
 * `providers` section names through `extends`.
 */
function foldConfigProfiles<T extends { agentProfiles?: AgentProfile[] }>(input: {
  config: T;
  providers: Record<string, ProviderOverride> | undefined;
  source: "stored" | "client write";
  held?: AgentProfile[];
}): T {
  const { config, providers, source, held = [] } = input;
  if (!config.agentProfiles) return config;
  const convert = (provider: string, options: Record<string, unknown> | undefined) =>
    convertLegacyOptions({
      provider: resolveAdapter({ provider, extendsOf: (id) => providers?.[id]?.extends }),
      options,
    });
  const identity = (_provider: string, options: Record<string, unknown> | undefined) => options;
  const foldWith = (profile: AgentProfile, convertWith: typeof convert) => {
    const stored = held.find((candidate) => candidate.id === profile.id);
    const folded = foldProfileFeatureValues<
      Pick<AgentProfile, "provider" | "options" | "featureValues">
    >({
      profile,
      stored,
      source,
      convert: convertWith,
    });
    const { providerOptions, ...converted } = convertLegacyClaudeUltracode(
      { ...folded, thinkingOptionId: profile.thinkingOptionId, providerOptions: folded.options },
      resolveAdapter({ provider: profile.provider, extendsOf: (id) => providers?.[id]?.extends }),
    );
    return foldProfileSystemPrompt(
      { ...(converted as AgentProfile), options: providerOptions },
      stored,
      source,
    );
  };
  return {
    ...config,
    agentProfiles: config.agentProfiles.map((profile) => {
      // A malformed value rejects a client write before anything is committed.
      if (source === "client write") return foldWith(profile, convert);
      try {
        return foldWith(profile, convert);
      } catch {
        // A hand-edited `config.json` value that cannot convert must not stop the daemon from
        // starting; it keeps its keys and is rejected when an agent is created from it.
        return foldWith(profile, identity);
      }
    }),
  };
}

/** The config API boundary: the unchanged app reads profile options from `featureValues`. */
export function toWireDaemonConfig(config: MutableDaemonConfig): MutableDaemonConfig {
  if (!config.agentProfiles) return config;
  return { ...config, agentProfiles: config.agentProfiles.map(withLegacyProfileFeatureValues) };
}

function getValueAtPath(config: MutableDaemonConfig, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>((value, segment) => (isRecord(value) ? value[segment] : undefined), config);
}

function isEqualValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const RELOADABLE_PATHS = [
  "daemon.relay.enabled",
  "daemon.relay.requireProtectedSecurity",
  "daemon.relay.keepAwake",
  "daemon.agentTools.enabled",
  "daemon.mcp.injectIntoAgents",
  "daemon.mcp.enabled",
  "daemon.tools.enabled",
  "daemon.tools.groups.orchestration",
  "daemon.tools.groups.schedules",
  "daemon.tools.groups.changeRequests",
  "daemon.tools.groups.browser",
  "daemon.usage.enabled",
  "daemon.browserTools.enabled",
  "daemon.hostnames",
  "daemon.cors.allowedOrigins",
  "daemon.trustedProxies",
  "daemon.git.maxProcessesPerSecond",
  "daemon.git.maxProcessConcurrency",
  "daemon.autoArchiveAfterMerge",
  "daemon.enableTerminalAgentHooks",
  "daemon.appendSystemPrompt",
  "daemon.terminalProfiles",
  "daemon.agentProfiles",
  "app.baseUrl",
  "agents.idleRuntimeCleanup",
  "agents.resumeOnStartup",
  "agents.resumePrompt",
  "agents.providers",
  "agents.catalogRefreshTimeoutMs",
  "agents.metadataGeneration",
  "agents.skills.selection",
  "pluginsEnabled",
  "replyRules",
] as const;

const PERSISTED_TO_MUTABLE_PATH = new Map<string, string>([
  ["daemon.relay.enabled", "relay.enabled"],
  ["daemon.relay.requireProtectedSecurity", "relay.requireProtectedSecurity"],
  ["daemon.relay.keepAwake", "relay.keepAwake"],
  ["daemon.agentTools.enabled", "agentTools.enabled"],
  ["daemon.mcp.injectIntoAgents", "mcp.injectIntoAgents"],
  ["daemon.mcp.enabled", "mcp.enabled"],
  ["daemon.tools.enabled", "tools.enabled"],
  ["daemon.tools.groups.orchestration", "tools.groups.orchestration"],
  ["daemon.tools.groups.schedules", "tools.groups.schedules"],
  ["daemon.tools.groups.changeRequests", "tools.groups.changeRequests"],
  ["daemon.tools.groups.browser", "tools.groups.browser"],
  ["daemon.usage.enabled", "usage.enabled"],
  ["daemon.browserTools.enabled", "browserTools.enabled"],
  ["daemon.hostnames", "hostnames"],
  ["daemon.cors.allowedOrigins", "cors.allowedOrigins"],
  ["daemon.trustedProxies", "trustedProxies"],
  ["daemon.git.maxProcessesPerSecond", "git.maxProcessesPerSecond"],
  ["daemon.git.maxProcessConcurrency", "git.maxProcessConcurrency"],
  ["daemon.autoArchiveAfterMerge", "autoArchiveAfterMerge"],
  ["daemon.enableTerminalAgentHooks", "enableTerminalAgentHooks"],
  ["daemon.appendSystemPrompt", "appendSystemPrompt"],
  ["daemon.terminalProfiles", "terminalProfiles"],
  ["daemon.agentProfiles", "agentProfiles"],
  ["app.baseUrl", "app.baseUrl"],
  ["agents.idleRuntimeCleanup", "idleRuntimeCleanup"],
  ["agents.resumeOnStartup", "resumeOnStartup"],
  ["agents.resumePrompt", "resumePrompt"],
  ["agents.providers", "providers"],
  ["agents.catalogRefreshTimeoutMs", "catalogRefreshTimeoutMs"],
  ["agents.metadataGeneration", "metadataGeneration"],
  ["agents.skills.selection", "skills.selection"],
  ["pluginsEnabled", "pluginsEnabled"],
  ["replyRules", "replyRules"],
]);

// COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
// Legacy mcp/browserTools paths mirror into daemon.tools on the mutable snapshot;
// only report the persisted leaf that actually changed on disk during reload.
const ALIASED_TOOL_RELOAD_PATHS = new Set<string>([
  "daemon.mcp.enabled",
  "daemon.mcp.injectIntoAgents",
  "daemon.browserTools.enabled",
  "daemon.tools.enabled",
  "daemon.tools.groups.browser",
]);

function pathBelongsTo(path: string, owner: string): boolean {
  return path === owner || path.startsWith(`${owner}.`);
}

function diffPaths(previous: unknown, next: unknown, prefix = ""): string[] {
  if (isEqualValue(previous, next)) return [];
  if (!isRecord(previous) || !isRecord(next)) {
    if (isRecord(previous)) return leafPaths(previous, prefix);
    if (isRecord(next)) return leafPaths(next, prefix);
    return prefix ? [prefix] : [];
  }

  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return Array.from(keys).flatMap((key) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return diffPaths(previous[key], next[key], path);
  });
}

function leafPaths(record: Record<string, unknown>, prefix: string): string[] {
  return Object.entries(record).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return isRecord(value) ? leafPaths(value, path) : [path];
  });
}

function compactOwnedPaths(paths: readonly string[], owners: readonly string[]): string[] {
  const compacted = new Set<string>();
  for (const path of paths) {
    const owner = owners.find((candidate) => pathBelongsTo(path, candidate));
    compacted.add(owner ?? path);
  }
  return Array.from(compacted).sort();
}

function pickRelayPatch(
  relay: MutableDaemonConfigPatch["relay"],
): Pick<SupportedMutableConfigPatch, "relay"> {
  const picked: NonNullable<SupportedMutableConfigPatch["relay"]> = {
    ...(relay?.enabled !== undefined ? { enabled: relay.enabled } : {}),
    ...(relay?.requireProtectedSecurity !== undefined
      ? { requireProtectedSecurity: relay.requireProtectedSecurity }
      : {}),
    ...(relay?.keepAwake !== undefined ? { keepAwake: relay.keepAwake } : {}),
  };
  return Object.keys(picked).length > 0 ? { relay: picked } : {};
}

function pickMetadataGenerationPatch(
  metadataGeneration: MutableDaemonConfigPatch["metadataGeneration"],
): Pick<SupportedMutableConfigPatch, "metadataGeneration"> {
  const picked: NonNullable<SupportedMutableConfigPatch["metadataGeneration"]> = {
    ...(metadataGeneration?.providers !== undefined
      ? { providers: metadataGeneration.providers }
      : {}),
    ...(metadataGeneration?.instructions !== undefined
      ? { instructions: metadataGeneration.instructions }
      : {}),
  };
  return Object.keys(picked).length > 0 ? { metadataGeneration: picked } : {};
}

function mergePatchedToolGroups(
  currentGroups: ReturnType<typeof resolveDaemonToolsFromMutableConfig>["groups"],
  patch: Pick<SupportedMutableConfigPatch, "tools" | "browserTools">,
) {
  const patchGroups = patch.tools?.groups;
  return {
    orchestration: patchGroups?.orchestration ?? currentGroups.orchestration,
    schedules: patchGroups?.schedules ?? currentGroups.schedules,
    changeRequests: patchGroups?.changeRequests ?? currentGroups.changeRequests,
    browser: patchGroups?.browser ?? patch.browserTools?.enabled ?? currentGroups.browser,
  };
}

function syncToolsConfigOnMerged(
  merged: MutableDaemonConfig,
  current: MutableDaemonConfig,
  patch: Pick<SupportedMutableConfigPatch, "tools" | "mcp" | "browserTools" | "agentTools">,
): void {
  const hasToolsChange =
    patch.agentTools?.enabled !== undefined ||
    patch.tools !== undefined ||
    patch.mcp?.injectIntoAgents !== undefined ||
    patch.browserTools?.enabled !== undefined;
  if (!hasToolsChange) return;
  const currentTools = resolveDaemonToolsFromMutableConfig(current);
  const nextTools = {
    enabled:
      patch.agentTools?.enabled ??
      patch.tools?.enabled ??
      patch.mcp?.injectIntoAgents ??
      currentTools.enabled,
    groups: mergePatchedToolGroups(currentTools.groups, patch),
  };
  merged.tools = nextTools;
  merged.agentTools = { enabled: nextTools.enabled };
  // COMPAT(legacyToolsConfig): added in v0.18.2, keep legacy wire fields synced for older clients.
  merged.mcp = { ...merged.mcp, injectIntoAgents: nextTools.enabled };
  merged.browserTools = { ...merged.browserTools, enabled: nextTools.groups.browser };
}

function mergeToolsDaemonPatch(
  next: NonNullable<PersistedConfig["daemon"]>,
  patch: Pick<SupportedMutableConfigPatch, "tools" | "mcp" | "browserTools" | "agentTools">,
): void {
  if (patch.tools !== undefined) {
    next.tools = {
      ...next.tools,
      ...(patch.tools.enabled !== undefined ? { enabled: patch.tools.enabled } : {}),
      ...(patch.tools.groups ? { groups: { ...next.tools?.groups, ...patch.tools.groups } } : {}),
    };
  }
  // COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
  if (patch.mcp?.injectIntoAgents !== undefined) {
    next.mcp = { ...next.mcp, injectIntoAgents: patch.mcp.injectIntoAgents };
    if (patch.tools?.enabled === undefined && next.tools !== undefined) {
      next.tools = { ...next.tools, enabled: patch.mcp.injectIntoAgents };
    }
  }
  // COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
  if (patch.browserTools?.enabled !== undefined) {
    next.browserTools = { ...next.browserTools, enabled: patch.browserTools.enabled };
    if (patch.tools?.groups?.browser === undefined && next.tools?.groups?.browser !== undefined) {
      next.tools = {
        ...next.tools,
        groups: { ...next.tools.groups, browser: patch.browserTools.enabled },
      };
    }
  }
}

function pickToolsPatch(
  tools: MutableDaemonConfigPatch["tools"],
): Pick<SupportedMutableConfigPatch, "tools"> {
  if (!tools) return {};
  const groups: NonNullable<NonNullable<SupportedMutableConfigPatch["tools"]>["groups"]> = {
    ...(tools.groups?.orchestration !== undefined
      ? { orchestration: tools.groups.orchestration }
      : {}),
    ...(tools.groups?.schedules !== undefined ? { schedules: tools.groups.schedules } : {}),
    ...(tools.groups?.changeRequests !== undefined
      ? { changeRequests: tools.groups.changeRequests }
      : {}),
    ...(tools.groups?.browser !== undefined ? { browser: tools.groups.browser } : {}),
  };
  const picked: NonNullable<SupportedMutableConfigPatch["tools"]> = {
    ...(tools.enabled !== undefined ? { enabled: tools.enabled } : {}),
    ...(Object.keys(groups).length > 0 ? { groups } : {}),
  };
  return Object.keys(picked).length > 0 ? { tools: picked } : {};
}

function pickToolPatch(patch: MutableDaemonConfigPatch) {
  return {
    ...pickToolsPatch(patch.tools),
    ...(patch.mcp ? { mcp: patch.mcp } : {}),
    ...(patch.agentTools?.enabled !== undefined
      ? { agentTools: { enabled: patch.agentTools.enabled } }
      : {}),
    ...(patch.browserTools?.enabled !== undefined
      ? { browserTools: { enabled: patch.browserTools.enabled } }
      : {}),
  };
}

function pickSupportedPatchFields(patch: MutableDaemonConfigPatch): SupportedMutableConfigPatch {
  return {
    ...pickRelayPatch(patch.relay),
    usage: patch.usage,
    ...pickToolPatch(patch),
    ...(patch.providers !== undefined ? { providers: patch.providers } : {}),
    ...(patch.removeProviders !== undefined ? { removeProviders: patch.removeProviders } : {}),
    ...pickMetadataGenerationPatch(patch.metadataGeneration),
    ...(patch.autoArchiveAfterMerge !== undefined
      ? { autoArchiveAfterMerge: patch.autoArchiveAfterMerge }
      : {}),
    ...(patch.enableTerminalAgentHooks !== undefined
      ? { enableTerminalAgentHooks: patch.enableTerminalAgentHooks }
      : {}),
    ...(patch.resumeOnStartup !== undefined ? { resumeOnStartup: patch.resumeOnStartup } : {}),
    ...(patch.resumePrompt !== undefined ? { resumePrompt: patch.resumePrompt } : {}),
    ...(patch.idleRuntimeCleanup !== undefined
      ? { idleRuntimeCleanup: patch.idleRuntimeCleanup }
      : {}),
    ...(patch.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: patch.appendSystemPrompt }
      : {}),
    ...(patch.terminalProfiles !== undefined ? { terminalProfiles: patch.terminalProfiles } : {}),
    ...(patch.agentProfiles !== undefined ? { agentProfiles: patch.agentProfiles } : {}),
    ...(patch.pluginsEnabled !== undefined ? { pluginsEnabled: patch.pluginsEnabled } : {}),
    ...(patch.plugins !== undefined ? { plugins: patch.plugins } : {}),
    ...(patch.features !== undefined ? { features: patch.features } : {}),
    ...(patch.replyRules !== undefined ? { replyRules: patch.replyRules } : {}),
  };
}

function freezeReplyRules(rules: readonly ReplyRule[]): ReplyRule[] {
  return Object.freeze(rules.map((rule) => Object.freeze({ ...rule }))) as unknown as ReplyRule[];
}

export function applyMutableProviderConfigToOverrides(
  baseOverrides: Record<string, ProviderOverride> | undefined,
  mutableProviders: MutableDaemonConfig["providers"] | undefined,
): Record<string, ProviderOverride> | undefined {
  if (!baseOverrides && (!mutableProviders || Object.keys(mutableProviders).length === 0)) {
    return undefined;
  }

  const nextOverrides: Record<string, ProviderOverride> = { ...baseOverrides };
  for (const [providerId, providerConfig] of Object.entries(mutableProviders ?? {})) {
    const previousOverride = nextOverrides[providerId];
    const parsedOverride = ProviderOverrideSchema.strip().parse(providerConfig);
    nextOverrides[providerId] = withNormalizedShownModels({
      ...previousOverride,
      ...parsedOverride,
      ...(parsedOverride.paseoTools
        ? {
            paseoTools: {
              ...previousOverride?.paseoTools,
              ...parsedOverride.paseoTools,
            },
          }
        : {}),
    });
  }

  return nextOverrides;
}

/**
 * Shown models keep their first-picked order. Two empty lists mean the user has not chosen, so
 * neither is stored.
 */
function withNormalizedShownModels<
  T extends { shownModels?: string[]; uncheckedModels?: string[] },
>(provider: T): T {
  if (provider.shownModels === undefined) return provider;
  const { shownModels, uncheckedModels, ...rest } = provider;
  const shown = new Set(shownModels);
  if (shown.size === 0) {
    return (uncheckedModels?.length ? { ...rest, uncheckedModels } : rest) as T;
  }
  return {
    ...rest,
    shownModels: [...shown],
    ...(uncheckedModels
      ? { uncheckedModels: [...new Set(uncheckedModels)].filter((id) => !shown.has(id)) }
      : {}),
  } as T;
}

/**
 * COMPAT(providerUncheckedModels): added after v0.48.2, remove after 2027-06-24. Older apps save
 * only shownModels, so a model they drop is recorded here; otherwise it would come back as new.
 * They clear the list to reset.
 */
function withUncheckedModelsFromOlderApps<
  T extends { providers?: MutableDaemonConfig["providers"] },
>(patch: T, current: MutableDaemonConfig["providers"] | undefined): T {
  if (!patch.providers) return patch;
  const providers = Object.fromEntries(
    Object.entries(patch.providers).map(([providerId, provider]) => {
      const saved = current?.[providerId];
      if (!provider.shownModels || provider.uncheckedModels || !saved?.uncheckedModels) {
        return [providerId, provider];
      }
      const uncheckedModels =
        provider.shownModels.length > 0
          ? [...saved.uncheckedModels, ...(saved.shownModels ?? [])]
          : [];
      return [providerId, { ...provider, uncheckedModels }];
    }),
  );
  return { ...patch, providers };
}

function withNormalizedProvidersShownModels(
  providers: MutableDaemonConfig["providers"],
): MutableDaemonConfig["providers"] {
  return Object.fromEntries(
    Object.entries(providers).map(([providerId, provider]) => [
      providerId,
      withNormalizedShownModels(provider),
    ]),
  );
}

export interface DaemonPasswordReloadOwner {
  reloadFromPersisted(persistedHash: string | undefined): { changed: boolean };
}

export class DaemonConfigStore {
  private mutations: Promise<unknown> = Promise.resolve();
  private current: MutableDaemonConfig;
  private readonly paseoHome: string;
  private readonly logger: LoggerLike | undefined;
  private readonly changeListeners = new Set<ConfigListener>();
  private readonly applyListeners = new Set<ConfigApplyListener>();
  private readonly fieldChangeHandlers = new Map<string, Set<FieldChangeHandler>>();
  private readonly relayEnabledMutable: boolean;
  private readonly reloadSource: DaemonConfigReloadSource | undefined;
  private readonly startupPersisted: PersistedConfig;
  private readonly speechOwner: SpeechSettingsOwner | undefined;
  private passwordOwner?: DaemonPasswordReloadOwner;
  private listeners?: ReturnType<typeof createDaemonListeners>;
  private lastKnownPersisted: PersistedConfig;
  private replyRuleMatcher: ReplyRuleMatcher;

  constructor(
    paseoHome: string,
    initial: MutableDaemonConfig,
    logger?: LoggerLike,
    options: {
      relayEnabledMutable?: boolean;
      reloadSource?: DaemonConfigReloadSource;
      startupPersisted?: PersistedConfig;
      speech?: SpeechSettingsOwner;
    } = {},
  ) {
    this.paseoHome = paseoHome;
    this.logger = getLogger(logger);
    this.relayEnabledMutable = options.relayEnabledMutable ?? true;
    this.reloadSource = options.reloadSource;
    this.speechOwner = options.speech;
    this.startupPersisted = options.startupPersisted ?? loadPersistedConfig(paseoHome, this.logger);
    this.lastKnownPersisted = this.startupPersisted;
    const replyRules = freezeReplyRules(
      this.startupPersisted.replyRules ?? initial.replyRules ?? [],
    );
    this.replyRuleMatcher = ReplyRuleMatcher.compile(replyRules);
    this.current = MutableDaemonConfigSchema.parse({
      ...foldConfigProfiles({ config: initial, providers: initial.providers, source: "stored" }),
      relay: initial.relay ?? { enabled: true },
      ...this.readSpeech(this.startupPersisted),
      replyRules,
    });
    this.current.replyRules = replyRules;
  }

  public get(): MutableDaemonConfig {
    return this.current;
  }

  public listCodexExecutionTargetIds(): string[] {
    return Object.keys(this.lastKnownPersisted.daemon?.codexExecutionTargets ?? {}).sort();
  }

  public getReplyRules(): readonly ReplyRule[] {
    return this.current.replyRules ?? [];
  }

  public matchesReplyRules(
    subject: import("./agent/completion-subject-collector.js").CompletionSubject | undefined,
  ): boolean {
    return this.replyRuleMatcher.matches(subject);
  }

  public patch(
    partial:
      | MutableDaemonConfigPatch
      | ((current: MutableDaemonConfig) => MutableDaemonConfigPatch),
  ): Promise<MutableDaemonConfig> {
    return this.enqueue(() =>
      this.applySupportedPatch(
        pickSupportedPatchFields(
          MutableDaemonConfigPatchSchema.parse(
            typeof partial === "function" ? partial(this.current) : partial,
          ),
        ),
      ),
    );
  }

  public editRemote(
    field: string,
    edit: { value?: unknown; unset?: boolean; expectedValue?: unknown },
  ): Promise<MutableDaemonConfig> {
    return this.enqueue(async () => {
      if (!this.reloadSource)
        throw new Error("Configuration editing is unavailable for this daemon instance");
      if (Object.hasOwn(edit, "expectedValue")) {
        const currentValue =
          field === "agentProfiles"
            ? (this.current.agentProfiles ?? [])
            : this.current[field as keyof MutableDaemonConfig];
        if (JSON.stringify(currentValue) !== JSON.stringify(edit.expectedValue))
          throw new Error("Configuration changed since it was read; read it again before editing");
      }
      const previous = await loadPersistedConfigAsync(this.paseoHome, this.logger);
      const { persisted, root } = editRemoteConfig(previous, field, edit);
      const resolved = this.reloadSource.resolve(persisted);
      const desired = MutableDaemonConfigSchema.parse({
        ...resolved.mutable,
        ...this.readSpeech(persisted),
        replyRules: persisted.replyRules ?? [],
      });
      const next = { ...this.current, [root]: desired[root as keyof MutableDaemonConfig] };
      if (root === "features") next.envOverrides = desired.envOverrides;
      const removedProviders =
        root === "providers"
          ? Object.keys(this.current.providers).filter(
              (id) => !Object.hasOwn(desired.providers, id),
            )
          : [];
      if (root === "providers" && removedProviders.length) {
        next.metadataGeneration = {
          ...next.metadataGeneration,
          providers: next.metadataGeneration.providers.filter(
            (entry) => !removedProviders.includes(entry.provider),
          ),
        };
        if (persisted.agents?.metadataGeneration)
          persisted.agents.metadataGeneration.providers = (
            persisted.agents.metadataGeneration.providers ?? []
          ).filter((entry) => !removedProviders.includes(entry.provider));
      }
      const matcher =
        root === "replyRules"
          ? ReplyRuleMatcher.compile(freezeReplyRules(next.replyRules ?? []))
          : undefined;
      await savePersistedConfigAsync(this.paseoHome, persisted, this.logger);
      try {
        this.applyReplacement(next, { removedProviders }, matcher);
      } catch (error) {
        await savePersistedConfigAsync(this.paseoHome, previous, this.logger);
        throw error;
      }
      const known = structuredClone(this.lastKnownPersisted) as Record<string, unknown>;
      const persistedPath = REMOTE_CONFIG_PATHS[root]!.split(".");
      const copyPath = (parts: string[]) => {
        let target = known;
        let source = persisted as Record<string, unknown> | undefined;
        for (const part of parts.slice(0, -1)) {
          target[part] ??= {};
          target = target[part] as Record<string, unknown>;
          source = source?.[part] as Record<string, unknown> | undefined;
        }
        const key = parts.at(-1)!;
        if (source && Object.hasOwn(source, key)) target[key] = source[key];
        else delete target[key];
      };
      copyPath(persistedPath);
      if (removedProviders.length) copyPath(["agents", "metadataGeneration"]);
      this.lastKnownPersisted = known as PersistedConfig;
      if (root === "features") this.speechOwner?.apply(this.lastKnownPersisted);
      return this.current;
    });
  }

  public setAgentSkillSelection(selection: AgentSkillSelection): Promise<MutableDaemonConfig> {
    return this.enqueue(() => this.applySupportedPatch({ skills: { selection } }));
  }

  private foldPatchProfiles<
    T extends { agentProfiles?: AgentProfile[]; providers?: Record<string, ProviderOverride> },
  >(submittedPatch: T): T {
    return foldConfigProfiles({
      config: submittedPatch,
      // The provider graph this request will commit, so `extends` survives a partial edit.
      providers: deepMerge(this.current.providers ?? {}, submittedPatch.providers ?? {}),
      source: "client write",
      held: this.current.agentProfiles,
    });
  }

  private async applySupportedPatch(
    parsedPatch: SupportedMutableConfigPatch,
  ): Promise<MutableDaemonConfig> {
    if (parsedPatch.relay?.enabled !== undefined && !this.relayEnabledMutable) {
      throw new Error(
        "Relay is controlled by a daemon launch override. Remove PASEO_RELAY_ENABLED or the relay CLI flag before changing it here.",
      );
    }
    const { removeProviders = [], ...submittedPatch } = parsedPatch;
    const patch = withUncheckedModelsFromOlderApps(
      this.foldPatchProfiles(submittedPatch),
      this.current.providers,
    );
    const { features: speechPatch, ...configPatch } = patch;
    const removedProviders = Array.from(new Set(removeProviders));
    const merged = deepMerge(this.current, configPatch);
    merged.providers = withNormalizedProvidersShownModels(merged.providers);
    syncToolsConfigOnMerged(merged, this.current, patch);
    if (speechPatch !== undefined) Object.assign(merged, this.readPatchedSpeech(speechPatch));
    if (parsedPatch.skills?.selection !== undefined) {
      merged.skills = { selection: parsedPatch.skills.selection };
    }
    if (parsedPatch.plugins !== undefined) merged.plugins = parsedPatch.plugins;
    const next = MutableDaemonConfigSchema.parse(
      normalizeMetadataGeneration(
        omitMetadataGenerationProvidersFromConfig(
          omitProvidersFromConfig(merged, removedProviders),
          removedProviders,
        ),
      ),
    );
    assertPluginsDisableAllowed(next);
    const nextReplyRules = freezeReplyRules(parsedPatch.replyRules ?? next.replyRules ?? []);
    next.replyRules = nextReplyRules;
    const nextReplyRuleMatcher =
      parsedPatch.replyRules !== undefined ? ReplyRuleMatcher.compile(nextReplyRules) : undefined;

    const configChanged = !isEqualValue(this.current, next);

    if (!configChanged && removedProviders.length === 0 && !this.mustPersistUnchanged(patch)) {
      return this.current;
    }

    const { previous: persistedBeforePatch, knownNext } = await this.persistConfig(
      patch,
      removedProviders,
    );
    const speechChanged = this.speechPersistedChanged(this.lastKnownPersisted, knownNext);
    if (configChanged) {
      try {
        this.applyReplacement(next, { removedProviders }, nextReplyRuleMatcher);
      } catch (error) {
        await savePersistedConfigAsync(this.paseoHome, persistedBeforePatch, this.logger);
        throw error;
      }
    }
    this.lastKnownPersisted = knownNext;
    if (speechChanged) this.speechOwner?.apply(knownNext);

    return this.current;
  }

  /** Whether a patch that leaves the live settings as they are can still change config.json. */
  private mustPersistUnchanged(patch: SupportedMutableConfigPatch): boolean {
    // A replaced API key leaves the speech view unchanged, so a speech patch always persists.
    if (patch.features !== undefined) return true;
    // The file may hold a switch edit that was never reloaded; setting the switch replaces it.
    if (patch.tools || patch.browserTools || patch.relay?.keepAwake !== undefined) return true;
    // Profiles held folded in memory may still be on disk with `featureValues`; saving them writes `options`.
    return (
      patch.agentProfiles !== undefined &&
      !isEqualValue(patch.agentProfiles, this.lastKnownPersisted.daemon?.agentProfiles)
    );
  }

  private readSpeech(
    persisted: PersistedConfig,
  ): Pick<MutableDaemonConfig, "features" | "envOverrides"> {
    return this.speechOwner ? this.speechOwner.read(persisted) : {};
  }

  private readPatchedSpeech(
    speechPatch: SpeechSettingsPatch,
  ): Pick<MutableDaemonConfig, "features" | "envOverrides"> {
    if (!this.speechOwner) {
      throw new Error("Speech settings are unavailable for this daemon instance");
    }
    return this.speechOwner.read(mergeSpeechSettingsPatch(this.lastKnownPersisted, speechPatch));
  }

  private speechPersistedChanged(previous: PersistedConfig, next: PersistedConfig): boolean {
    return diffPaths(previous, next).some((path) =>
      SPEECH_PERSISTED_PATHS.some((owner) => pathBelongsTo(path, owner)),
    );
  }

  public attachListeners(listeners: ReturnType<typeof createDaemonListeners>) {
    this.listeners = listeners;
  }

  public attachPasswordOwner(owner: DaemonPasswordReloadOwner): void {
    this.passwordOwner = owner;
  }

  public persistAuthPasswordHash(hash: string | null): Promise<void> {
    return this.enqueue(async () => {
      const persisted = await loadPersistedConfigAsync(this.paseoHome, this.logger);
      const nextPersisted = applyAuthPasswordHashToPersisted(persisted, hash);
      const knownNext = applyAuthPasswordHashToPersisted(this.lastKnownPersisted, hash);
      await savePersistedConfigAsync(this.paseoHome, nextPersisted, this.logger);
      this.lastKnownPersisted = knownNext;
    });
  }

  public setTailscaleEnabled(
    enabled: boolean,
    localEndpoint: string | undefined,
    confirmed: boolean,
  ) {
    return this.enqueue(async () => {
      const listeners = this.listeners;
      if (!listeners) throw new Error("Tailscale is unavailable");
      const persisted = await loadPersistedConfigAsync(this.paseoHome, this.logger);
      const change = listeners.prepareTailscaleChange(
        persisted.daemon?.listen,
        enabled,
        localEndpoint,
        confirmed,
      );
      if (change.confirmationRequired) {
        return { confirmationRequired: true, ...listeners.status(localEndpoint) };
      }
      await savePersistedConfigAsync(
        this.paseoHome,
        {
          ...persisted,
          daemon: { ...persisted.daemon, listen: change.listen },
        },
        this.logger,
      );
      await change.apply();
      return { confirmationRequired: false, ...listeners.status(localEndpoint) };
    });
  }

  public reload(): Promise<DaemonConfigReloadResult> {
    return this.enqueue(() => this.reloadPersisted());
  }

  private async reloadPersisted(): Promise<DaemonConfigReloadResult> {
    if (!this.reloadSource) {
      throw new Error("Daemon config reload is unavailable for this daemon instance");
    }

    const persisted = await loadPersistedConfigAsync(this.paseoHome, this.logger);
    const resolved = this.reloadSource.resolve(persisted);
    // Plugin source changes require the plugin lifecycle operation or a daemon
    // restart. The global switch is independently reloadable.
    const desired = MutableDaemonConfigSchema.parse({
      ...foldConfigProfiles({
        config: resolved.mutable,
        providers: resolved.mutable.providers,
        source: "stored",
      }),
      plugins: this.current.plugins,
      ...this.readSpeech(persisted),
      replyRules: persisted.replyRules ?? [],
    });
    assertPluginsDisableAllowed(desired);
    const desiredReplyRules = freezeReplyRules(desired.replyRules ?? []);
    desired.replyRules = desiredReplyRules;
    const desiredReplyRuleMatcher = ReplyRuleMatcher.compile(desiredReplyRules);
    const changedSinceLastApply = diffPaths(this.lastKnownPersisted, persisted);
    const overrideControlledPaths = compactOwnedPaths(
      changedSinceLastApply.filter((path) =>
        resolved.overrideControlledPaths.some((owner) => pathBelongsTo(path, owner)),
      ),
      resolved.overrideControlledPaths,
    );
    const appliedPaths: string[] = RELOADABLE_PATHS.filter((persistedPath) => {
      if (resolved.overrideControlledPaths.some((owner) => pathBelongsTo(persistedPath, owner))) {
        return false;
      }
      if (
        ALIASED_TOOL_RELOAD_PATHS.has(persistedPath) &&
        !changedSinceLastApply.some((path) => pathBelongsTo(path, persistedPath))
      ) {
        return false;
      }
      const mutablePath = PERSISTED_TO_MUTABLE_PATH.get(persistedPath);
      return (
        mutablePath !== undefined &&
        !isEqualValue(
          getValueAtPath(this.current, mutablePath),
          getValueAtPath(desired, mutablePath),
        )
      );
    });
    const executionTargetsPath = "daemon.codexExecutionTargets";
    if (changedSinceLastApply.some((path) => pathBelongsTo(path, executionTargetsPath))) {
      appliedPaths.push(executionTargetsPath);
    }
    const listenChange = await this.listeners?.apply(resolved.listen ?? persisted.daemon?.listen);
    if (listenChange?.applied) appliedPaths.push("daemon.listen");
    const passwordOverrideControlled = resolved.overrideControlledPaths.some((owner) =>
      pathBelongsTo("daemon.auth.password", owner),
    );
    const passwordChange =
      this.passwordOwner && !passwordOverrideControlled
        ? this.passwordOwner.reloadFromPersisted(persisted.daemon?.auth?.password)
        : null;
    if (passwordChange?.changed) appliedPaths.push("daemon.auth.password");
    const restartRequiredPaths = compactOwnedPaths(
      diffPaths(this.startupPersisted, persisted).filter((path) => {
        if (path === "daemon.listen" && listenChange) return false;
        if (this.passwordOwner && pathBelongsTo(path, "daemon.auth.password")) return false;
        if (path === "$schema" || path === "version") return false;
        if (pathBelongsTo(path, executionTargetsPath)) return false;
        if (RELOADABLE_PATHS.some((owner) => pathBelongsTo(path, owner))) return false;
        if (this.speechOwner && SPEECH_PERSISTED_PATHS.some((owner) => pathBelongsTo(path, owner)))
          return false;
        return !resolved.overrideControlledPaths.some((owner) => pathBelongsTo(path, owner));
      }),
      [],
    );

    if (listenChange?.restartRequired) {
      restartRequiredPaths.push("daemon.listen");
      restartRequiredPaths.sort();
    }

    const removedProviders = Object.keys(this.current.providers).filter(
      (provider) => !(provider in desired.providers),
    );
    const speechChanged = this.speechPersistedChanged(this.lastKnownPersisted, persisted);
    this.applyReplacement(desired, { removedProviders }, desiredReplyRuleMatcher);
    this.lastKnownPersisted = persisted;
    if (speechChanged && this.speechOwner) {
      this.speechOwner.apply(persisted);
      appliedPaths.push(
        ...SPEECH_PERSISTED_PATHS.filter((owner) =>
          changedSinceLastApply.some((path) => pathBelongsTo(path, owner)),
        ),
      );
    }

    return {
      appliedPaths: [...appliedPaths].sort(),
      restartRequiredPaths,
      overrideControlledPaths,
    };
  }

  private applyReplacement(
    next: MutableDaemonConfig,
    changeDetails: DaemonConfigChangeDetails,
    nextReplyRuleMatcher?: ReplyRuleMatcher,
  ): void {
    const changedFieldPaths = Array.from(this.fieldChangeHandlers.keys()).filter((path) => {
      return !isEqualValue(getValueAtPath(this.current, path), getValueAtPath(next, path));
    });
    if (isEqualValue(this.current, next) && changeDetails.removedProviders.length === 0) return;

    const previous = this.current;
    const previousReplyRuleMatcher = this.replyRuleMatcher;
    const appliedFieldChanges: AppliedFieldChange[] = [];
    const applyRollbacks: ConfigApplyRollback[] = [];
    this.current = next;
    if (!isEqualValue(previous.replyRules, next.replyRules)) {
      if (!nextReplyRuleMatcher) {
        this.current = previous;
        throw new Error("Reply rules must be compiled before applying daemon config");
      }
      this.replyRuleMatcher = nextReplyRuleMatcher;
    }
    try {
      for (const path of changedFieldPaths) {
        const handlers = this.fieldChangeHandlers.get(path);
        if (!handlers) {
          continue;
        }
        const value = getValueAtPath(next, path);
        const previousValue = getValueAtPath(previous, path);
        for (const handler of handlers) {
          appliedFieldChanges.push({ handler, previousValue });
          handler(value);
        }
      }
      for (const listener of this.applyListeners) {
        applyRollbacks.push(listener(next, previous, changeDetails));
      }
    } catch (error) {
      this.current = previous;
      this.replyRuleMatcher = previousReplyRuleMatcher;
      const rollbackErrors: unknown[] = [];
      for (const rollback of applyRollbacks.toReversed()) {
        try {
          rollback();
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      for (const change of appliedFieldChanges.toReversed()) {
        try {
          change.handler(change.previousValue);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length > 0) {
        const rollbackFailure = new Error(
          "Daemon config apply failed and one or more live owners could not roll back",
          { cause: error },
        );
        Object.assign(rollbackFailure, { rollbackErrors });
        throw rollbackFailure;
      }
      throw error;
    }

    for (const listener of this.changeListeners) {
      try {
        listener(next, changeDetails);
      } catch (error) {
        this.logger?.info({ error }, "Daemon config change notification failed");
      }
    }
  }

  public onFieldChange(path: string, handler: FieldChangeHandler): () => void {
    const handlers = this.fieldChangeHandlers.get(path) ?? new Set<FieldChangeHandler>();
    handlers.add(handler);
    this.fieldChangeHandlers.set(path, handlers);

    return () => {
      const currentHandlers = this.fieldChangeHandlers.get(path);
      if (!currentHandlers) {
        return;
      }
      currentHandlers.delete(handler);
      if (currentHandlers.size === 0) {
        this.fieldChangeHandlers.delete(path);
      }
    };
  }

  public onChange(listener: ConfigListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  public onApply(listener: ConfigApplyListener): () => void {
    // A live owner must either throw before changing its state or return a
    // rollback that restores the previous config. Notifications belong in
    // onChange so they run only after every live owner commits.
    this.applyListeners.add(listener);
    return () => {
      this.applyListeners.delete(listener);
    };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(operation);
    this.mutations = result.catch(() => {});
    return result;
  }

  public readServicePorts(): Promise<NonNullable<PersistedConfig["worktrees"]>["servicePorts"]> {
    return this.enqueue(
      async () =>
        (await loadPersistedConfigAsync(this.paseoHome, this.logger)).worktrees?.servicePorts,
    );
  }

  private async persistConfig(
    patch: Omit<SupportedMutableConfigPatch, "removeProviders">,
    removeProviders: readonly string[],
  ): Promise<{ previous: PersistedConfig; knownNext: PersistedConfig }> {
    const persisted = await loadPersistedConfigAsync(this.paseoHome, this.logger);
    const merge = (source: PersistedConfig) =>
      mergeMutablePatchIntoPersistedConfig({
        persisted: source,
        patch,
        removeProviders,
        persistRelayEnabled: this.relayEnabledMutable,
        pluginsBeforePatch: this.current.plugins ?? {},
      });
    const nextPersisted = merge(persisted);
    const knownNext = merge(this.lastKnownPersisted);
    await savePersistedConfigAsync(this.paseoHome, nextPersisted, this.logger);
    return { previous: persisted, knownNext };
  }
}

function applyAuthPasswordHashToPersisted(
  persisted: PersistedConfig,
  hash: string | null,
): PersistedConfig {
  const nextDaemon: NonNullable<PersistedConfig["daemon"]> = { ...persisted.daemon };
  if (hash !== null) {
    nextDaemon.auth = { ...nextDaemon.auth, password: hash };
  } else if (nextDaemon.auth) {
    const { password: _removed, ...restAuth } = nextDaemon.auth;
    if (Object.keys(restAuth).length > 0) {
      nextDaemon.auth = restAuth;
    } else {
      delete nextDaemon.auth;
    }
  }
  const { daemon: _prevDaemon, ...restPersisted } = persisted;
  return Object.keys(nextDaemon).length > 0
    ? { ...restPersisted, daemon: nextDaemon }
    : restPersisted;
}

function mergeMutablePatchIntoPersistedConfig(params: {
  persisted: PersistedConfig;
  patch: Omit<SupportedMutableConfigPatch, "removeProviders">;
  removeProviders: readonly string[];
  persistRelayEnabled: boolean;
  pluginsBeforePatch: PluginSources;
}): PersistedConfig {
  const { persisted, patch, removeProviders, persistRelayEnabled, pluginsBeforePatch } = params;
  const daemon = mergeMutableDaemonPatch(persisted.daemon, patch, persistRelayEnabled);
  const agents = mergeMutableAgentPatch(persisted.agents, patch, removeProviders);
  const withSpeech = patch.features
    ? mergeSpeechSettingsPatch(persisted, patch.features)
    : persisted;
  return {
    ...withSpeech,
    ...(patch.pluginsEnabled !== undefined ? { pluginsEnabled: patch.pluginsEnabled } : {}),
    ...(patch.plugins !== undefined
      ? {
          plugins: applyChangedPluginEntries({
            persisted: persisted.plugins,
            before: pluginsBeforePatch,
            after: patch.plugins,
          }),
        }
      : {}),
    ...(patch.replyRules !== undefined ? { replyRules: patch.replyRules } : {}),
    ...(daemon ? { daemon } : { daemon: undefined }),
    ...(agents ? { agents } : { agents: undefined }),
  } as PersistedConfig;
}

type PluginSources = NonNullable<MutableDaemonConfig["plugins"]>;

function enabledRequiredPluginIds(plugins: MutableDaemonConfig["plugins"]): string[] {
  return Object.entries(plugins ?? {})
    .filter(([, source]) => source.enabled !== false && source.required === true)
    .map(([pluginId]) => pluginId)
    .sort((left, right) => left.localeCompare(right));
}

function assertPluginsDisableAllowed(
  config: Pick<MutableDaemonConfig, "pluginsEnabled" | "plugins">,
): void {
  if (config.pluginsEnabled === true) return;
  const requiredIds = enabledRequiredPluginIds(config.plugins);
  if (requiredIds.length === 0) return;
  throw new Error(
    `Cannot disable plugins while required plugins are enabled: ${requiredIds.join(", ")}. Clear their required flag or disable them first.`,
  );
}

// The daemon never reloads plugin entries from config.json, so its copy can be stale. Writing only
// the entries this patch changed keeps entries other writers put on disk until the next restart.
function applyChangedPluginEntries(params: {
  persisted: PersistedConfig["plugins"];
  before: PluginSources;
  after: PluginSources;
}): PluginSources {
  const { persisted, before, after } = params;
  const next: PluginSources = { ...persisted };
  for (const [pluginId, source] of Object.entries(after)) {
    if (!isEqualValue(before[pluginId], source)) next[pluginId] = source;
  }
  for (const pluginId of Object.keys(before)) {
    if (!(pluginId in after)) delete next[pluginId];
  }
  return next;
}

function mergeMutableAgentPatch(
  persistedAgents: PersistedConfig["agents"],
  patch: Omit<SupportedMutableConfigPatch, "removeProviders">,
  removeProviders: readonly string[],
): PersistedConfig["agents"] {
  if (
    patch.providers === undefined &&
    patch.metadataGeneration === undefined &&
    patch.skills === undefined &&
    !hasRestartRecoveryPatch(patch) &&
    patch.idleRuntimeCleanup === undefined &&
    removeProviders.length === 0
  ) {
    return persistedAgents;
  }

  const next = { ...persistedAgents } as Record<string, unknown>;
  const persistedProviderOverrides = omitProvidersFromOverrides(
    persistedAgents?.providers as Record<string, ProviderOverride> | undefined,
    removeProviders,
  );
  const providerOverrides = applyMutableProviderConfigToOverrides(
    persistedProviderOverrides,
    patch.providers,
  );
  if (providerOverrides) next["providers"] = providerOverrides;
  else delete next["providers"];

  const nextMetadataGeneration = mergeMetadataGenerationPatch(
    persistedAgents?.metadataGeneration,
    patch.metadataGeneration,
    removeProviders,
  );
  if (nextMetadataGeneration) next["metadataGeneration"] = nextMetadataGeneration;
  else delete next["metadataGeneration"];

  if (patch.skills?.selection !== undefined) {
    next["skills"] = { selection: patch.skills.selection };
  }

  Object.assign(next, restartRecoveryPatch(patch));
  if (patch.idleRuntimeCleanup !== undefined) {
    next["idleRuntimeCleanup"] = patch.idleRuntimeCleanup;
  }

  return Object.keys(next).length > 0 ? (next as PersistedConfig["agents"]) : undefined;
}

function resolveAgentToolsEnabled(patch: Omit<SupportedMutableConfigPatch, "removeProviders">) {
  return patch.agentTools?.enabled ?? patch.tools?.enabled ?? patch.mcp?.injectIntoAgents;
}

function mergeMutableDaemonPatch(
  persistedDaemon: PersistedConfig["daemon"],
  patch: Omit<SupportedMutableConfigPatch, "removeProviders">,
  persistRelayEnabled: boolean,
): PersistedConfig["daemon"] {
  const next = { ...persistedDaemon } as NonNullable<PersistedConfig["daemon"]>;
  if (persistRelayEnabled && patch.relay?.enabled !== undefined) {
    next.relay = { ...next.relay, enabled: patch.relay.enabled };
  }
  if (patch.relay?.requireProtectedSecurity !== undefined) {
    next.relay = { ...next.relay, requireProtectedSecurity: patch.relay.requireProtectedSecurity };
  }
  if (patch.relay?.keepAwake !== undefined) {
    next.relay = { ...next.relay, keepAwake: patch.relay.keepAwake };
  }
  mergeToolsDaemonPatch(next, patch);
  const enabled = resolveAgentToolsEnabled(patch);
  if (enabled !== undefined) {
    next.agentTools = { ...next.agentTools, enabled };
    next.tools = { ...next.tools, enabled };
  }
  if (patch.usage) next.usage = patch.usage;
  if (patch.autoArchiveAfterMerge !== undefined) {
    next.autoArchiveAfterMerge = patch.autoArchiveAfterMerge;
  }
  if (patch.enableTerminalAgentHooks !== undefined) {
    next.enableTerminalAgentHooks = patch.enableTerminalAgentHooks;
  }
  if (patch.appendSystemPrompt !== undefined) next.appendSystemPrompt = patch.appendSystemPrompt;
  if (patch.terminalProfiles !== undefined) next.terminalProfiles = patch.terminalProfiles;
  if (patch.agentProfiles !== undefined) next.agentProfiles = patch.agentProfiles;
  return Object.keys(next).length > 0 ? next : undefined;
}

function mergeMetadataGenerationPatch(
  persisted: NonNullable<PersistedConfig["agents"]>["metadataGeneration"],
  patch: SupportedMutableConfigPatch["metadataGeneration"],
  removeProviders: readonly string[],
): NonNullable<PersistedConfig["agents"]>["metadataGeneration"] {
  if (patch === undefined && removeProviders.length === 0) {
    return persisted;
  }

  const next: NonNullable<NonNullable<PersistedConfig["agents"]>["metadataGeneration"]> = {
    ...persisted,
  };
  if (patch?.providers !== undefined) {
    next.providers = patch.providers;
  } else if (removeProviders.length > 0 && persisted?.providers) {
    const removed = new Set(removeProviders);
    next.providers = persisted.providers.filter((entry) => !removed.has(entry.provider));
  }

  if (patch?.instructions !== undefined) {
    const trimmed = patch.instructions.trim();
    if (trimmed.length > 0) {
      next.instructions = trimmed;
    } else {
      delete next.instructions;
    }
  }

  return Object.keys(next).length > 0 ? next : undefined;
}

function hasRestartRecoveryPatch(patch: SupportedMutableConfigPatch) {
  return patch.resumeOnStartup !== undefined || patch.resumePrompt !== undefined;
}
function restartRecoveryPatch(patch: SupportedMutableConfigPatch) {
  return {
    ...(patch.resumeOnStartup !== undefined ? { resumeOnStartup: patch.resumeOnStartup } : {}),
    ...(patch.resumePrompt !== undefined ? { resumePrompt: patch.resumePrompt } : {}),
  };
}
