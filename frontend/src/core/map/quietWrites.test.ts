import { describe, expect, test } from "bun:test";
import { installQuietWrites } from "./quietWrites";

const EMPTY = { type: "FeatureCollection", features: [] };
const ONE = {
  type: "FeatureCollection",
  features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [1, 2] } }],
};

function fakeMap() {
  const sources = new Map<string, any>();
  const paint = new Map<string, unknown>([["a/line-color", "red"]]);
  const log: string[] = [];
  const map = {
    addSource(id: string, _spec: unknown) {
      sources.set(id, {
        setData: () => log.push(`data ${id}`),
        updateData: () => log.push(`update ${id}`),
      });
      return map;
    },
    getSource: (id: string) => sources.get(id),
    getLayer: (id: string) => (id === "a" ? {} : undefined),
    getPaintProperty: (l: string, n: string) => paint.get(`${l}/${n}`),
    getLayoutProperty: (l: string, n: string) => paint.get(`${l}/${n}`),
    setPaintProperty(l: string, n: string, v: unknown) {
      log.push(`paint ${l}`);
      paint.set(`${l}/${n}`, v);
      return map;
    },
    setLayoutProperty(l: string, n: string, v: unknown) {
      log.push(`layout ${l}`);
      paint.set(`${l}/${n}`, v);
      return map;
    },
  };
  installQuietWrites(map as never);
  return { map: map as any, log };
}

describe("installQuietWrites", () => {
  test("emptying an empty source is skipped; everything else goes through", () => {
    const { map, log } = fakeMap();
    map.addSource("mob", { type: "geojson", data: EMPTY });
    const s = map.getSource("mob");
    s.setData(EMPTY);
    expect(log).toEqual([]);
    s.setData(ONE);
    s.setData(ONE); // may have been changed in place: not ours to judge
    s.setData(EMPTY);
    s.setData({ ...EMPTY });
    expect(log).toEqual(["data mob", "data mob", "data mob"]);
  });

  test("a source put back after a style reload starts from its own data", () => {
    const { map, log } = fakeMap();
    map.addSource("mob", { type: "geojson", data: EMPTY });
    map.getSource("mob").setData(ONE);
    map.addSource("mob", { type: "geojson", data: ONE });
    map.getSource("mob").setData(EMPTY);
    expect(log).toEqual(["data mob", "data mob"]);
  });

  test("updateData makes the next emptying count", () => {
    const { map, log } = fakeMap();
    map.addSource("x", { type: "geojson", data: EMPTY });
    map.getSource("x").updateData({});
    map.getSource("x").setData(EMPTY);
    expect(log).toEqual(["update x", "data x"]);
  });

  test("a paint or layout value a layer already has is not written again", () => {
    const { map, log } = fakeMap();
    map.setPaintProperty("a", "line-color", "red");
    expect(log).toEqual([]);
    map.setPaintProperty("a", "line-color", ["get", "c"]);
    map.setPaintProperty("a", "line-color", ["get", "c"]);
    map.setLayoutProperty("a", "visibility", "none");
    map.setLayoutProperty("a", "visibility", "none");
    map.setPaintProperty("a", "line-color", undefined);
    expect(log).toEqual(["paint a", "layout a", "paint a"]);
  });

  test("a missing layer is left to MapLibre to complain about", () => {
    const { map, log } = fakeMap();
    map.setPaintProperty("gone", "line-color", "red");
    expect(log).toEqual(["paint gone"]);
  });
});
