/**
 * Putting the live map's layers in the fixed order.
 *
 *  (a) encGroupLayerIds: the metadata bucket, in stack order.
 *  (b) applyMapLayerOrder: the band is moved BELOW the anchor and own-ship is
 *      never touched — you never lose your own boat.
 */

import { describe, expect, test } from "bun:test";
import type { Map as MLMap } from "maplibre-gl";
import { ENC_GROUP_META } from "../style/encGroups";
import { applyMapLayerOrder, encGroupLayerIds } from "./mapLayerOrder";

/** A Map double that models getStyle().layers + moveLayer(id, beforeId) as a real
 * array reorder, so the final stack can be asserted. */
class FakeMap {
  layers: { id: string; metadata?: Record<string, unknown> }[];
  constructor(layers: { id: string; metadata?: Record<string, unknown> }[]) {
    this.layers = layers;
  }
  getStyle() {
    return { layers: this.layers };
  }
  getLayer(id: string) {
    return this.layers.find((l) => l.id === id);
  }
  moveLayer(id: string, beforeId?: string) {
    const i = this.layers.findIndex((l) => l.id === id);
    if (i < 0) return;
    const [layer] = this.layers.splice(i, 1);
    if (beforeId == null) {
      this.layers.push(layer!); // to the top
      return;
    }
    const b = this.layers.findIndex((l) => l.id === beforeId);
    this.layers.splice(b < 0 ? this.layers.length : b, 0, layer!);
  }
  ids() {
    return this.layers.map((l) => l.id);
  }
}

describe("(a) encGroupLayerIds", () => {
  test("buckets the chart layers by their group metadata, in stack order", () => {
    const map = new FakeMap([
      { id: "world-earth" },
      { id: "chart-a-depare", metadata: { [ENC_GROUP_META]: "fills" } },
      { id: "chart-a-lndare", metadata: { [ENC_GROUP_META]: "fills" } },
      { id: "chart-a-soundg", metadata: { [ENC_GROUP_META]: "soundings" } },
      { id: "chart-a-aton", metadata: { [ENC_GROUP_META]: "aids" } },
    ]);
    expect(encGroupLayerIds(map as unknown as MLMap, "fills")).toEqual([
      "chart-a-depare",
      "chart-a-lndare",
    ]);
    expect(encGroupLayerIds(map as unknown as MLMap, "soundings")).toEqual(["chart-a-soundg"]);
  });
});

describe("(b) applyMapLayerOrder — the band goes below the anchor, own-ship stays top", () => {
  // Bottom → top: the basemap, the chart groups (fills, soundings, aids), satellite wash,
  // then the fixed safety overlays (ais, own-ship). Own-ship is the top of stack.
  const build = () =>
    new FakeMap([
      { id: "world-earth" },
      { id: "chart-a-depare", metadata: { [ENC_GROUP_META]: "fills" } },
      { id: "chart-a-soundg", metadata: { [ENC_GROUP_META]: "soundings" } },
      { id: "chart-a-aton", metadata: { [ENC_GROUP_META]: "aids" } },
      { id: "satellite" },
      { id: "ais-target" },
      { id: "own-ship" },
    ]);

  // Resolve an id to its live layer ids (ENC via metadata, wash literal).
  const resolve = (map: FakeMap) => (id: string) =>
    id.startsWith("enc:")
      ? encGroupLayerIds(map as unknown as MLMap, id.slice(4) as never)
      : id === "satellite"
        ? ["satellite"]
        : [];

  test("reorders the band beneath the anchor (ais-target), never above it", () => {
    const map = build();
    // Order: soundings on top of the band, then satellite, aids, fills.
    const order = ["enc:fills", "enc:aids", "satellite", "enc:soundings"];
    applyMapLayerOrder(map as unknown as MLMap, order, resolve(map), "ais-target");
    const ids = map.ids();
    // Every band layer sits below the anchor; ais + own-ship stay on top, own-ship
    // topmost — you never lose your own boat.
    expect(ids[ids.length - 1]).toBe("own-ship");
    expect(ids[ids.length - 2]).toBe("ais-target");
    // Band order preserved beneath the anchor, in the requested sequence.
    expect(ids.filter((id) => id !== "world-earth" && id !== "ais-target" && id !== "own-ship")).toEqual([
      "chart-a-depare", // enc:fills (bottom of band)
      "chart-a-aton", // enc:aids
      "satellite",
      "chart-a-soundg", // enc:soundings (top of band, just under the anchor)
    ]);
  });

  test("own-ship is never in the band and never moves", () => {
    const map = build();
    const before = map.getLayer("own-ship");
    applyMapLayerOrder(
      map as unknown as MLMap,
      ["enc:soundings", "enc:fills", "enc:aids", "satellite"],
      resolve(map),
      "ais-target",
    );
    // own-ship still present, still topmost.
    expect(map.ids()[map.ids().length - 1]).toBe("own-ship");
    expect(map.getLayer("own-ship")).toBe(before!);
  });
});
