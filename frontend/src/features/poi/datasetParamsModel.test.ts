// The pure half of the POI dataset params form: source <-> implementation,
// and a plugin source's own keys being cleared on a switch to another
// source (the backend 422s a dataset carrying another source's params).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { implementationFor, paramsForSource, poiSourceOf, sourceChoices, sourceToSwitchTo } from "./datasetParamsModel";
import { registerPoiSource, resetPoiSources } from "./sources";

beforeAll(() => registerPoiSource({ id: "fake", label: "Fake", paramKeys: ["a", "b"] }));
afterAll(resetPoiSources);

describe("source <-> implementation", () => {
  test("null and 'overpass' are OSM; a plugin id is itself", () => {
    expect(poiSourceOf(null)).toBe("overpass");
    expect(poiSourceOf("overpass")).toBe("overpass");
    expect(poiSourceOf("fake")).toBe("fake");
  });

  test("overpass is stored as null so OSM datasets round-trip unchanged", () => {
    expect(implementationFor("overpass")).toBeNull();
    expect(implementationFor("fake")).toBe("fake");
  });
});

describe("paramsForSource", () => {
  const draft = { a: 1, b: true, other: 1 };

  test("switching to overpass clears every key a plugin source owns, keeps the rest", () => {
    expect(paramsForSource(draft, "overpass")).toEqual({ other: 1 });
  });

  test("switching to the source keeps the draft as is", () => {
    expect(paramsForSource(draft, "fake")).toEqual(draft);
  });

  test("never mutates the input", () => {
    const input = { ...draft };
    paramsForSource(input, "overpass");
    expect(input).toEqual(draft);
  });
});

describe("sourceChoices", () => {
  const others = ["mivport"];
  test("OSM is not offered while its imports are off", () => {
    expect(sourceChoices("overpass", { isNew: true, osmImports: false, others })).toEqual(["mivport"]);
    expect(sourceChoices("mivport", { isNew: false, osmImports: false, others })).toEqual(["mivport"]);
  });
  test("OSM is offered while imports are on, and kept for a saved OSM dataset", () => {
    expect(sourceChoices("mivport", { isNew: true, osmImports: true, others })).toEqual(["overpass", "mivport"]);
    expect(sourceChoices("overpass", { isNew: false, osmImports: false, others })).toEqual(["overpass", "mivport"]);
  });
});

describe("sourceToSwitchTo (OSM POI imports switch)", () => {
  const others = ["mivport"];
  test("a new OSM draft moves to the first other source while imports are off", () => {
    expect(sourceToSwitchTo("overpass", { isNew: true, osmImports: false, others })).toBe("mivport");
  });
  test("a saved OSM dataset is never switched", () => {
    expect(sourceToSwitchTo("overpass", { isNew: false, osmImports: false, others })).toBeUndefined();
  });
  test("nothing moves while imports are on, or off OSM, or with no other source", () => {
    expect(sourceToSwitchTo("overpass", { isNew: true, osmImports: true, others })).toBeUndefined();
    expect(sourceToSwitchTo("mivport", { isNew: true, osmImports: false, others })).toBeUndefined();
    expect(sourceToSwitchTo("overpass", { isNew: true, osmImports: false, others: [] })).toBeUndefined();
  });
});
