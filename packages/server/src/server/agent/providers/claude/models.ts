import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Logger } from "pino";

import type { AgentModelDefinition } from "../../agent-sdk-types.js";
import {
  CLAUDE_DISABLED_THINKING_OPTION_ID,
  CLAUDE_EFFORT_LABELS,
  CLAUDE_ULTRACODE_THINKING_OPTION_ID,
  isClaudeManifestModelId,
  getClaudeCustomModelThinkingOptions,
  getClaudeManifestModels,
  normalizeClaudeManifestModelId,
  normalizeClaudeRuntimeModelId as normalizeClaudeManifestRuntimeModelId,
} from "./model-manifest.js";

const CLAUDE_SETTINGS_MODEL_ENV_KEYS = [
  "ANTHROPIC_CUSTOM_MODEL_OPTION",
  "ANTHROPIC_DEFAULT_MODEL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
] as const;

export function getClaudeModels(claudeCodeVersion?: string): AgentModelDefinition[] {
  return getClaudeManifestModels(claudeCodeVersion);
}

export function resolveConfiguredClaudeModel(model: AgentModelDefinition): AgentModelDefinition {
  if (model.thinkingOptions !== undefined) return model;

  const manifestModelId = normalizeClaudeManifestModelId(model.id);
  const manifestModel = manifestModelId
    ? getClaudeModels().find((candidate) => candidate.id === manifestModelId)
    : undefined;
  if (manifestModel) {
    return manifestModel.thinkingOptions
      ? { ...model, thinkingOptions: manifestModel.thinkingOptions }
      : model;
  }
  return { ...model, thinkingOptions: getClaudeCustomModelThinkingOptions() };
}

export function findClaudeModel(
  modelId: string | null | undefined,
): AgentModelDefinition | undefined {
  const normalizedModelId = normalizeClaudeRuntimeModelId(modelId);
  if (!normalizedModelId) {
    return undefined;
  }
  return getClaudeModels().find((model) => model.id === normalizedModelId);
}

export function getClaudeContextWindowMaxTokens(
  modelId: string | null | undefined,
): number | undefined {
  if (modelId?.trim().toLowerCase().endsWith("[1m]")) {
    return 1_000_000;
  }
  return findClaudeModel(modelId)?.contextWindowMaxTokens;
}

// Claude Code resolves moving family aliases to concrete versions. Other values
// can be gateway routes and must be passed back verbatim even when they resolve.
export function indexClaudeModels(advertised: readonly ModelInfo[]): Map<string, ModelInfo> {
  const rows = new Map<string, ModelInfo>();
  for (const info of advertised) {
    const value = info.value.trim();
    if (!value || value === "<synthetic>") continue;
    const alias = isKnownClaudeLaunchModel(value) || value === "mythos";
    const launchId = (alias && info.resolvedModel?.trim()) || value;
    const id = normalizeClaudeManifestModelId(launchId) ?? launchId;
    const current = rows.get(id);
    // Direct selections own their capabilities. "default" is the weakest evidence.
    if (!current) {
      rows.set(id, info);
      continue;
    }
    const [preferred, fallback] =
      value === id || current.value === "default" ? [info, current] : [current, info];
    // A direct row may only carry a label. Keep explicit false and empty lists.
    rows.set(id, {
      ...preferred,
      supportsFastMode: preferred.supportsFastMode ?? fallback.supportsFastMode,
      supportsEffort:
        preferred.supportsEffort ??
        (preferred.supportedEffortLevels === undefined ? fallback.supportsEffort : undefined),
      supportedEffortLevels: preferred.supportedEffortLevels ?? fallback.supportedEffortLevels,
    });
  }
  return rows;
}

function applyAdvertisedEffort(model: AgentModelDefinition, info: ModelInfo): void {
  const levels = info.supportsEffort === false ? [] : info.supportedEffortLevels;
  if (!levels) return;
  const options = model.thinkingOptions ?? [];
  const defaultId = levels.find((id) => id === model.defaultThinkingOptionId);
  model.defaultThinkingOptionId = defaultId;
  model.thinkingOptions = [
    ...options.filter((option) => option.id === CLAUDE_DISABLED_THINKING_OPTION_ID),
    ...levels.map((id) => ({
      id,
      label: CLAUDE_EFFORT_LABELS[id] ?? id,
      ...(id === defaultId ? { isDefault: true } : {}),
    })),
    ...options.filter(
      (option) => option.id === CLAUDE_ULTRACODE_THINKING_OPTION_ID && levels.includes("xhigh"),
    ),
  ];
}

export async function getClaudeModelsWithSettings(
  logger: Logger,
  configDir: string,
  claudeCodeVersion: string | undefined,
  advertised: readonly ModelInfo[],
  indexed: ReadonlyMap<string, ModelInfo>,
): Promise<AgentModelDefinition[]> {
  const discoveredIds = new Set<string>();
  for (const info of advertised) {
    const id = normalizeClaudeRuntimeModelId(info.resolvedModel ?? info.value);
    if (id) discoveredIds.add(id);
  }
  const models = getClaudeManifestModels(claudeCodeVersion, discoveredIds);
  const byId = new Map(models.map((model) => [model.id, model]));
  for (const [id, info] of indexed) {
    let model = byId.get(id);
    if (!model) {
      // Known models omitted by the manifest still need a newer Claude Code.
      if (isClaudeManifestModelId(id)) continue;
      model = {
        provider: "claude",
        id,
        label: info.value === "default" && info.resolvedModel ? id : info.displayName.trim() || id,
        description: info.description,
      };
      models.push(model);
    }
    applyAdvertisedEffort(model, info);
  }

  const settingsModels = await readClaudeSettingsModels(logger, configDir);
  for (const model of settingsModels) {
    const existingIndex = models.findIndex((candidate) => candidate.id === model.id);
    if (existingIndex !== -1) {
      const existing = models[existingIndex];
      if (existing?.isSelectable === false) {
        models[existingIndex] = { ...existing, ...model, isSelectable: true };
      }
      continue;
    }
    const manifestModel = getClaudeModels(claudeCodeVersion).find(
      (candidate) => candidate.id === model.id,
    );
    const configured = resolveConfiguredClaudeModel({ ...manifestModel, ...model });
    // An explicitly configured alias follows Claude Code even when its concrete version changes.
    const alias = advertised.find((info) => info.value === model.id);
    if (alias) applyAdvertisedEffort(configured, alias);
    models.push(configured);
  }

  return models;
}

async function readClaudeSettingsModels(
  logger: Logger,
  configDir: string,
): Promise<AgentModelDefinition[]> {
  const settingsPath = path.join(configDir, "settings.json");

  let parsed: unknown;
  try {
    parsed = await readClaudeSettings(settingsPath);
  } catch (error) {
    logger.debug({ err: error, settingsPath }, "Failed to read Claude settings models");
    return [];
  }

  if (!isRecord(parsed)) {
    logger.debug({ settingsPath }, "Claude settings.json is not an object");
    return [];
  }

  const models: AgentModelDefinition[] = [];
  addSettingsModel(models, parsed.model, "model");

  const env = parsed.env;
  if (env === undefined) {
    return models;
  }
  if (!isRecord(env)) {
    logger.debug({ settingsPath }, "Claude settings.json env is not an object");
    return models;
  }

  for (const envKey of CLAUDE_SETTINGS_MODEL_ENV_KEYS) {
    addSettingsModel(models, env[envKey], `env.${envKey}`);
  }

  return models;
}

async function readClaudeSettings(settingsPath: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(settingsPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const CLAUDE_LAUNCH_MODEL_IDS = new Set([
  "default",
  "best",
  "fable",
  "opus",
  "sonnet",
  "haiku",
  "opusplan",
  "opus[1m]",
  "sonnet[1m]",
  "opusplan[1m]",
  // Claude's picker can omit these API IDs while Claude Code can still pass them through.
  // https://platform.claude.com/docs/en/about-claude/model-deprecations#model-status
  "claude-haiku-4-5-20251001",
  "claude-opus-4-5",
  "claude-opus-4-5-20251101",
  "claude-mythos-5",
  "claude-mythos-preview",
]);

export function isKnownClaudeLaunchModel(model: string): boolean {
  return CLAUDE_LAUNCH_MODEL_IDS.has(model.replace(/\[1m\]$/i, "[1m]"));
}

export function matchesClaudeLaunchModel(model: string, id: string): boolean {
  const suffix = /\[1m\]$/i;
  return (
    model === id ||
    model.replace(suffix, "[1m]") === id.replace(suffix, "[1m]") ||
    model.replace(suffix, "") === id
  );
}

function hasCustomModelRouting(env: Record<string, unknown>): boolean {
  return [
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
  ].some((key) => env[key]);
}

export async function hasClaudeCustomModelConfig(
  model: string,
  env: NodeJS.ProcessEnv,
  configDir: string,
  cwd: string,
): Promise<boolean> {
  const acceptsEnvModel = (values: Record<string, unknown>) =>
    hasCustomModelRouting(values) ||
    CLAUDE_SETTINGS_MODEL_ENV_KEYS.some((key) => {
      const id = values[key];
      return typeof id === "string" && matchesClaudeLaunchModel(model, id.trim());
    });
  if (acceptsEnvModel(env)) return true;

  const settingsPaths = [path.join(configDir, "settings.json")];
  // Claude can load project settings from above the directory passed to the SDK.
  for (let directory = path.resolve(cwd); ; directory = path.dirname(directory)) {
    settingsPaths.push(
      path.join(directory, ".claude", "settings.json"),
      path.join(directory, ".claude", "settings.local.json"),
    );
    if (path.dirname(directory) === directory) break;
  }

  const settings = await Promise.all(settingsPaths.map(readClaudeSettings));
  return settings.some(
    (entry) =>
      isRecord(entry) &&
      (entry.modelOverrides !== undefined ||
        entry.modelPicker !== undefined ||
        (typeof entry.model === "string" && matchesClaudeLaunchModel(model, entry.model.trim())) ||
        (isRecord(entry.env) && acceptsEnvModel(entry.env))),
  );
}

function addSettingsModel(
  models: AgentModelDefinition[],
  value: unknown,
  settingsKey: string,
): void {
  if (typeof value !== "string") {
    return;
  }

  const id = value.trim();
  if (id.length === 0 || models.some((model) => model.id === id)) {
    return;
  }

  models.push({
    provider: "claude",
    id,
    label: id,
    description: `From Claude settings.json ${settingsKey}`,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a runtime model string (from SDK init message) to a known model ID.
 * Handles the `[1m]` suffix that the SDK appends for 1M context sessions.
 */
export function normalizeClaudeRuntimeModelId(value: string | null | undefined): string | null {
  return normalizeClaudeManifestRuntimeModelId(value);
}

/**
 * Placeholder model values Claude Code writes on frames with no real inference behind them.
 * These are not models and must never be displayed.
 */
const CLAUDE_PLACEHOLDER_MODEL_IDS = new Set(["<synthetic>"]);

/**
 * Resolve a model id observed on a Claude assistant frame, for display.
 *
 * Prefers the manifest-normalized id so equivalent spellings collapse (a dated alias and a
 * gateway prefix are the same model), but falls back to the raw string when the manifest does
 * not know it. The fallback matters: Claude Code is an Anthropic-compatible client, so subagents
 * routinely report models that are not Anthropic's — Z.AI GLM ids via `ANTHROPIC_BASE_URL`
 * (docs/upstream/custom-providers.md) among them. Manifest-only resolution would blank the model for
 * exactly those users.
 *
 * A `[1m]` suffix is preserved where it names its own manifest entry. Models such as Fable 5
 * that only have a 1M entry normalize the retired suffixed spelling to the canonical ID.
 *
 * Returns null for placeholders and empty values, meaning "not observed".
 */
export function resolveObservedClaudeModelId(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || CLAUDE_PLACEHOLDER_MODEL_IDS.has(trimmed)) {
    return null;
  }
  return normalizeClaudeManifestRuntimeModelId(trimmed) ?? trimmed;
}
