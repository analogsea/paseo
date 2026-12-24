import { describe, expect, it } from "vitest";
import {
  arrangeShownFirst,
  checkedModels,
  countShownModels,
  NO_MODEL_PICKS,
  picksForHost,
  togglePick,
  toggleShownModel,
} from "./shown-models";

const models = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];

describe("toggleShownModel", () => {
  it("adds a model after the ones already picked, in the order the user checks them", () => {
    expect(toggleShownModel(["c"], "a")).toEqual(["c", "a"]);
  });

  it("removes a picked model and keeps the rest in order", () => {
    expect(toggleShownModel(["c", "a", "d"], "a")).toEqual(["c", "d"]);
  });
});

describe("arrangeShownFirst", () => {
  it("lists picked models first in picked order, then the rest in catalog order", () => {
    expect(arrangeShownFirst(models, ["d", "b"]).map((model) => model.id)).toEqual([
      "d",
      "b",
      "a",
      "c",
    ]);
  });

  it("skips picked models the catalog no longer has", () => {
    expect(arrangeShownFirst(models, ["gone", "c"]).map((model) => model.id)).toEqual([
      "c",
      "a",
      "b",
      "d",
    ]);
  });
});

describe("countShownModels", () => {
  it("counts only picked models the catalog still has", () => {
    expect(countShownModels(models, ["gone", "c", "a"])).toBe(2);
  });
});

describe("model picks", () => {
  const catalog = [{ id: "a" }, { id: "b" }, { id: "old", legacy: true }];

  it("starts with every current model checked and older releases unchecked", () => {
    expect(checkedModels(catalog, NO_MODEL_PICKS)).toEqual(["a", "b"]);
    expect(checkedModels([{ id: "old", legacy: true }], NO_MODEL_PICKS)).toEqual(["old"]);
  });

  it("checks a model that appears after the user chose, and keeps unchecked ones unchecked", () => {
    const picks = togglePick(catalog, NO_MODEL_PICKS, "b");
    expect(picks).toEqual({ shownModels: ["a"], uncheckedModels: ["b", "old"] });
    expect(checkedModels([...catalog, { id: "new" }], picks)).toEqual(["a", "new"]);
  });

  it("remembers an unchecked model while the provider does not report it", () => {
    const picks = togglePick(catalog, NO_MODEL_PICKS, "b");
    const later = togglePick([{ id: "a" }, { id: "c" }], picks, "c");
    expect(checkedModels(catalog, later)).toEqual(["a"]);
  });

  it("keeps a list saved without unchecked models as it was", () => {
    expect(checkedModels(catalog, { shownModels: ["b"] })).toEqual(["b"]);
  });

  it("keeps every model unchecked after the last one is, and still checks a new one", () => {
    const picks = togglePick(catalog, togglePick(catalog, NO_MODEL_PICKS, "b"), "a");
    expect(checkedModels(catalog, picks)).toEqual([]);
    expect(checkedModels([...catalog, { id: "new" }], picks)).toEqual(["new"]);
    expect(checkedModels(catalog, togglePick(catalog, picks, "b"))).toEqual(["b"]);
  });

  it("matches an older host, which folds a new model until it is checked", () => {
    const echoed = togglePick(catalog, NO_MODEL_PICKS, "b");
    const grown = [...catalog, { id: "new" }];
    expect(checkedModels(grown, picksForHost(echoed, false))).toEqual(["a"]);
    expect(checkedModels(grown, picksForHost(echoed, true))).toEqual(["a", "new"]);
  });

  it("keeps a model unchecked when the only checked one leaves the catalog", () => {
    const picks = togglePick(catalog, NO_MODEL_PICKS, "b");
    expect(checkedModels([{ id: "b" }], picks)).toEqual(["a"]);
  });
});
