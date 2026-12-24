interface CatalogModel {
  id: string;
  isSelectable?: boolean;
}

/**
 * The models a picker shows first: the user's picks in their order, then models that appeared after
 * the user last chose. Empty means the user has not chosen, or unchecked every model.
 */
export function resolveShownModels(input: {
  models: readonly CatalogModel[];
  shownModels: readonly string[] | undefined;
  uncheckedModels: readonly string[] | undefined;
}): string[] {
  const picked = [...new Set(input.shownModels)];
  // Lists saved before unchecked models were recorded cannot tell a new model from an unchecked one.
  if (!input.uncheckedModels) return picked;
  if (picked.length === 0 && input.uncheckedModels.length === 0) return [];
  const known = new Set([...picked, ...input.uncheckedModels]);
  const added = input.models.filter(
    (model) => model.isSelectable !== false && !known.has(model.id),
  );
  return [...picked, ...added.map((model) => model.id)];
}
