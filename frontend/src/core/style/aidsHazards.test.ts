import { describe, expect, test } from "bun:test";
import { createPropertyExpression } from "@maplibre/maplibre-gl-style-spec";
import { aidsHazardsAreaLayers, aidsHazardsSymbolLayers } from "./aidsHazards";
import { isAtonIconCandidate } from "./atonIcons";
import { paletteColors } from "./colors";
import { poly, type AddLayer, type ChartLayer } from "./expr";
import { DEFAULT_SETTINGS } from "./settings";

// WRECKS' icon-image/text-field pick (ochartsng (GPLv2)
// S52CondRules.cpp:525-616): a baked `sym`
// (wreck-non-dangerous/wreck-hull_showing, foul) wins; otherwise depth_value
// picks DANGER51/52, with 'Wk' alongside. chartcore always bakes depth_value:
// the VALSOU, or its own CATWRK/WATLEV default when that is absent. Keyed on
// `!has(sym)`, not `has(VALSOU)`, so a wreck with neither still gets a symbol.

function wrecksSymLayer(): ChartLayer {
  let layer: ChartLayer | undefined;
  const add: AddLayer = (_prio, sourceLayer, l) => {
    if (sourceLayer === "WRECKS" && l.id.endsWith("-wrecks-sym")) layer = l;
  };
  aidsHazardsSymbolLayers(add, "chart", DEFAULT_SETTINGS);
  if (!layer) throw new Error("chart-wrecks-sym layer not emitted");
  return layer;
}

const iconSpec = {
  type: "string",
  "property-type": "data-driven",
  expression: { interpolated: false, parameters: ["zoom", "feature"] },
} as const;
const textSpec = {
  type: "formatted",
  "property-type": "data-driven",
  expression: { interpolated: false, parameters: ["zoom", "feature"] },
} as const;
const numberSpec = {
  type: "number",
  "property-type": "data-driven",
  expression: { interpolated: false, parameters: ["zoom", "feature"] },
} as const;

function evalIcon(expr: unknown, props: Record<string, unknown>): string {
  const r = createPropertyExpression(expr as never, iconSpec as never);
  if (r.result === "error") throw new Error(r.value.map((e) => e.message).join("; "));
  return r.value.evaluate({ zoom: 12 } as never, { properties: props } as never) as unknown as string;
}

function evalText(expr: unknown, props: Record<string, unknown>): string {
  const r = createPropertyExpression(expr as never, textSpec as never);
  if (r.result === "error") throw new Error(r.value.map((e) => e.message).join("; "));
  const formatted = r.value.evaluate({ zoom: 12 } as never, { properties: props } as never) as unknown as {
    toString(): string;
  };
  return formatted.toString();
}

function evalNumber(expr: unknown, props: Record<string, unknown>): number {
  const r = createPropertyExpression(expr as never, numberSpec as never);
  if (r.result === "error") throw new Error(r.value.map((e) => e.message).join("; "));
  return r.value.evaluate({ zoom: 12 } as never, { properties: props } as never) as unknown as number;
}

describe("WRECKS symbol pick — every variant gets some icon, none get icon-less text", () => {
  const layer = wrecksSymLayer();
  const icon = layer.layout!["icon-image"];
  const text = layer.layout!["text-field"];

  test("a baked sym (CATWRK/WATLEV resolved) draws the sym, no 'Wk' text", () => {
    const props = { sym: "wreck-non-dangerous" };
    expect(evalIcon(icon, props)).toBe("wreck-non-dangerous");
    expect(evalText(text, props)).toBe("");
  });

  test("VALSOU present, no sym: DANGER51/52 by depth, plus 'Wk'", () => {
    const shallow = { VALSOU: 3, depth_value: 3 };
    expect(evalIcon(icon, shallow)).toBe("DANGER51");
    expect(evalText(text, shallow)).toBe("Wk");

    const deep = { VALSOU: 10, depth_value: 10 };
    expect(evalIcon(icon, deep)).toBe("DANGER52");
    expect(evalText(text, deep)).toBe("Wk");
  });

  test("no sym and no VALSOU still gets DANGER51/52 + 'Wk', via chartcore's always-baked depth_value fallback", () => {
    const props = { depth_value: -15 }; // chartcore's CATWRK/WATLEV-fallback default
    expect(evalIcon(icon, props)).not.toBe("");
    expect(evalIcon(icon, props)).toBe("DANGER51");
    expect(evalText(text, props)).toBe("Wk");
  });

  test("isolated-danger promotion still wins over everything, with no 'Wk' text", () => {
    const props = { depth_value: 3, encl_drval1: 10, sym: "wreck-non-dangerous", VALSOU: 3 };
    expect(evalIcon(icon, props)).toBe("ISODGR51");
    expect(evalText(text, props)).toBe("");
  });

  // A wreck of unknown depth (QUASOU=7) wears the dangerous-wreck symbol, which
  // is also what the CATWRK default does.
  test("QUASOU=7 wears wreck-dangerous, outranking any baked sym", () => {
    const props = { quasou7: 1, sym: "wreck-hull_showing", depth_value: -15 };
    expect(evalIcon(icon, props)).toBe("wreck-dangerous");
  });

  test("a QUASOU=7 wreck that would otherwise promote gets wreck-dangerous, not ISODGR51", () => {
    // The danger arm is written first, but WRECKS' own predicate already vetoes
    // on quasou7 (isolatedDanger.ts: a wreck of unknown depth is not an
    // isolated danger), so the two arms cannot both be live.
    const props = { quasou7: 1, depth_value: 3, encl_drval1: 10, VALSOU: 3 };
    expect(evalIcon(icon, props)).toBe("wreck-dangerous");
  });
});

// A small light with a baked `sym` (flare/QUESMRK1: VALNMR<10, or directional;
// chartcore derive/lights.rs) draws its S-52 symbol from chartcore's icon
// catalogue (`sym` = `light/<colourword>`). One loader and one id namespace;
// ids are palette-neutral and the theme supplies the colour (colors.ts's
// `iconRoleColors` -> atonIcons.ts's role substitution).
function lightsSymLayer(settings = DEFAULT_SETTINGS): ChartLayer {
  let layer: ChartLayer | undefined;
  const add: AddLayer = (_prio, sourceLayer, l) => {
    if (sourceLayer === "LIGHTS" && l.id.endsWith("-lights-sym")) layer = l;
  };
  aidsHazardsSymbolLayers(add, "chart", settings, 1);
  if (!layer) throw new Error("chart-lights-sym layer not emitted");
  return layer;
}

describe("-lights-sym: one chartcore id, unchanged by the palette", () => {
  test("a chartcore `light/<colourword>` key passes through unchanged", () => {
    const icon = lightsSymLayer().layout!["icon-image"];
    expect(evalIcon(icon, { sym: "light/red" })).toBe("light/red");
  });

  test("QUESMRK1 is not special-cased into a second loader's namespace", () => {
    const icon = lightsSymLayer().layout!["icon-image"];
    expect(evalIcon(icon, { sym: "QUESMRK1" })).toBe("QUESMRK1");
  });

  test("dusk and night emit exactly the day id, and it is loadable", () => {
    for (const palette of ["modern-paper-2-night-dim", "modern-paper-2-night-red"] as const) {
      const icon = lightsSymLayer({ ...DEFAULT_SETTINGS, palette }).layout!["icon-image"];
      for (const sym of ["light/generic", "light/yellow", "QUESMRK1"]) {
        const id = evalIcon(icon, { sym });
        expect(id).toBe(sym);
        // The id the style emits is one the loader will fetch.
        expect(isAtonIconCandidate(id as string)).toBe(true);
      }
    }
  });
});

// `-lights-star`: the position star for lights that draw no icon of their own
// (all-round range ring, sector arc). chartcore bakes the pick as `sym_star`
// (derive/lights.rs); this layer draws it, centred and upright. It must stay
// separate from `-lights-sym`, which rotates and offsets its icon.
describe("-lights-star: the ring/arc position star", () => {
  function lightsStarLayer(settings = DEFAULT_SETTINGS): ChartLayer {
    let layer: ChartLayer | undefined;
    const add: AddLayer = (_prio, sourceLayer, l) => {
      if (sourceLayer === "LIGHTS" && l.id.endsWith("-lights-star")) layer = l;
    };
    aidsHazardsSymbolLayers(add, "chart", settings, 1);
    if (!layer) throw new Error("chart-lights-star layer not emitted");
    return layer;
  }

  test("draws chartcore's baked `sym_star`, unchanged, gated on it", () => {
    const layer = lightsStarLayer();
    expect(layer.filter).toEqual(["has", "sym_star"]);
    for (const sym_star of ["light-major", "light-minor"]) {
      expect(evalIcon(layer.layout!["icon-image"], { sym_star })).toBe(sym_star);
      // and the id is one the on-demand /api/icons loader will fetch
      expect(isAtonIconCandidate(sym_star)).toBe(true);
    }
  });

  test("centred and upright — no flare rotation, offset or anchor", () => {
    // The star needs none of these; `-lights-sym` declares all three.
    // `icon-anchor` absent = MapLibre's "center", which is also where chartcore
    // anchors free-standing artwork.
    const layout = lightsStarLayer().layout!;
    expect(layout["icon-rotate"]).toBeUndefined();
    expect(layout["icon-offset"]).toBeUndefined();
    expect(layout["icon-anchor"]).toBeUndefined();
  });

  test("hidden with the rest of the lights when showLights is off", () => {
    expect(lightsStarLayer().layout!.visibility).toBe("visible");
    expect(lightsStarLayer({ ...DEFAULT_SETTINGS, showLights: false }).layout!.visibility).toBe(
      "none",
    );
  });
});

// `icon-rotate`: ORIENT wins outright; otherwise the middle of the sector;
// otherwise a fixed angle per colour, the common case. COLOUR arrives as a
// string (chartcore's `AttrValue::StrList`); a number works too.
describe("-lights-sym: icon-rotate", () => {
  const rotate = () => lightsSymLayer().layout!["icon-rotate"];

  test("ORIENT present: used directly, sector/colour ignored", () => {
    expect(evalNumber(rotate(), { sym: "light/red", ORIENT: 123.4 })).toBe(123.4);
    expect(evalNumber(rotate(), { sym: "light/red", ORIENT: 123.4, SECTR1: 10, SECTR2: 20, COLOUR: "3" })).toBe(
      123.4,
    );
  });

  test("SECTR1/SECTR2 present, no ORIENT: the sector bisector ((SECTR2-SECTR1)/2 + SECTR1)", () => {
    expect(evalNumber(rotate(), { sym: "light/generic", SECTR1: 10, SECTR2: 20 })).toBe(15);
    // sweep wraps through 0/360 when SECTR2 < SECTR1: (10-350+360)/2 + 350 = 360
    expect(evalNumber(rotate(), { sym: "light/generic", SECTR1: 350, SECTR2: 10 })).toBe(360);
  });

  test("no ORIENT/SECTR, COLOUR red (numeric 3 or string \"3\"): 65", () => {
    expect(evalNumber(rotate(), { sym: "light/red", COLOUR: 3 })).toBe(65);
    expect(evalNumber(rotate(), { sym: "light/red", COLOUR: "3" })).toBe(65);
  });

  test("no ORIENT/SECTR, COLOUR green (numeric 4 or string \"4\"): 25", () => {
    expect(evalNumber(rotate(), { sym: "light/green", COLOUR: 4 })).toBe(25);
    expect(evalNumber(rotate(), { sym: "light/green", COLOUR: "4" })).toBe(25);
  });

  test("no ORIENT/SECTR, no COLOUR (or any other colour, or a multi-colour list): 45", () => {
    expect(evalNumber(rotate(), { sym: "light/generic" })).toBe(45);
    expect(evalNumber(rotate(), { sym: "light/yellow", COLOUR: "1" })).toBe(45);
    // Multi-colour list, comma-joined (chartcore's join_list): matches neither
    // the "3" nor "4" check, same as the reference.
    expect(evalNumber(rotate(), { sym: "light/generic", COLOUR: "1,3" })).toBe(45);
  });
});

// The restricted-group boundary `bcol` match (PRIO.RESTRICTED_BOUNDARY): each
// colour needs its own arm, or it silently falls through to the CHMGD default.
function restrictedBdyLayer(): ChartLayer {
  let layer: ChartLayer | undefined;
  const add: AddLayer = (_prio, sourceLayer, l) => {
    if (sourceLayer === "FAIRWY" && l.id.endsWith("-bdy")) layer = l;
  };
  aidsHazardsAreaLayers(add, "chart", DEFAULT_SETTINGS);
  if (!layer) throw new Error("chart-fairwy-bdy layer not emitted");
  return layer;
}

function pilbopBdyLayer(): ChartLayer {
  let layer: ChartLayer | undefined;
  const add: AddLayer = (_prio, sourceLayer, l) => {
    if (sourceLayer === "PILBOP" && l.id.endsWith("-bdy")) layer = l;
  };
  aidsHazardsAreaLayers(add, "chart", DEFAULT_SETTINGS);
  if (!layer) throw new Error("chart-pilbop-bdy layer not emitted");
  return layer;
}

describe("restricted-group boundary bcol -> line-color match", () => {
  const colorSpec = {
    type: "color",
    "property-type": "data-driven",
    expression: { interpolated: true, parameters: ["zoom", "feature"] },
  } as const;

  function evalColor(expr: unknown, props: Record<string, unknown>): unknown {
    const r = createPropertyExpression(expr as never, colorSpec as never);
    if (r.result === "error") throw new Error(r.value.map((e) => e.message).join("; "));
    return r.value.evaluate({ zoom: 12 } as never, { properties: props } as never);
  }

  test("every bcol token this group actually emits resolves to its own colour, not the CHMGD default", () => {
    const C = paletteColors(DEFAULT_SETTINGS.palette);
    const lineColor = restrictedBdyLayer().paint!["line-color"];
    const cases: [string, string][] = [
      ["CHMGF", C.CHMGF],
      ["TRFCD", C.TRFCD],
      ["CHGRD", C.CHGRD], // FAIRWY/MARCUL (always), PIPARE (benign case)
      ["CHBLK", C.CHBLK], // FERYRT's CATFRY=2 case
      ["TRFCF", C.TRFCF], // PILBOP's own Plain-row dash colour
      ["CHMGD", C.CHMGD], // the default itself: RESARE, FERYRT's other case, …
    ];
    for (const [bcol, expected] of cases) {
      expect(evalColor(lineColor, { bcol })).toEqual(evalColor(expected, {}));
    }
  });

  test("filter is poly, not '!= Point' — MARCUL/FERYRT also have a Line row (./waterways.ts), which must not double-draw here", () => {
    expect(restrictedBdyLayer().filter).toEqual(poly);
    expect(pilbopBdyLayer().filter).toEqual(poly);
  });
});

// FAIRWY's centred symbol is the one member of the restricted-group symbol loop
// whose LUP passes a bearing to the symbol: `SY(FAIRWY51,ORIENT)` (TRAFIC 1-3)
// / `SY(FAIRWY52,ORIENT)` (TRAFIC 4), chartsymbols.xml RCID 32090-32093.
// chartcore only bakes `sym` when ORIENT is present
// (derive::restricted::fairway_sym), and ORIENT reaches the tile untouched, so
// the style must rotate the icon.
function symLayer(cls: string): ChartLayer {
  let layer: ChartLayer | undefined;
  const add: AddLayer = (_prio, sourceLayer, l) => {
    if (sourceLayer === cls && l.id.endsWith("-sym")) layer = l;
  };
  aidsHazardsSymbolLayers(add, "chart", DEFAULT_SETTINGS);
  if (!layer) throw new Error(`chart-${cls.toLowerCase()}-sym layer not emitted`);
  return layer;
}

describe("FAIRWY centred symbol honours ORIENT", () => {
  test("icon-rotate reads ORIENT straight through (both TRAFIC branches)", () => {
    const rotate = symLayer("FAIRWY").layout!["icon-rotate"];
    expect(evalNumber(rotate, { sym: "FAIRWY51", ORIENT: 135 })).toBe(135);
    expect(evalNumber(rotate, { sym: "FAIRWY52", ORIENT: 47.5 })).toBe(47.5);
    // no ORIENT means no baked `sym` either, so nothing draws, but the
    // expression must still evaluate
    expect(evalNumber(rotate, { sym: "FAIRWY51" })).toBe(0);
  });

  test("rotation is map-aligned — ORIENT is a true bearing, not a screen angle", () => {
    expect(symLayer("FAIRWY").layout!["icon-rotation-alignment"]).toBe("map");
  });

  test("the rest of the restricted-symbol loop stays unrotated", () => {
    for (const cls of ["RESARE", "ACHARE", "CTNARE", "CTSARE", "FERYRT", "PILBOP"]) {
      expect(symLayer(cls).layout!["icon-rotate"]).toBeUndefined();
      expect(symLayer(cls).layout!["icon-rotation-alignment"]).toBeUndefined();
    }
  });
});
