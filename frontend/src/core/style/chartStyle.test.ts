import { describe, expect, test } from "bun:test";
import { createPropertyExpression, featureFilter, v8 } from "@maplibre/maplibre-gl-style-spec";
import type { ChartSet } from "../catalog";
import { basemapColors, PALETTES, paletteColors, S52_PALETTES } from "./colors";
import { LAND_FEATURE_WASH_OPACITY } from "./expr";
import { DEFAULT_SETTINGS } from "./settings";

// The table the styles built below are painted from: the default palette's.
const S52_COLORS = paletteColors(DEFAULT_SETTINGS.palette);

// chartStyle reads `location.origin` for the tile URLs
(globalThis as { location?: unknown }).location = { origin: "http://localhost" };
const {
  buildStyle,
  chartSetLayers,
  LAND_WASH_OPACITY,
  basemapTintPaint,
  rasterPaint,
  OSM_WORLD_LAYER_IDS,
} = await import("./chartStyle");

const set: ChartSet = {
  id: "dk",
  name: "Denmark",
  bounds: [8, 54, 13, 58],
  min_zoom: 0,
  max_zoom: 16,
  sequence: 1,
  tiles: "/tiles/dk/{z}/{x}/{y}.pbf",
  vector_layers: [
    { id: "_nodata", minzoom: 0, maxzoom: 16, fields: {} },
    { id: "UNSARE", minzoom: 0, maxzoom: 16, fields: {} },
    { id: "DEPARE", minzoom: 0, maxzoom: 16, fields: {} },
  ],
};

const style = buildStyle([set], DEFAULT_SETTINGS);
const ids = style.layers.map((l) => l.id);
const layer = (id: string) => style.layers.find((l) => l.id === id)!;

describe("no-data fallback", () => {
  /**
   * Where the chart set has no coverage, the basemap shows through and the
   * chart says nothing. Asserted over the whole style, so no layer of any kind
   * may name this source-layer.
   * The source-layer itself is still cut, tiled, served and in the catalog.
   */
  test("nothing paints the `_nodata` source-layer", () => {
    const painting = style.layers.filter(
      (l) => "source-layer" in l && l["source-layer"] === "_nodata",
    );
    expect(painting).toEqual([]);
    // and the set still advertises it: the tiles carry the layer, the style
    // doesn't draw it.
    expect(set.vector_layers.map((v) => v.id)).toContain("_nodata");
  });

  /**
   * UNSARE is not `_nodata`: a cell does cover this water and declares it
   * unsurveyed, which is charted content. Its lookup is
   * `AC(NODTA);AP(NODATA03);LS(SOLD,2,CHGRD)` and it keeps every part of it,
   * opaque fill included.
   */
  test("unsurveyed areas are patterned but stay opaque", () => {
    const fill = (layer("chart-dk-unsare") as { paint: Record<string, unknown> }).paint;
    expect(fill["fill-color"]).toBe(S52_COLORS.NODTA);
    expect(fill["fill-opacity"]).toBeUndefined();
    const pat = (layer("chart-dk-unsare-pattern") as { paint: Record<string, unknown> }).paint;
    expect(pat["fill-pattern"]).toBe("NODATA03");
    // LS(SOLD,2,CHGRD)
    const edge = (layer("chart-dk-unsare-edge") as { paint: Record<string, unknown> }).paint;
    expect(edge["line-color"]).toBe(S52_COLORS.CHGRD);
  });

  /** UNSARE is the only user of the tick pattern (./nodataPattern.ts). */
  test("only UNSARE is patterned", () => {
    const patterned = style.layers
      .filter((l) => "paint" in l && (l.paint as Record<string, unknown>)?.["fill-pattern"])
      .map((l) => l.id);
    expect(patterned).toEqual(["chart-dk-unsare-pattern"]);
  });

  test("the fallback sources render under the chart", () => {
    // OSM basemap below, OpenSeaMap seamarks above. The basemap shows wherever
    // the chart set contributes no features. All basemap layers sit together,
    // below every chart layer.
    for (const id of OSM_WORLD_LAYER_IDS) {
      expect(ids).toContain(id);
      expect(ids.indexOf(id)).toBeLessThan(ids.indexOf("chart-dk-unsare"));
    }
    expect(ids.indexOf("chart-dk-unsare")).toBeLessThan(ids.indexOf("openseamap"));
  });

  test("the basemap layers keep their bottom-to-top order", () => {
    // earth fill, then boundaries, then roads, then place labels: a fill drawn
    // after the labels would bury them.
    const order = OSM_WORLD_LAYER_IDS.map((id) => ids.indexOf(id));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test("the background floor makes no no-data claim", () => {
    // The background shows for the moment every tile is in flight, so it must
    // not be NODTA, whose grey means "no data".
    expect(ids[0]).toBe("background");
    const paint = (layer("background") as { paint: Record<string, unknown> }).paint;
    expect(paint["background-color"]).not.toBe(S52_COLORS.NODTA);
    expect(paint["background-color"]).toBe(S52_COLORS.CANVAS);
  });
});

describe("display priority", () => {
  /**
   * Every source-layer the generator styles, plus one it does not (so the debug
   * band is exercised).
   */
  const ALL_LAYERS = [
    "_nodata", "UNSARE", "DEPARE", "DRGARE", "LNDARE", "LNDRGN", "DEPCNT",
    "SOUNDG", "COALNE", "SLCONS", "ATON", "TOPMAR", "DAYMAR", "LIGHTS",
    "WRECKS", "OBSTRN", "UWTROC", "RESARE", "ACHARE", "CTNARE", "MIPARE",
    "DMPGRD", "UNSTYLED",
  ];
  const full = (id: string): ChartSet => ({
    ...set,
    id,
    tiles: `/tiles/${id}/{z}/{x}/{y}.pbf`,
    vector_layers: ALL_LAYERS.map((v) => ({ id: v, minzoom: 0, maxzoom: 16, fields: {} })),
  });
  const chartIds = (s: { layers: { id: string }[] }) =>
    s.layers
      .map((l) => l.id)
      .filter(
        (id) => !["background", "openseamap", ...OSM_WORLD_LAYER_IDS].includes(id),
      );

  /**
   * Display priority is a number each layer carries, and buildStyle sorts on
   * it. chartSetLayers emits in nondecreasing priority and the sort is stable,
   * so for one chart set the sort is the identity. This pins the literal order,
   * which catches a priority put on the wrong layer; for a deliberate S-52
   * order change, update the list.
   */
  test("one chart set renders in the exact pre-refactor order", () => {
    expect(chartIds(buildStyle([full("a")], DEFAULT_SETTINGS, { debug: true }))).toEqual([
      // bottom-most, painting nothing: the interior tap targets of the
      // boundary-only area classes (./areaHit.ts)
      "chart-a-resare-area-hit", "chart-a-achare-area-hit", "chart-a-ctnare-area-hit",
      "chart-a-mipare-area-hit", "chart-a-dmpgrd-area-hit",
      // prio 0: unsurveyed (`_nodata` is in the set and deliberately unpainted)
      "chart-a-unsare", "chart-a-unsare-pattern", "chart-a-unsare-edge",
      // prio 1 — group-1 fills
      "chart-a-depare", "chart-a-drgare", "chart-a-drgare-edge", "chart-a-lndare",
      // prio 4 — land points
      "chart-a-lndare-point",
      // prio 4 / 3-6: hazard fills, restricted boundaries, hazard lines
      "chart-a-obstrn-fill", "chart-a-wrecks-fill",
      "chart-a-resare-bdy", "chart-a-achare-bdy", "chart-a-ctnare-bdy",
      "chart-a-mipare-bdy", "chart-a-dmpgrd-bdy",
      "chart-a-obstrn-line-dott", "chart-a-obstrn-line-dash",
      "chart-a-obstrn-edge-dott", "chart-a-obstrn-edge-dash", "chart-a-obstrn-edge-sold",
      "chart-a-wrecks-edge-dott", "chart-a-wrecks-edge-dash", "chart-a-wrecks-edge-sold",
      // prio 5 — contours
      "chart-a-depcnt",
      // prio 6 — soundings
      "chart-a-soundg",
      // prio 7 — coastline and shoreline constructions
      "chart-a-coalne-glow", "chart-a-coalne",
      "chart-a-slcons-fill", "chart-a-slcons",
      // prio 8 — construction points and land lines
      "chart-a-slcons-point", "chart-a-lndare-line",
      // hoisted symbols: restricted → hazards → topmar → daymar → aton → lights
      "chart-a-resare-sym", "chart-a-resare-sym-cs",
      "chart-a-achare-sym", "chart-a-achare-sym-cs",
      "chart-a-ctnare-sym", "chart-a-ctnare-sym-cs",
      "chart-a-mipare-sym", "chart-a-mipare-sym-cs",
      "chart-a-dmpgrd-sym", "chart-a-dmpgrd-sym-cs",
      "chart-a-obstrn-sym", "chart-a-uwtroc-sym",
      "chart-a-wrecks-sym",
      "chart-a-obstrn-sym-pos", "chart-a-uwtroc-sym-pos", "chart-a-wrecks-sym-pos",
      "chart-a-obstrn-snd", "chart-a-uwtroc-snd", "chart-a-wrecks-snd",
      "chart-a-topmar", "chart-a-daymar", "chart-a-aton",
      // the all-round range ring is drawn by the sector-lights custom layer
      "chart-a-lights-sector",
      // flare/QUESMRK1 icon for a light with no sector and no range ring
      "chart-a-lights-sym",
      // position star for the ring-only and sector lights, which draw no `sym`
      "chart-a-lights-star",
      "chart-a-lights-extra", "chart-a-lights-text",
      // debug view for the unstyled source-layer, above everything
      "debug-chart-a-UNSTYLED-fill", "debug-chart-a-UNSTYLED-line",
      "debug-chart-a-UNSTYLED-circle",
    ]);
  });

  /**
   * With two sets loaded, set B's opaque depth fill must not paint over A's
   * soundings, contours, hazard symbols or lights.
   * S-52 display priority is a property of the feature class, not of the cell
   * it came from: the reference, ochartsng (GPLv2), stable-sorts every object
   * of every cell on DPRI with cell membership no part of the key
   * (OESUChart.cpp:898-901). So priority never decreases as you walk the chart
   * layers upward, over the whole style; set membership is only the tie-break
   * inside a band.
   */
  test("priority never decreases across the whole two-set style", () => {
    const prio = new Map<string, number>();
    for (const [id, tagged] of [
      ["a", chartSetLayers(full("a"), DEFAULT_SETTINGS, { debug: true })],
      ["b", chartSetLayers(full("b"), DEFAULT_SETTINGS, { debug: true })],
    ] as const) {
      expect(id).toBeTruthy();
      for (const p of tagged) prio.set(p.layer.id, p.prio);
    }
    const style = buildStyle([full("a"), full("b")], DEFAULT_SETTINGS, { debug: true });
    const walk = chartIds(style).map((id) => ({ id, prio: prio.get(id)! }));
    const inversions = walk.filter((l, i) => i > 0 && l.prio < walk[i - 1].prio);
    expect(inversions).toEqual([]);
  });

  /**
   * The concrete case: B's opaque depth fill (prio 1) must not cover A's
   * soundings, coastline or lights.
   */
  test("a second chart set's depth fill cannot bury the first set's detail", () => {
    const ids = chartIds(buildStyle([full("a"), full("b")], DEFAULT_SETTINGS));
    const at = (id: string) => ids.indexOf(id);
    for (const above of ["chart-a-soundg", "chart-a-coalne", "chart-a-lights-extra"]) {
      expect(at("chart-b-depare")).toBeLessThan(at(above));
      expect(at("chart-b-unsare")).toBeLessThan(at(above));
    }
  });

  /** Sorting must not lose, duplicate or reorder a set's own layers: within a
   * band the tie-break is emission order, then `sets` order. */
  test("each set keeps its own internal order, and nothing is lost", () => {
    const one = chartIds(buildStyle([full("a")], DEFAULT_SETTINGS, { debug: true }));
    const two = chartIds(buildStyle([full("a"), full("b")], DEFAULT_SETTINGS, { debug: true }));
    expect(two).toHaveLength(one.length * 2);
    expect(new Set(two).size).toBe(two.length);
    for (const s of ["a", "b"]) {
      expect(two.filter((id) => id.includes(`-${s}-`))).toEqual(
        one.map((id) => id.replace("-a-", `-${s}-`)),
      );
    }
  });
});

describe("OSM on land", () => {
  // a set that actually has the skin of the earth and its boundary in it
  const coast: ChartSet = {
    ...set,
    vector_layers: ["_nodata", "DEPARE", "LNDARE", "COALNE", "SLCONS"].map((id) => ({
      id,
      minzoom: 0,
      maxzoom: 16,
      fields: {},
    })),
  };
  const off = buildStyle([coast], { ...DEFAULT_SETTINGS, showOsmOnLand: false });
  const on = buildStyle([coast], { ...DEFAULT_SETTINGS, showOsmOnLand: true });
  const landFill = (s: typeof off) =>
    s.layers.find((l) => l.id === "chart-dk-lndare") as { paint: Record<string, unknown> };

  test("on by default; off, land is opaque LANDA", () => {
    expect(DEFAULT_SETTINGS.showOsmOnLand).toBe(true);
    expect(landFill(off).paint).toEqual({ "fill-color": S52_COLORS.LANDA, "fill-opacity": 1 });
  });

  test("on, land is a wash — still painted by the chart, never a hole", () => {
    // At alpha 0 land would fall back to whatever is under it: the basemap if
    // there is one, otherwise the canvas background, the same colour as "no
    // chart here". LNDARE is DISPLAYBASE, so it stays translucent but present,
    // and still LANDA so it reads as land with no basemap tiles.
    const paint = landFill(on).paint;
    expect(paint["fill-color"]).toBe(S52_COLORS.LANDA);
    expect(paint["fill-opacity"]).toBe(LAND_WASH_OPACITY);
    expect(LAND_WASH_OPACITY).toBeGreaterThan(0);
    expect(LAND_WASH_OPACITY).toBeLessThan(1);
  });

  test("the setting hides nothing: one paint property is the whole diff", () => {
    // Every layer, its order, its filter and its paint are identical between
    // the two styles, except `fill-opacity` on the one fill. So the coastline
    // and every symbol are untouched, and the diff MapLibre applies is one
    // setPaintProperty.
    const strip = (s: typeof off) =>
      s.layers.map((l) =>
        l.id === "chart-dk-lndare"
          ? { ...l, paint: { ...(l as { paint: object }).paint, "fill-opacity": null } }
          : l,
      );
    expect(strip(on)).toEqual(strip(off));
    expect(on.layers.map((l) => l.id)).toContain("chart-dk-coalne");
    expect(on.layers.map((l) => l.id)).toContain("chart-dk-lndare-line");
  });

  test("the basemap it reveals is the one below the chart", () => {
    // "Show OSM on land" is the land fill letting the existing basemap through,
    // so the basemap must stay under the chart.
    expect(Object.keys(on.sources)).toEqual(Object.keys(off.sources));
    const ids = on.layers.map((l) => l.id);
    for (const id of OSM_WORLD_LAYER_IDS) {
      expect(ids.filter((i) => i === id)).toHaveLength(1);
      expect(ids.indexOf(id)).toBeLessThan(ids.indexOf("chart-dk-lndare"));
    }
  });
});

describe("the palette reaches the chart", () => {
  // One field drives the chart and the app's own colours together. This is the
  // chart half: the field is threaded through the generator. The CSS half
  // (index.css + style/palette.ts) needs a DOM.
  const night = buildStyle([set], { ...DEFAULT_SETTINGS, palette: "night" });
  const nightLayer = (id: string) => night.layers.find((l) => l.id === id)!;

  test("the depth ramp is drawn from the night table, not the day one", () => {
    const ramp = JSON.stringify((nightLayer("chart-dk-depare") as { paint: unknown }).paint);
    expect(ramp).toContain(S52_PALETTES.night.DEPDW);
    expect(ramp).not.toContain(S52_PALETTES.day.DEPDW);
  });

  test("the background is the night CANVAS", () => {
    const paint = (nightLayer("background") as { paint: Record<string, unknown> }).paint;
    expect(paint["background-color"]).toBe(S52_PALETTES.night.CANVAS);
  });

  test("unsurveyed water still wears the night NODTA", () => {
    // UNSARE is the style's only caller of AC(NODTA): the night table, not the
    // day one, must reach the chart.
    const paint = (nightLayer("chart-dk-unsare") as { paint: Record<string, unknown> }).paint;
    expect(paint["fill-color"]).toBe(S52_PALETTES.night.NODTA);
  });

  test("the area PATTERN name is the same on every palette", () => {
    // One pattern name on every palette: the image is drawn client-side by
    // `nodataPattern.ts` in the active palette's CHGRD, so the night tint comes
    // from the image, not from the id.
    const night = (nightLayer("chart-dk-unsare-pattern") as { paint: Record<string, unknown> }).paint;
    const day = (layer("chart-dk-unsare-pattern") as { paint: Record<string, unknown> }).paint;
    expect(night["fill-pattern"]).toBe("NODATA03");
    expect(day["fill-pattern"]).toBe("NODATA03");
  });

  test("the vector OSM basemap paints each theme's own basemap colours", () => {
    // The basemap is vector geometry, so "night is darker" is a per-theme
    // colour choice (`basemapColors`), not a `raster-brightness-max` filter.
    const nightRoads = (nightLayer("world-roads") as { paint: Record<string, unknown> }).paint;
    const dayRoads = (layer("world-roads") as { paint: Record<string, unknown> }).paint;
    // `layer(...)` is the default-settings style, so this side reads the
    // default palette's basemap colours.
    expect(JSON.stringify(nightRoads["line-color"])).toContain(basemapColors("night").roadMajor);
    expect(JSON.stringify(dayRoads["line-color"])).toContain(
      basemapColors(DEFAULT_SETTINGS.palette).roadMajor,
    );
    expect(nightRoads["line-color"]).not.toEqual(dayRoads["line-color"]);

    const nightPlaces = (nightLayer("world-places") as { paint: Record<string, unknown> }).paint;
    expect(nightPlaces["text-color"]).toBe(basemapColors("night").place);
    expect(nightPlaces["text-halo-color"]).toBe(basemapColors("night").placeHalo);
  });

  test("the world-context underlay paints each theme's own land/boundary colours", () => {
    const nightEarth = (nightLayer("world-earth") as { paint: Record<string, unknown> }).paint;
    const dayEarth = (layer("world-earth") as { paint: Record<string, unknown> }).paint;
    expect(nightEarth["fill-color"]).toBe(basemapColors("night").land);
    expect(dayEarth["fill-color"]).toBe(basemapColors(DEFAULT_SETTINGS.palette).land);
    expect(nightEarth["fill-color"]).not.toBe(dayEarth["fill-color"]);

    const dayBoundaries = (layer("world-boundaries") as { paint: Record<string, unknown> }).paint;
    expect(dayBoundaries["line-color"]).toBe(basemapColors(DEFAULT_SETTINGS.palette).boundary);
  });

  test("paper's OSM water (CANVAS) is white-ish, and land is sand, not grey", () => {
    // The paper theme: water white, land a subtle sand. The sea has
    // no layer (a water polygon would paint the same colour as
    // `background`; see BasemapColors' `land`), so "water" here means the
    // style's background-color.
    const paperStyle = buildStyle([set], { ...DEFAULT_SETTINGS, palette: "paper" });
    const background = paperStyle.layers.find((l) => l.id === "background") as {
      paint: Record<string, unknown>;
    };
    // `#dce8fa` is rgb(220, 232, 250).
    expect(background.paint["background-color"]).toBe("#dce8fa");

    const paperEarth = paperStyle.layers.find((l) => l.id === "world-earth") as {
      paint: Record<string, unknown>;
    };
    // Sand, not grey.
    expect(paperEarth.paint["fill-color"]).toBe(basemapColors("paper").land);
    expect(paperEarth.paint["fill-color"]).toBe("#ddd3b8");
  });

  test("blackback's OSM land is its own muted LANDA, not day's bright sand on a near-black canvas", () => {
    const blackbackEarth = (
      buildStyle([set], { ...DEFAULT_SETTINGS, palette: "blackback" }).layers.find(
        (l) => l.id === "world-earth",
      ) as { paint: Record<string, unknown> }
    ).paint;
    expect(blackbackEarth["fill-color"]).toBe(basemapColors("blackback").land);
    expect(blackbackEarth["fill-color"]).not.toBe(basemapColors("day").land);
  });

  test("every palette builds a style at all", () => {
    // Catches a table with a hole in it: an undefined colour serializes to
    // `undefined` and MapLibre throws at setStyle, i.e. when the user switches
    // palette.
    for (const palette of PALETTES) {
      const s = buildStyle([set], { ...DEFAULT_SETTINGS, palette });
      expect(JSON.stringify(s)).not.toContain("undefined");
    }
  });

  // A well-typed number can still be invalid: `raster-contrast` is clamped to
  // [-1, 1], not a CSS `filter: contrast()` multiplier, and a `setStyle` given
  // 1.15 is rejected by the style-spec validator before any diff op, leaving
  // the map on the previous theme with no error shown. So validate every value
  // against the ranges the spec itself publishes, across every palette.
  test("every raster paint property basemapTintPaint/rasterPaint can emit is in range", () => {
    const RASTER_SPEC = v8["paint_raster"] as Record<
      string,
      { minimum?: number; maximum?: number }
    >;
    for (const palette of PALETTES) {
      const paint = { ...rasterPaint(palette), ...basemapTintPaint(palette) };
      for (const [prop, value] of Object.entries(paint)) {
        const spec = RASTER_SPEC[prop];
        expect(spec, `${palette}.${prop} is not a raster paint property`).toBeDefined();
        if (spec.minimum !== undefined) {
          expect(value, `${palette}.${prop} below spec minimum`).toBeGreaterThanOrEqual(
            spec.minimum,
          );
        }
        if (spec.maximum !== undefined) {
          expect(value, `${palette}.${prop} above spec maximum`).toBeLessThanOrEqual(spec.maximum);
        }
      }
    }
  });
});

describe("the scamin fade dissolves gated features instead of popping them", () => {
  // The generator folds the uniform SCAMIN fade (sectorGate.ts) into the
  // opacity of every gated symbol/line/fill layer, so a feature dissolves over
  // its `scamin·B/2 … scamin·B` band and doesn't pop. A feature with no
  // `scamin` is never gated, so its opacity stays its own constant.
  const full: ChartSet = {
    ...set,
    id: "f",
    tiles: "/tiles/f/{z}/{x}/{y}.pbf",
    vector_layers: ["DEPARE", "LNDARE", "OBSTRN", "SOUNDG", "ATON", "DEPCNT"].map((id) => ({
      id,
      minzoom: 0,
      maxzoom: 16,
      fields: {},
    })),
  };
  const built = buildStyle([full], { ...DEFAULT_SETTINGS, showOsmOnLand: false });
  const paintOf = (id: string) =>
    (built.layers.find((l) => l.id === id) as { paint?: Record<string, unknown> }).paint ?? {};
  const propSpec = {
    type: "number",
    "property-type": "data-driven",
    expression: { interpolated: true, parameters: ["zoom", "feature"] },
  } as const;
  const evalOpacity = (value: unknown, zoom: number, props: Record<string, unknown>) => {
    const r = createPropertyExpression(value as never, propSpec as never);
    if (r.result === "error") throw new Error(r.value.map((e) => e.message).join("; "));
    return r.value.evaluate({ zoom } as never, { properties: props } as never) as number;
  };

  test("an aid symbol fades its icon (and text) across the scamin band", () => {
    const icon = paintOf("chart-f-aton")["icon-opacity"];
    expect(icon).toBeDefined();
    // no scamin → always fully opaque (never gated)
    expect(evalOpacity(icon, 10, {})).toBeCloseTo(1, 6);
    expect(evalOpacity(icon, 16, {})).toBeCloseTo(1, 6);
    // a gated aid: full where the tile still carries it, faded to nothing at the
    // scale the server drops it (scamin=300000 → gone by z10)
    expect(evalOpacity(icon, 14, { scamin: 300_000 })).toBeCloseTo(1, 6);
    expect(evalOpacity(icon, 10, { scamin: 300_000 })).toBeCloseTo(0, 6);
    // ATON also labels, so its text fades in lockstep
    expect(paintOf("chart-f-aton")["text-opacity"]).toBeDefined();
  });

  test("a sounding fades its text; a contour fades its line", () => {
    expect(evalOpacity(paintOf("chart-f-soundg")["text-opacity"], 10, { scamin: 300_000 })).toBeCloseTo(0, 6);
    expect(evalOpacity(paintOf("chart-f-depcnt")["line-opacity"], 10, { scamin: 300_000 })).toBeCloseTo(0, 6);
  });

  test("the fade composes with a hazard's danger case rather than clobbering it", () => {
    // the fade folds into obstrn-fill's own `case`, so a decluttering hazard
    // fades, a danger stays opaque, and a hazard with no fill fact stays
    // invisible
    const fill = paintOf("chart-f-obstrn-fill")["fill-opacity"];
    expect(evalOpacity(fill, 14, { fill: "depit", scamin: 300_000 })).toBeCloseTo(1, 6); // shown, not yet faded
    expect(evalOpacity(fill, 10, { fill: "depit", scamin: 300_000 })).toBeCloseTo(0, 6); // decluttered → faded out
    expect(evalOpacity(fill, 14, { scamin: 300_000 })).toBeCloseTo(0, 6); // no fill fact → still 0
    // a danger is DISPLAYBASE-promoted (SCAMIN-exempt): it must not fade
    expect(evalOpacity(fill, 10, { depth_value: 3, encl_drval1: 10 })).toBeCloseTo(1, 6);
  });

  test("a promoted safety contour is exempt and never fades", () => {
    const shallow = buildStyle([full], { ...DEFAULT_SETTINGS, safetyContour: 10 });
    const line = (shallow.layers.find((l) => l.id === "chart-f-depcnt") as { paint: Record<string, unknown> })
      .paint["line-opacity"];
    // the safety contour (VALDCO==safety, no shallower contour) stays opaque
    // even where its scamin band would otherwise have faded it out
    expect(evalOpacity(line, 8, { VALDCO: 10, scamin: 300_000 })).toBeCloseTo(1, 6);
    // an ordinary deeper contour (a shallower one already satisfies safety, so
    // valdco_prev is not below it) is not the safety contour and still fades
    expect(evalOpacity(line, 8, { VALDCO: 30, valdco_prev: 20, scamin: 300_000 })).toBeCloseTo(0, 6);
  });

  test("the DISPLAYBASE skin fills keep a plain constant opacity — no per-zoom fade", () => {
    // Folding a zoom-driven opacity into the biggest, densest fills would
    // re-evaluate paint on every zoom for a fade that is always 1 (they carry
    // no scamin). DEPARE has no fill-opacity at all; LNDARE keeps its flat
    // number.
    expect(paintOf("chart-f-depare")["fill-opacity"]).toBeUndefined();
    expect(paintOf("chart-f-lndare")["fill-opacity"]).toBe(1);
  });
});

describe("chartEpoch busts the ENC source URL", () => {
  const tilesOf = (s: ReturnType<typeof buildStyle>, id: string) =>
    (s.sources[id] as { tiles: string[] }).tiles;

  test("without chartEpoch the URLs carry no epoch", () => {
    // An unset (or zero) epoch leaves the source URL alone, so nothing reloads
    // without a serving-detail change.
    const base = tilesOf(buildStyle([set], DEFAULT_SETTINGS), "chart-dk");
    expect(base).toEqual([`${location.origin}/api${set.tiles}`]);
    expect(tilesOf(buildStyle([set], DEFAULT_SETTINGS, { chartEpoch: 0 }), "chart-dk")).toEqual(base);
  });

  test("a set epoch is appended as ?e=<n> when the tile path has no query", () => {
    const tiles = tilesOf(buildStyle([set], DEFAULT_SETTINGS, { chartEpoch: 3 }), "chart-dk");
    expect(tiles).toEqual([`${location.origin}/api${set.tiles}?e=3`]);
    expect(tiles[0].endsWith("?e=3")).toBe(true);
  });

  test("it is appended as &e=<n> when the tile path already has a query", () => {
    const q: ChartSet = { ...set, id: "q", tiles: "/tiles/q/{z}/{x}/{y}.pbf?v=2" };
    const tiles = tilesOf(buildStyle([q], DEFAULT_SETTINGS, { chartEpoch: 5 }), "chart-q");
    expect(tiles).toEqual([`${location.origin}/api${q.tiles}&e=5`]);
  });

  test("only the ENC vector sources carry the epoch — never the osm basemap", () => {
    const s = buildStyle([set], DEFAULT_SETTINGS, { chartEpoch: 7 });
    expect((s.sources["osm-world"] as { tiles: string[] }).tiles).toEqual([
      `${location.origin}/api/osm_world/tiles/all/{z}/{x}/{y}`,
    ]);
    expect(tilesOf(s, "chart-dk")[0].endsWith("?e=7")).toBe(true);
  });
});

describe("the osm-world source's zoom hint is catalog-driven, not hardcoded", () => {
  const osmWorldOf = (s: ReturnType<typeof buildStyle>) =>
    s.sources["osm-world"] as { minzoom: number; maxzoom: number };

  test("with no opts, it falls back to the static default (0/8)", () => {
    const src = osmWorldOf(buildStyle([], DEFAULT_SETTINGS));
    expect(src.minzoom).toBe(0);
    expect(src.maxzoom).toBe(8);
  });

  test("osmWorldMinZoom/osmWorldMaxZoom opts override the fallback", () => {
    // A dataset baked to z12 must move this source's own maxzoom, or MapLibre
    // keeps overzooming past z8.
    const src = osmWorldOf(
      buildStyle([], DEFAULT_SETTINGS, { osmWorldMinZoom: 2, osmWorldMaxZoom: 12 }),
    );
    expect(src.minzoom).toBe(2);
    expect(src.maxzoom).toBe(12);
  });
});

describe("the chart-all union source", () => {
  // Two o-charts (on-demand) sets, `kind: "ocharts"`, the shape catalog()
  // advertises for them (mivnav.ocharts.service catalog_entries). `set`/`coast`
  // above have no `kind` and so take the default "own source" path (a PMTiles
  // set).
  const ocA: ChartSet = {
    id: "oc-a",
    name: "O-charts A",
    bounds: [10, 53, 12, 55],
    min_zoom: 8,
    max_zoom: 14,
    sequence: 1,
    tiles: "/tiles/oc-a/{z}/{x}/{y}",
    vector_layers: [
      { id: "UNSARE", minzoom: 0, maxzoom: 16, fields: {} },
      { id: "DEPARE", minzoom: 0, maxzoom: 16, fields: {} },
    ],
    kind: "ocharts",
  };
  const ocB: ChartSet = {
    ...ocA,
    id: "oc-b",
    bounds: [11, 54, 13, 56],
    min_zoom: 6,
    max_zoom: 16,
  };

  test("every o-charts set folds into one chart-all source, sized to their union", () => {
    const s = buildStyle([ocA, ocB], DEFAULT_SETTINGS);
    expect(Object.keys(s.sources).filter((id) => id.startsWith("chart-"))).toEqual(["chart-all"]);
    const src = s.sources["chart-all"] as {
      tiles: string[];
      minzoom: number;
      maxzoom: number;
      bounds: number[];
    };
    expect(src.tiles).toEqual([`${location.origin}/api/tiles/all/{z}/{x}/{y}`]);
    // min over min_zoom, max over max_zoom, as _cut_tile_all does.
    expect(src.minzoom).toBe(6);
    expect(src.maxzoom).toBe(16);
    expect(src.bounds).toEqual([10, 53, 13, 56]); // union bbox of both sets
  });

  test("an unregistered o-charts screen draws the free union, at its own URL", () => {
    const s = buildStyle([ocB], DEFAULT_SETTINGS, { ochartsUnion: "free" });
    const src = s.sources["chart-all"] as { tiles: string[]; bounds: number[] };
    expect(src.tiles).toEqual([`${location.origin}/api/tiles/free/{z}/{x}/{y}`]);
    expect(src.bounds).toEqual([11, 54, 13, 56]);
  });

  test("the union emits one set of layers, not one per subscribed o-charts set", () => {
    const one = buildStyle([ocA], DEFAULT_SETTINGS).layers.filter((l) => l.id.startsWith("chart-all-"));
    const two = buildStyle([ocA, ocB], DEFAULT_SETTINGS).layers.filter((l) =>
      l.id.startsWith("chart-all-"),
    );
    expect(one.length).toBeGreaterThan(0);
    // Same layer ids, same count: a second o-charts set does not double the
    // style, unlike a second PMTiles set (see "each set keeps its own internal
    // order" above).
    expect(two.map((l) => l.id)).toEqual(one.map((l) => l.id));
  });

  test("a PMTiles-kind set keeps its own source alongside chart-all", () => {
    const s = buildStyle([set, ocA, ocB], DEFAULT_SETTINGS);
    expect(Object.keys(s.sources).filter((id) => id.startsWith("chart-")).sort()).toEqual([
      "chart-all",
      "chart-dk",
    ]);
    const ids = s.layers.map((l) => l.id);
    expect(ids.some((id) => id.startsWith("chart-dk-"))).toBe(true);
    expect(ids.some((id) => id.startsWith("chart-all-"))).toBe(true);
  });

  /**
   * Evaluate a chart-all layer's filter against synthetic feature properties.
   * No `scamin`, so the SCAMIN gate passes and only the disabledSets clause can
   * fail it.
   */
  const passes = (filter: unknown, props: Record<string, unknown>) =>
    featureFilter(filter as never).filter({ zoom: 10 } as never, { properties: props } as never);

  test("disabledSets excludes a set's features by filter, never by omitting the source", () => {
    const enabled = buildStyle([ocA, ocB], DEFAULT_SETTINGS);
    const disabled = buildStyle([ocA, ocB], DEFAULT_SETTINGS, { disabledSets: ["oc-a"] });
    // The source is unchanged either way: oc-a is filtered, and oc-b stays
    // enabled.
    expect(Object.keys(disabled.sources)).toEqual(Object.keys(enabled.sources));
    const depare = (s: typeof enabled) => s.layers.find((l) => l.id === "chart-all-depare")!.filter;
    // Enabled: no disabledSets clause at all, so every set's tag passes.
    expect(passes(depare(enabled), { set: "oc-a" })).toBe(true);
    expect(passes(depare(enabled), { set: "oc-b" })).toBe(true);
    // Disabled: oc-a's own features are filtered out, oc-b's still show, and
    // the union's untagged synthetic `_nodata` (no "set" property) is
    // unaffected, since it has no single owning set.
    expect(passes(depare(disabled), { set: "oc-a" })).toBe(false);
    expect(passes(depare(disabled), { set: "oc-b" })).toBe(true);
    expect(passes(depare(disabled), {})).toBe(true);
  });

  test("disabledSets filters by the set's edition-independent tile tag", () => {
    const dated = { ...ocA, id: "fnc-de-2026-12-13", tile_tag: "fnc-de" };
    const s = buildStyle([dated, ocB], DEFAULT_SETTINGS, { disabledSets: ["fnc-de-2026-12-13"] });
    const filter = s.layers.find((l) => l.id === "chart-all-depare")!.filter;
    expect(passes(filter, { set: "fnc-de" })).toBe(false);
    expect(passes(filter, { set: "oc-b" })).toBe(true);
  });

  test("disabledSets never touches a PMTiles-kind set's own layers", () => {
    // The caller (App.tsx) leaves a disabled PMTiles set out of `sets`. If one
    // were left in and named in `disabledSets`, buildStyle must not filter its
    // features by a `set` tag they never carry.
    const s = buildStyle([set], DEFAULT_SETTINGS, { disabledSets: ["dk"] });
    const unsare = s.layers.find((l) => l.id === "chart-dk-unsare")!;
    const plain = buildStyle([set], DEFAULT_SETTINGS).layers.find((l) => l.id === "chart-dk-unsare")!;
    expect(unsare.filter).toEqual(plain.filter);
  });

  test("every o-charts set disabled: chart-all is skipped entirely, not filtered to empty", () => {
    // A layer filter hides features but does not stop the tile fetch. With
    // nothing left for the union to draw, the source is left out, so the server
    // doesn't cut empty tiles.
    const s = buildStyle([ocA, ocB], DEFAULT_SETTINGS, { disabledSets: ["oc-a", "oc-b"] });
    expect(s.sources["chart-all"]).toBeUndefined();
    expect(s.layers.some((l) => l.id.startsWith("chart-all-"))).toBe(false);
  });

  test("partial disabling still builds the union — only all-disabled skips it", () => {
    const s = buildStyle([ocA, ocB], DEFAULT_SETTINGS, { disabledSets: ["oc-a"] });
    expect(s.sources["chart-all"]).toBeDefined();
    expect(s.layers.some((l) => l.id.startsWith("chart-all-"))).toBe(true);
  });
});

describe("soundings layers carry a generated text-field", () => {
  const withSoundings: ChartSet = {
    ...set,
    id: "snd",
    tiles: "/tiles/snd/{z}/{x}/{y}.pbf",
    vector_layers: ["DEPARE", "SOUNDG", "OBSTRN"].map((id) => ({
      id,
      minzoom: 0,
      maxzoom: 16,
      fields: {},
    })),
  };
  const textFieldOf = (id: string) =>
    (buildStyle([withSoundings], DEFAULT_SETTINGS).layers.find((l) => l.id === id) as {
      layout?: Record<string, unknown>;
    }).layout?.["text-field"];

  test("SOUNDG text-field is generated", () => {
    expect(textFieldOf("chart-snd-soundg")).toBeDefined();
  });

  test("the hazard VALSOU text-field (OBSTRN -snd) is generated", () => {
    expect(textFieldOf("chart-snd-obstrn-snd")).toBeDefined();
  });
});

describe("ThemeFonts.all puts every text layer on one stack", () => {
  // The shared `set` declares only three source layers, so it builds no chart
  // text at all. Name the text-bearing classes, shorthand (SOUNDG, LIGHTS) and
  // named (SEAARE, LNDMRK) alike.
  const textSet: ChartSet = {
    ...set,
    vector_layers: ["DEPARE", "SOUNDG", "LIGHTS", "SEAARE", "LNDMRK", "BOYLAT", "WRECKS"].map((id) => ({
      id,
      minzoom: 0,
      maxzoom: 16,
      fields: {},
    })),
  };
  const textFonts = (palette: string) =>
    buildStyle([textSet], { ...DEFAULT_SETTINGS, palette: palette as typeof DEFAULT_SETTINGS.palette })
      .layers.filter((l) => l.type === "symbol" && l.layout?.["text-font"] !== undefined)
      .map((l) => [l.id, (l.layout as Record<string, unknown>)["text-font"]] as const);

  test("modern-paper-2: every text layer, shorthand and basemap included", () => {
    const fonts = textFonts("modern-paper-2");
    expect(fonts.map(([id]) => id)).toContain("world-places");
    expect(fonts.length).toBeGreaterThan(5);
    for (const [, font] of fonts) expect(font).toEqual(["Termes Chart Italic"]);
  });

  test("a theme without it keeps its per-role fonts", () => {
    const fonts = new Map(textFonts("paper2"));
    expect(fonts.get("world-places")).not.toEqual(["Termes Chart Italic"]);
  });
});

describe("showOsmOnLand washes every opaque land-area fill, not just LNDARE", () => {
  // Built-up land features (LNDMRK, SILTNK, …) wash too, or their solid
  // AC(CHBRN) fills would hide the basemap the setting reveals.
  const landSet: ChartSet = {
    ...set,
    vector_layers: ["LNDARE", "LNDMRK", "SILTNK", "PRDARE"].map((id) => ({ id, minzoom: 0, maxzoom: 16, fields: {} })),
  };
  const opacity = (on: boolean, id: string) =>
    (buildStyle([landSet], { ...DEFAULT_SETTINGS, showOsmOnLand: on }).layers.find((l) => l.id === id)!.paint as
      Record<string, unknown>)["fill-opacity"];

  // SCAMIN-gated classes have the base opacity inside a zoom fade, as what each
  // stop shows (`["case", shown, base, 0]`), so look for it there.
  const washed = (v: unknown, alpha: number) => v === alpha || JSON.stringify(v).includes(`],${alpha},0]`);

  test("LNDARE takes the land wash", () => {
    expect(washed(opacity(true, "chart-dk-lndare"), LAND_WASH_OPACITY)).toBe(true);
    expect(opacity(false, "chart-dk-lndare")).toBe(1);
  });

  test.each(["chart-dk-lndmrk-fill", "chart-dk-siltnk-fill", "chart-dk-prdare-fill"])(
    "%s takes the lighter structure wash",
    (id) => {
      expect(washed(opacity(true, id), LAND_FEATURE_WASH_OPACITY)).toBe(true);
      expect(washed(opacity(false, id), LAND_FEATURE_WASH_OPACITY)).toBe(false);
    },
  );

  test("the structure wash is lighter than the land wash it sits on", () => {
    expect(LAND_FEATURE_WASH_OPACITY).toBeLessThan(LAND_WASH_OPACITY);
    expect(LAND_FEATURE_WASH_OPACITY).toBeGreaterThan(0);
  });
});

describe("inland water and the shore", () => {
  const ids = ["world-water", "world-waterways", "world-coast-band", "world-coastline"];
  const vis = (s: ReturnType<typeof buildStyle>, id: string) =>
    (s.layers.find((l) => l.id === id) as { layout: { visibility: string } }).layout.visibility;

  test("hidden for a theme without the fields, shown for coastal", () => {
    expect(basemapColors(DEFAULT_SETTINGS.palette).water).toBeUndefined();
    for (const id of ids) expect(vis(style, id)).toBe("none");
    const coastal = buildStyle([set], { ...DEFAULT_SETTINGS, palette: "coastal" });
    for (const id of ids) expect(vis(coastal, id)).toBe("visible");
  });

  test("the water fill never paints the sea", () => {
    const water = style.layers.find((l) => l.id === "world-water")!;
    const f = featureFilter((water as { filter: unknown }).filter as never);
    const hit = (kind: string) => f.filter({ zoom: 10 }, { type: 3, properties: { kind } } as never);
    expect(hit("lake")).toBe(true);
    expect(hit("water")).toBe(true);
    expect(hit("ocean")).toBe(false);
    expect(hit("swimming_pool")).toBe(false);
  });
});
