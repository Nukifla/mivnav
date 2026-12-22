import { describe, expect, test } from "bun:test";
import { bootChrome } from "../chrome/boot";
import { applyArrangement, arrangementFromChrome, DEFAULT_CHROME, removeWidget, type ChromeConfig } from "../chrome/config";
import { createRegistry, defineFeature, type Instrument } from "../chrome/registry";
import * as S from "./config";

const inst = (id: string, over: Partial<Instrument> = {}): Instrument => ({
  id, short: id, label: id, maxUrgency: "none", read: () => ({ value: "1" }), ...over,
});
const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
const reg = createRegistry([
  defineFeature({
    id: "core",
    instruments: [...names.map((n) => inst(n)), inst("wide", { needsRoom: "board" })],
    dashboard: [
      { id: "one", label: "One", instruments: ["a", "b"] },
      { id: "two", label: "Two", instruments: ["b", "h"] },
    ],
  }),
]);
const fresh = (over: Partial<ChromeConfig> = {}) => bootChrome({ ...DEFAULT_CHROME, ...over }, reg);
const tab = (c: ChromeConfig, id: string) => c.dashboard.tabs.find((t) => t.id === id)!.order;

describe("seeding from the rail", () => {
  test("first seven shown tiles are the shelf; the rest land on a page if on none", () => {
    const c = fresh();
    expect(c.shell!.shelf).toEqual(names.slice(0, 7));
    expect(tab(c, "one")).toEqual(["a", "b", "i"]); // h is already on page two
    expect(c.shell!.shelf).not.toContain("wide");
  });
  test("values with a drawing start with room for it", () => {
    const wind = createRegistry([
      defineFeature({
        id: "w",
        instruments: [inst("wind.app"), inst("a")],
        dashboard: [{ id: "env", label: "Wind", instruments: ["wind.app", "a"] }],
      }),
    ]);
    const c = bootChrome({ ...DEFAULT_CHROME }, wind);
    expect(S.sizeOf(c, "env", "wind.app")).toBe("L");
    expect(S.sizeOf(c, "env", "a")).toBe("S");
  });
  test("a tile turned off stays off", () => {
    expect(fresh({ enabled: { a: false } }).shell!.shelf).toEqual(["b", "c", "d", "e", "f", "g", "h"]);
  });
  test("a user widget on the rail is kept", () => {
    const c = fresh({
      bands: { rail: { order: ["sk:1", "gone"] }, top: { order: [] } },
      dashboard: { tabs: [], widgets: { "sk:1": { kind: "sk", spec: { path: "x" } } } },
    });
    expect(c.shell!.shelf[0]).toBe("sk:1");
    expect(c.shell!.shelf).not.toContain("gone");
  });
  test("runs once: an emptied shelf stays empty over a restart", () => {
    let c = fresh();
    for (const id of names) c = S.removeFromRow(c, "shelf", id);
    expect(bootChrome(JSON.parse(JSON.stringify(c)), reg).shell!.shelf).toEqual([]);
  });
});

test("normalize repairs junk", () => {
  expect(S.normalizeShell("x")).toBeUndefined();
  expect(
    S.normalizeShell({ on: 1, shelf: ["a", "a", 3, ...names], strip: null, sizes: { t: { a: "M", b: "S", c: "XL" }, u: 4 } }),
  ).toEqual({ on: true, shelf: names.slice(0, 7), strip: [], sizes: { t: { a: "M" } } });
});

describe("rows", () => {
  test("the shelf stops at seven", () => {
    const c = fresh();
    expect(S.rowFull(c, "shelf")).toBe(true);
    expect(S.addToRow(c, "shelf", "h")).toBe(c);
    expect(S.addToRow(S.removeFromRow(c, "shelf", "a"), "shelf", "h", 0).shell!.shelf[0]).toBe("h");
  });
  test("adding shows a value that was turned off", () => {
    const c = S.addToRow(fresh({ enabled: { a: false, b: false } }), "strip", "a");
    expect(c.enabled).toEqual({ b: false });
  });
  test("moves in front of a neighbour, or last", () => {
    const c = fresh();
    expect(S.moveInRow(c, "shelf", "c", "a").shell!.shelf.slice(0, 3)).toEqual(["c", "a", "b"]);
    expect(S.moveInRow(c, "shelf", "a", null).shell!.shelf.at(-1)).toBe("a");
    expect(S.moveInRow(c, "shelf", "zz", null)).toBe(c);
  });
});

describe("cards", () => {
  test("size is stored sparsely", () => {
    const c = S.setSize(fresh(), "one", "a", "L");
    expect(S.sizeOf(c, "one", "a")).toBe("L");
    expect(S.setSize(c, "one", "a", "S").shell!.sizes).toEqual({});
  });
  test("removing a card forgets its size", () => {
    const c = S.removeCard(S.setSize(fresh(), "one", "a", "L"), "one", "a");
    expect(tab(c, "one")).toEqual(["b", "i"]);
    expect(c.shell!.sizes).toEqual({});
  });
  test("moving to another page keeps the size", () => {
    const c = S.moveCardToTab(S.setSize(fresh(), "one", "a", "M"), "a", "one", "two");
    expect(tab(c, "one")).toEqual(["b", "i"]);
    expect(tab(c, "two")).toEqual(["b", "h", "a"]);
    expect(c.shell!.sizes).toEqual({ two: { a: "M" } });
  });
});

describe("saved layouts", () => {
  test("carry shelf and sizes, never which dashboard is in use", () => {
    const saved = arrangementFromChrome(S.setSize(S.removeFromRow(fresh(), "shelf", "a"), "one", "b", "M"));
    expect("on" in saved.shell!).toBe(false);
    const c = applyArrangement(S.setShellOn(fresh(), false), JSON.parse(JSON.stringify(saved)), reg);
    expect(c.shell).toEqual({ on: false, ...saved.shell! });
  });
  test("one from before the shell gets its shelf from its own rail", () => {
    const c = applyArrangement(fresh(), { bands: { rail: { order: ["c", "a"] }, top: { order: [] } } }, reg);
    expect(c.shell!.shelf.slice(0, 2)).toEqual(["c", "a"]);
  });
});

test("a deleted value is gone from the rows and the sizes", () => {
  let c = fresh({ dashboard: { tabs: [{ id: "one", label: "One", order: ["sk:1", "a"] }], widgets: { "sk:1": { kind: "sk", spec: { path: "x" } } } } });
  c = S.setSize(S.setSize(c, "one", "sk:1", "L"), "one", "a", "M");
  c = { ...c, shell: { ...c.shell!, shelf: ["sk:1", "a"], strip: ["b", "sk:1"] } };
  expect(removeWidget(c, "sk:1").shell).toMatchObject({ shelf: ["a"], strip: ["b"], sizes: { one: { a: "M" } } });
});

test("a value hidden on this screen does not slide in when another is taken off", () => {
  const c = { ...DEFAULT_CHROME, shell: { on: true, shelf: ["a", "b", "c"], strip: [], sizes: {} } };
  expect(S.removeFromRow(S.trimShelf(c, ["c"]), "shelf", "a").shell?.shelf).toEqual(["b"]);
  expect(S.trimShelf(c, [])).toBe(c);
});
