import { resolveShownModels } from "@getpaseo/protocol/shown-models";

interface IdentifiedModel {
  id: string;
}

interface CatalogModel extends IdentifiedModel {
  legacy?: boolean;
}

/** What the host stores for one provider. Two empty lists mean the user has not chosen. */
export interface ModelPicks {
  shownModels: readonly string[];
  uncheckedModels?: readonly string[];
}

export const NO_MODEL_PICKS: ModelPicks = { shownModels: [], uncheckedModels: [] };

/**
 * A host that cannot act on unchecked models still echoes them back, so they are neither sent to it
 * nor read from it. Settings then agrees with the shown models that host publishes.
 */
export function picksForHost(picks: ModelPicks, supportsUnchecked: boolean): ModelPicks {
  return supportsUnchecked ? picks : { shownModels: picks.shownModels };
}

/** The checked models. Until the user chooses, that is what pickers show: all but older releases. */
export function checkedModels(models: readonly CatalogModel[], picks: ModelPicks): string[] {
  const shown = resolveShownModels({
    models,
    shownModels: picks.shownModels,
    uncheckedModels: picks.uncheckedModels,
  });
  const chosen = Boolean(picks.uncheckedModels?.length) || countShownModels(models, shown) > 0;
  if (chosen) return shown;
  const current = models.filter((model) => !model.legacy);
  return (current.length > 0 ? current : models).map((model) => model.id);
}

/**
 * Checks or unchecks one model and records every other reported model as decided, so a model that
 * appears later is recognised as new.
 */
export function togglePick(
  models: readonly CatalogModel[],
  picks: ModelPicks,
  modelId: string,
): ModelPicks {
  const shownModels = toggleShownModel(checkedModels(models, picks), modelId);
  const decided = new Set([...(picks.uncheckedModels ?? []), ...models.map((model) => model.id)]);
  return { shownModels, uncheckedModels: [...decided].filter((id) => !shownModels.includes(id)) };
}

/** Checking a model adds it after the ones already picked; unchecking removes it. */
export function toggleShownModel(shownModels: readonly string[], modelId: string): string[] {
  return shownModels.includes(modelId)
    ? shownModels.filter((id) => id !== modelId)
    : [...shownModels, modelId];
}

/** Picked models first, in the order the user picked them, then the rest in catalog order. */
export function arrangeShownFirst<T extends IdentifiedModel>(
  models: readonly T[],
  shownModels: readonly string[],
): T[] {
  const modelsById = new Map(models.map((model) => [model.id, model]));
  const shown = shownModels.flatMap((id) => {
    const model = modelsById.get(id);
    return model ? [model] : [];
  });
  const shownIds = new Set(shown.map((model) => model.id));
  return [...shown, ...models.filter((model) => !shownIds.has(model.id))];
}

/** Picked models the catalog still reports; a removed model no longer counts as shown. */
export function countShownModels(
  models: readonly IdentifiedModel[],
  shownModels: readonly string[],
): number {
  const ids = new Set(models.map((model) => model.id));
  return shownModels.filter((id) => ids.has(id)).length;
}
