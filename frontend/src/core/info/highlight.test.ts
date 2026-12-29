/**
 * The selection highlight: which features it selects, and when the layers
 * exist. Driven against a HighlightMap-shaped double: no WebGL, no DOM, no
 * mock.module. How it looks and whether it spans a tile seam needs a browser.
 * Needs `--conditions=browser` (the `test` script): solid-js's `node` export
 * never runs createEffect, so every reactive assertion here would pass
 * vacuously.
 */

import { describe, expect, test } from "bun:test";
import type { LayerSpecification } from "maplibre-gl";
import { createComputed, createRoot, createSignal } from "solid-js";
import { chartHitPayload, type ChartHitPayload } from "./chartProvider";
import {
  createInfoHighlight,
  FILL_OPACITY,
  highlightFilter,
  HIGHLIGHT_FILL_LAYER_ID,
  HIGHLIGHT_GLOW_LAYER_ID,
  HIGHLIGHT_LINE_LAYER_ID,
  highlightMagenta,
  highlightTarget,
} from "./highlight";
import { paletteColors, PALETTES, type Palette } from "../style/colors";
import { createInfoState } from "./state";
import type { InfoHit } from "./types";

function chartHit(id: string, payload: Partial<ChartHitPayload> = {}): InfoHit {
  return {
    providerId: "chart",
    id,
    priority: "area",
    precision: "area",
    title: "Depth area",
    payload: {
      sourceLayer: "DEPARE",
      source: "chart-DK",
      props: { drval1: 3, drval2: 6 },
      danger: false,
      rcid: 838,
      ...payload,
    } satisfies ChartHitPayload,
  };
}

const vesselHit: InfoHit = {
  providerId: "vessel",
  id: "mmsi:1",
  priority: "traffic",
  precision: "point",
  title: "Nordkap",
  lngLat: { lng: 12, lat: 55 },
};

class FakeMap {
  layers = new Map<string, LayerSpecification>();
  sources = new Set<string>(["chart-DK"]);
  /** No style object at all (before the first setStyle, after map.remove()):
   * MapLibre's layer/source calls dereference `this.style` and throw. */
  hasStyle = true;
  /**
   * Style.loaded() is false while any source has tiles in flight, and for the
   * frame after any layer change; the style is usable throughout.
   */
  tilesLoading = false;
  private handlers: (() => void)[] = [];

  private style() {
    if (!this.hasStyle) throw new TypeError("undefined is not an object (evaluating 'this.style')");
  }
  getLayer(id: string) {
    this.style();
    return this.layers.get(id);
  }
  getSource(id: string) {
    this.style();
    return this.sources.has(id) ? {} : undefined;
  }
  addLayer(layer: LayerSpecification) {
    this.style();
    this.layers.set(layer.id, layer);
  }
  removeLayer(id: string) {
    this.style();
    this.layers.delete(id);
  }
  isStyleLoaded(): boolean | void {
    if (!this.hasStyle) return;
    return !this.tilesLoading;
  }
  on(_type: "style.load", fn: () => void) {
    this.handlers.push(fn);
  }
  off(_type: "style.load", fn: () => void) {
    this.handlers = this.handlers.filter((h) => h !== fn);
  }

  /**
   * What setStyle(diff) does to a layer the generated style doesn't have:
   * removes it, then fires 'style.load' synchronously, as MapLibre does from
   * inside Style.setState.
   */
  reStyle() {
    this.layers.clear();
    for (const fn of [...this.handlers]) fn();
  }
  get ids() {
    return [...this.layers.keys()];
  }
}

function withHighlight(
  body: (ctx: {
    state: ReturnType<typeof createInfoState>;
    map: FakeMap;
    setPalette: (p: Palette) => void;
  }) => void,
) {
  const state = createInfoState();
  const map = new FakeMap();
  const [palette, setPalette] = createSignal<Palette>("modern-paper-2");
  // The body runs outside the root: Solid flushes the effects a root creates
  // when the root's body returns, so a body inside it would finish before the
  // install effect had run once. Out here every signal write flushes on its
  // own, as in the app.
  const dispose = createRoot((dispose) => {
    createInfoHighlight({ state, map, palette });
    return dispose;
  });
  try {
    body({ state, map, setPalette });
  } finally {
    dispose();
  }
}

describe("highlightFilter — which features are *this* object", () => {
  test("the RCID and the attributes, together", () => {
    const filter = highlightFilter(chartHitPayload(chartHit("a"))!);
    expect(filter).toEqual([
      "all",
      ["==", ["id"], 838],
      ["==", ["get", "drval1"], 3],
      ["==", ["get", "drval2"], 6],
    ]);
  });

  test("the attributes are kept as a backstop to the namespaced id", () => {
    // chartcore namespaces the id per cell ((cell_namespace << 32) | rcid,
    // mvt::cell_namespace), so an object is unique within a merged tile. The
    // attributes stay in the filter because the 21-bit namespace is a hash with
    // a small collision chance.
    const filter = highlightFilter(chartHitPayload(chartHit("a"))!) as unknown[];
    expect(filter.filter((t) => Array.isArray(t) && t[0] === "==")).toHaveLength(3);
  });

  test("no id and no attributes is no predicate, not a predicate matching everything", () => {
    // `_nodata`, the synthetic coverage-gap polygon with no S-57 object behind
    // it. A filter of ["all"] is true, which would halo every gap on the chart.
    expect(
      highlightFilter({ sourceLayer: "_nodata", source: "chart-DK", props: {}, danger: false }),
    ).toBeUndefined();
  });

  test("attributes alone still select, for a feature the tiler gave no id", () => {
    const filter = highlightFilter(chartHitPayload(chartHit("a", { rcid: undefined }))!);
    expect(filter).toEqual(["all", ["==", ["get", "drval1"], 3], ["==", ["get", "drval2"], 6]]);
  });

  test("many same-attribute objects under one tap: the id is the disambiguator", () => {
    // A marina's pontoon SLCONS lines share attributes (`catgeo: 2`, or
    // `CATSLC: 3, catgeo: 2`), so an attribute-only filter would light every
    // one of them. The namespaced id keys the filter on the tapped object.
    const filter = highlightFilter(
      chartHitPayload(
        chartHit("a", { sourceLayer: "SLCONS", rcid: 8050405095244067, props: { CATSLC: 3, catgeo: 2 } }),
      )!,
    );
    expect(filter).toEqual([
      "all",
      ["==", ["id"], 8050405095244067],
      ["==", ["get", "CATSLC"], 3],
      ["==", ["get", "catgeo"], 2],
    ]);
  });
});

describe("highlightFilter — reaching a sibling copy across a cell seam", () => {
  // An object spanning two adjoining S-57 cells has one copy per cell under
  // unrelated namespaced ids. A rich attribute set (as a RESARE carries:
  // CATREA, RESTRN, sym/lc/bcol/bwid/dpri, see
  // chartcore/src/derive/restricted.rs) can bridge that seam, so with enough
  // attributes the filter also matches on them alone. `scamin` is excluded: it
  // differs per cell for the same object.

  const richProps = {
    CATREA: 1,
    RESTRN: 7,
    sym: "no-entry",
    lc: "RESARE51",
    bcol: "CHMGF",
    bwid: 2,
    dpri: 6,
    scamin: 21999,
  };

  function evalFilter(filter: unknown, feature: { id?: number; properties: Record<string, unknown> }): boolean {
    const [op, ...rest] = filter as [string, ...unknown[]];
    if (op === "all") return rest.every((t) => evalFilter(t, feature));
    if (op === "any") return rest.some((t) => evalFilter(t, feature));
    if (op === "==") {
      const [lhs, rhs] = rest as [unknown[], unknown];
      const [kind, key] = lhs as [string, string | undefined];
      const actual = kind === "id" ? feature.id : feature.properties[key!];
      return actual === rhs;
    }
    throw new Error(`unhandled op ${op}`);
  }

  test("rich attributes (>=3, minus scamin) widen the filter to an id-or-attrs OR", () => {
    const filter = highlightFilter(
      chartHitPayload(chartHit("a", { sourceLayer: "RESARE", rcid: 111, props: richProps }))!,
    );
    expect(filter).toEqual([
      "any",
      [
        "all",
        ["==", ["id"], 111],
        ["==", ["get", "CATREA"], 1],
        ["==", ["get", "RESTRN"], 7],
        ["==", ["get", "sym"], "no-entry"],
        ["==", ["get", "lc"], "RESARE51"],
        ["==", ["get", "bcol"], "CHMGF"],
        ["==", ["get", "bwid"], 2],
        ["==", ["get", "dpri"], 6],
      ],
      [
        "all",
        ["==", ["get", "CATREA"], 1],
        ["==", ["get", "RESTRN"], 7],
        ["==", ["get", "sym"], "no-entry"],
        ["==", ["get", "lc"], "RESARE51"],
        ["==", ["get", "bcol"], "CHMGF"],
        ["==", ["get", "bwid"], 2],
        ["==", ["get", "dpri"], 6],
      ],
    ]);
  });

  test("that widened filter lights the tapped copy and the neighbouring cell's copy", () => {
    const filter = highlightFilter(
      chartHitPayload(chartHit("a", { sourceLayer: "RESARE", rcid: 111, props: richProps }))!,
    )!;
    const tapped = { id: 111, properties: richProps };
    // Adjoining cell's copy: unrelated namespaced id and its own scamin;
    // everything that describes the charted object agrees.
    const sibling = { id: 8_050_405_095_244_067, properties: { ...richProps, scamin: 17999 } };
    // An unrelated RESARE that shares the class but not the attributes must not
    // light up.
    const unrelated = { id: 222, properties: { ...richProps, CATREA: 27 } };
    expect(evalFilter(filter, tapped)).toBe(true);
    expect(evalFilter(filter, sibling)).toBe(true);
    expect(evalFilter(filter, unrelated)).toBe(false);
  });

  test("thin attributes (below the bar) stay id-anchored — no map-wide widening", () => {
    // A plain DEPARE's two depth values recur constantly across a chart, so the
    // default two-attribute fixture must not gain an OR-branch: it would
    // highlight every same-band depth area in view.
    const filter = highlightFilter(chartHitPayload(chartHit("a"))!);
    expect(filter).toEqual([
      "all",
      ["==", ["id"], 838],
      ["==", ["get", "drval1"], 3],
      ["==", ["get", "drval2"], 6],
    ]);
  });
});

describe("highlightTarget", () => {
  test("a chart hit names its source and its class", () => {
    expect(highlightTarget(chartHit("a"))).toMatchObject({
      source: "chart-DK",
      sourceLayer: "DEPARE",
    });
  });

  test("a hit that is not the chart provider's has nothing to outline", () => {
    // Routed on providerId: a vessel is a point with no extent and no chart
    // source, and it is already marked.
    expect(highlightTarget(vesselHit)).toBeUndefined();
    expect(highlightTarget(undefined)).toBeUndefined();
  });

  test("a merged Depth hit outlines the primary band, ignoring its components", () => {
    // The composite Depth hit's payload is the primary area's, plus a
    // `components` array (the folded-in contours). ./highlight.ts reads only
    // the primary, so the wash and glow trace the DEPARE polygon, not the
    // contour lines.
    const merged = chartHit("depth", {
      components: [
        { sourceLayer: "DEPCNT", source: "chart-DK", props: { VALDCO: 6 }, danger: false, rcid: 20 },
      ],
    });
    expect(highlightTarget(merged)).toMatchObject({ source: "chart-DK", sourceLayer: "DEPARE" });
    // The filter keys on the primary band's id + attrs; no contour term leaks
    // in.
    const filter = highlightFilter(chartHitPayload(merged)!) as unknown[];
    expect(filter).toContainEqual(["==", ["id"], 838]);
    expect(JSON.stringify(filter)).not.toContain("VALDCO");
  });
});

describe("createInfoHighlight — the layers track the selection", () => {
  test("nothing is installed until something is selected", () => {
    withHighlight(({ map }) => {
      expect(map.ids).toEqual([]);
    });
  });

  test("selecting a chart object installs the wash, then the glow, then the line", () => {
    // The wash is at the bottom so the outline's white halo reads over it, and
    // every layer selects the same one object off the same source.
    withHighlight(({ state, map }) => {
      state.show([chartHit("depare")]);
      expect(map.ids).toEqual([
        HIGHLIGHT_FILL_LAYER_ID,
        HIGHLIGHT_GLOW_LAYER_ID,
        HIGHLIGHT_LINE_LAYER_ID,
      ]);
      for (const id of map.ids) {
        expect(map.getLayer(id)).toMatchObject({ source: "chart-DK", "source-layer": "DEPARE" });
      }
      expect(map.getLayer(HIGHLIGHT_FILL_LAYER_ID)!.type).toBe("fill");
      expect(map.getLayer(HIGHLIGHT_GLOW_LAYER_ID)!.type).toBe("line");
      expect(map.getLayer(HIGHLIGHT_LINE_LAYER_ID)!.type).toBe("line");
    });
  });

  test("the wash is a tint, not a cover, and has no crisp edge of its own", () => {
    // The fill must not look like a charted fact: neither opaque enough to
    // replace the depth shade (see highlightFill.test.ts) nor wearing
    // MapLibre's 1 px `fill-outline-color` hairline, which looks like a magenta
    // chart limit.
    withHighlight(({ state, map }) => {
      state.show([chartHit("depare")]);
      const fill = map.getLayer(HIGHLIGHT_FILL_LAYER_ID) as any;
      expect(fill.paint["fill-color"]).toBe(highlightMagenta("modern-paper-2"));
      expect(fill.paint["fill-opacity"]).toBe(FILL_OPACITY);
      expect(fill.paint["fill-opacity"]).toBeLessThan(0.25);
      expect(fill.paint["fill-outline-color"]).toBe("rgba(0,0,0,0)");
    });
  });

  test("the wash and the outline pick out the same object", () => {
    // The glow and the outline share the exact selection filter; the wash is
    // that selection ANDed with the polygon gate (so a line is never
    // earcut-filled, see the marina-basin test below), and nothing more.
    withHighlight(({ state, map }) => {
      state.show([chartHit("depare")]);
      const sel = (map.getLayer(HIGHLIGHT_LINE_LAYER_ID) as any).filter;
      expect((map.getLayer(HIGHLIGHT_GLOW_LAYER_ID) as any).filter).toEqual(sel);
      expect((map.getLayer(HIGHLIGHT_FILL_LAYER_ID) as any).filter).toEqual([
        "all",
        ["==", ["geometry-type"], "Polygon"],
        sel,
      ]);
    });
  });

  test("the wash is gated to area geometry", () => {
    // An SLCONS run of pontoon fingers is charted as one multi-part line.
    // MapLibre's fill bucket would earcut-triangulate its vertices into a blob
    // over the whole basin, so the fill layer's filter carries `geometry-type
    // == Polygon`. The glow and outline carry no such gate and still trace the
    // line.
    withHighlight(({ state, map }) => {
      state.show([
        chartHit("slcons", { sourceLayer: "SLCONS", rcid: 8050405095244067, props: { catgeo: 2 } }),
      ]);
      expect(map.ids).toEqual([
        HIGHLIGHT_FILL_LAYER_ID,
        HIGHLIGHT_GLOW_LAYER_ID,
        HIGHLIGHT_LINE_LAYER_ID,
      ]);
      const fill = (map.getLayer(HIGHLIGHT_FILL_LAYER_ID) as any).filter;
      expect(fill[0]).toBe("all");
      expect(fill).toContainEqual(["==", ["geometry-type"], "Polygon"]);
      for (const id of [HIGHLIGHT_GLOW_LAYER_ID, HIGHLIGHT_LINE_LAYER_ID]) {
        expect(JSON.stringify((map.getLayer(id) as any).filter)).not.toContain("geometry-type");
      }
    });
  });

  test("cycling moves the highlight to the selected hit, and lights only it", () => {
    withHighlight(({ state, map }) => {
      state.show([chartHit("a"), chartHit("b", { rcid: 1902, sourceLayer: "DRGARE" })]);
      expect(map.getLayer(HIGHLIGHT_LINE_LAYER_ID)).toMatchObject({ "source-layer": "DEPARE" });
      state.next();
      expect(map.ids).toEqual([
        HIGHLIGHT_FILL_LAYER_ID,
        HIGHLIGHT_GLOW_LAYER_ID,
        HIGHLIGHT_LINE_LAYER_ID,
      ]);
      const line = map.getLayer(HIGHLIGHT_LINE_LAYER_ID)!;
      expect(line).toMatchObject({ "source-layer": "DRGARE" });
      expect(line.filter).toContainEqual(["==", ["id"], 1902]);
    });
  });

  test("closing the panel clears it", () => {
    withHighlight(({ state, map }) => {
      state.show([chartHit("depare")]);
      state.close();
      expect(map.ids).toEqual([]);
    });
  });

  test("a merged Depth hit installs the area highlight and clears on close", () => {
    // The composite Depth hit (a band + its contours) must light and clear
    // exactly like a lone area.
    withHighlight(({ state, map }) => {
      state.show([
        chartHit("depth", {
          components: [
            { sourceLayer: "DEPCNT", source: "chart-DK", props: { VALDCO: 6 }, danger: false, rcid: 20 },
          ],
        }),
      ]);
      expect(map.ids).toEqual([
        HIGHLIGHT_FILL_LAYER_ID,
        HIGHLIGHT_GLOW_LAYER_ID,
        HIGHLIGHT_LINE_LAYER_ID,
      ]);
      expect(map.getLayer(HIGHLIGHT_LINE_LAYER_ID)).toMatchObject({ "source-layer": "DEPARE" });
      state.close();
      expect(map.ids).toEqual([]);
    });
  });

  test("selecting a vessel clears the chart's highlight", () => {
    withHighlight(({ state, map }) => {
      state.show([chartHit("depare")]);
      state.show([vesselHit]);
      expect(map.ids).toEqual([]);
    });
  });

  test("a hit whose chart set is no longer in the style does not install", () => {
    // addLayer against a missing source throws.
    withHighlight(({ state, map }) => {
      map.sources.delete("chart-DK");
      state.show([chartHit("depare")]);
      expect(map.ids).toEqual([]);
    });
  });

  test("goes away with its owner", () => {
    const map = new FakeMap();
    const state = createInfoState();
    const dispose = createRoot((dispose) => {
      createInfoHighlight({ state, map, palette: () => "modern-paper-2" });
      return dispose;
    });
    state.show([chartHit("depare")]);
    expect(map.ids).toHaveLength(3);
    dispose();
    expect(map.ids).toEqual([]);
    // ...and stops answering the map, so a later 'style.load' cannot re-add it.
    map.reStyle();
    expect(map.ids).toEqual([]);
  });
});

describe("createInfoHighlight — converges while isStyleLoaded() is false", () => {
  // Style.loaded() is false whenever a source has tiles in flight and for the
  // frame after any layer change, including this module's own addLayer.
  // 'style.load' only fires on a style (re)build, so an install gated on
  // isStyleLoaded() would be skipped with nothing to retry it.
  test("a tap while tiles are loading still highlights", () => {
    withHighlight(({ state, map }) => {
      map.tilesLoading = true;
      state.show([chartHit("depare")]);
      expect(map.ids).toEqual([
        HIGHLIGHT_FILL_LAYER_ID,
        HIGHLIGHT_GLOW_LAYER_ID,
        HIGHLIGHT_LINE_LAYER_ID,
      ]);
    });
  });

  test("closing the panel while tiles are loading still clears", () => {
    withHighlight(({ state, map }) => {
      state.show([chartHit("depare")]);
      map.tilesLoading = true;
      state.close();
      expect(map.ids).toEqual([]);
    });
  });

  test("switching hits while tiles are loading moves the highlight, not strands it", () => {
    withHighlight(({ state, map }) => {
      state.show([chartHit("a"), chartHit("b", { rcid: 1902, sourceLayer: "DRGARE" }), vesselHit]);
      map.tilesLoading = true;
      state.select(1);
      const line = map.getLayer(HIGHLIGHT_LINE_LAYER_ID)!;
      expect(line).toMatchObject({ "source-layer": "DRGARE" });
      expect(line.filter).toContainEqual(["==", ["id"], 1902]);
      // ...and on to a hit with nothing to outline: the old one must come off.
      state.select(2);
      expect(map.ids).toEqual([]);
    });
  });

  test("no style at all: hands off, and 'style.load' installs once there is one", () => {
    // The one case the guard is for: every layer call would throw.
    withHighlight(({ state, map }) => {
      map.hasStyle = false;
      expect(() => state.show([chartHit("depare")])).not.toThrow();
      map.hasStyle = true;
      expect(map.ids).toEqual([]);
      map.reStyle();
      expect(map.ids).toHaveLength(3);
    });
  });

  test("a replaced style whose JSON is still loading: waits for its 'style.load'", () => {
    // setStyle without a diff: a fresh Style, not loaded, with no layers and no
    // sources yet. The getters answer empty rather than throw, so nothing is
    // attempted, and the new style's 'style.load' does the install.
    withHighlight(({ state, map }) => {
      map.layers.clear();
      map.sources.clear();
      map.tilesLoading = true;
      state.show([chartHit("depare")]);
      expect(map.ids).toEqual([]);
      map.sources.add("chart-DK");
      map.reStyle();
      expect(map.ids).toHaveLength(3);
    });
  });

  test("an owner disposed after the map dropped its style does not throw", () => {
    const map = new FakeMap();
    const state = createInfoState();
    const dispose = createRoot((dispose) => {
      createInfoHighlight({ state, map, palette: () => "modern-paper-2" });
      return dispose;
    });
    state.show([chartHit("depare")]);
    map.hasStyle = false; // map.remove() → setStyle(null)
    expect(() => dispose()).not.toThrow();
  });
});

describe("createInfoHighlight — surviving a settings change", () => {
  test("a diffing setStyle removes the layers; 'style.load' puts them back", () => {
    // The layers are not in the generated style (chartStyle.ts is a pure
    // function of catalog+settings), so setStyle(diff) removes them. Without
    // the re-install a settings change would drop the highlight.
    withHighlight(({ state, map }) => {
      state.show([chartHit("depare")]);
      map.reStyle();
      expect(map.ids).toEqual([
        HIGHLIGHT_FILL_LAYER_ID,
        HIGHLIGHT_GLOW_LAYER_ID,
        HIGHLIGHT_LINE_LAYER_ID,
      ]);
    });
  });

  test("re-installing does not subscribe the caller to the selection", () => {
    /**
     * MapLibre fires 'style.load' synchronously from inside setStyle(diff), so
     * the re-install runs in the tracking scope of MapView's style effect. If
     * its read of state.current() were tracked, every tap would rebuild the
     * style and make the SignalK symbols flash.
     * So: run the 'style.load' handler inside a tracked computation, then
     * change the selection, and assert the computation did not re-run.
     */
    withHighlight(({ state, map }) => {
      state.show([chartHit("a")]);
      let runs = 0;
      createRoot((disposeInner) => {
        // createComputed: a tracking scope that runs eagerly, standing in for
        // MapView's style effect, which is one.
        createComputed(() => {
          runs++;
          map.reStyle(); // fires 'style.load' synchronously, as setStyle(diff) does
        });
        expect(runs).toBe(1);
        state.show([chartHit("b", { rcid: 1902 })]);
        expect(runs).toBe(1); // a tap must not rebuild the style
        disposeInner();
      });
    });
  });
});

describe("createInfoHighlight — the magenta is the THEME's, not a literal", () => {
  // The highlight must follow the theme: a hardcoded hex would match one
  // palette and fail the rest.
  test("every theme washes and outlines in its own CHMGD", () => {
    withHighlight(({ state, map, setPalette }) => {
      state.show([chartHit("depare")]);
      for (const p of PALETTES) {
        setPalette(p);
        const fill = map.getLayer(HIGHLIGHT_FILL_LAYER_ID) as any;
        const line = map.getLayer(HIGHLIGHT_LINE_LAYER_ID) as any;
        expect(fill.paint["fill-color"], `${p} wash`).toBe(paletteColors(p).CHMGD);
        expect(line.paint["line-color"], `${p} outline`).toBe(paletteColors(p).CHMGD);
      }
    });
  });

  test("...and the themes do not all agree, so a literal cannot fake this", () => {
    // The assertion above is satisfiable by a constant if every theme shares
    // one magenta; this says they do not.
    const seen = new Set<string>();
    withHighlight(({ state, map, setPalette }) => {
      state.show([chartHit("depare")]);
      for (const p of PALETTES) {
        setPalette(p);
        seen.add((map.getLayer(HIGHLIGHT_LINE_LAYER_ID) as any).paint["line-color"]);
      }
    });
    expect(seen.size).toBeGreaterThan(1);
    expect(paletteColors("modern-paper-2-night-red").CHMGD).not.toBe(paletteColors("modern-paper-2").CHMGD);
  });

  test("switching theme with a selection open repaints it — no re-tap needed", () => {
    // `install` is wrapped in `untrack`, so a read of the palette inside it
    // would never re-run. The theme is a dependency of the effect's own `on`
    // instead, so a live selection is recoloured on a theme switch.
    withHighlight(({ state, map, setPalette }) => {
      state.show([chartHit("depare")]);
      const before = (map.getLayer(HIGHLIGHT_LINE_LAYER_ID) as any).paint["line-color"];
      setPalette("modern-paper-2-night-red");
      const after = (map.getLayer(HIGHLIGHT_LINE_LAYER_ID) as any).paint["line-color"];
      expect(before).toBe(paletteColors("modern-paper-2").CHMGD);
      expect(after).toBe(paletteColors("modern-paper-2-night-red").CHMGD);
      // ...and still exactly one highlight, not two stacked installs.
      expect(map.ids).toEqual([
        HIGHLIGHT_FILL_LAYER_ID,
        HIGHLIGHT_GLOW_LAYER_ID,
        HIGHLIGHT_LINE_LAYER_ID,
      ]);
    });
  });
});
