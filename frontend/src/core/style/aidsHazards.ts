// ATON, non-sectored lights, wrecks/obstructions/underwater rocks, and the
// restricted/cautionary area group. S52CondRules.cpp, S57Object.cpp and
// S52TextParser.cpp below are files of ochartsng (GPLv2).
// Two builders because draw order interleaves with the depth and land layers:
// areaLayers goes in the DPRI-4 fill/boundary/line bands, symbolLayers sits on
// top; both name their bands via `PRIO` (./expr.ts), not splice order.

import { createPropertyExpression } from "@maplibre/maplibre-gl-style-spec";
import type { ExpressionSpecification as Expr } from "maplibre-gl";
import { haloPaint, paletteColors, themeFonts, type S52Table } from "./colors";
import { line, point, poly, PRIO, soundingText, TEXT_FONT, type AddLayer } from "./expr";
import { isolatedDangerExpr } from "./isolatedDanger";
import { SECTOR_GATE_SOURCE_LAYER, SECTOR_GATE_SUFFIX } from "./sectorGate";
import type { ChartSettings } from "./settings";

export const noIcon = { "icon-allow-overlap": true, "icon-ignore-placement": true } as const;

/**
 * Restricted-group classes whose LUP writes `SY(<sym>,ORIENT)`. FAIRWY is the
 * only one.
 */
const ORIENTED_SYM: ReadonlySet<string> = new Set(["FAIRWY"]);

/** ORIENT as a map-aligned `icon-rotate` (true bearing, must follow the map).
 * `coalesce` because a fairway with no ORIENT gets no `sym` baked at all, but
 * the expression still has to evaluate. */
const ORIENT_ROTATE = {
  "icon-rotate": ["coalesce", ["get", "ORIENT"], 0] as Expr,
  "icon-rotation-alignment": "map",
} as const;

/**
 * `icon-rotate` for the light flare/QUESMRK1 icon: along ORIENT if the light
 * has one, else down the middle of its sector, else fanned out by colour so
 * that a red and a green light on one spot stay apart.
 */
export const LIGHT_ICON_ROTATE: Expr = [
  "case",
  ["has", "ORIENT"],
  ["get", "ORIENT"],
  ["all", ["has", "SECTR1"], ["has", "SECTR2"]],
  [
    "+",
    ["get", "SECTR1"],
    // half the sweep, which may cross north
    ["/", ["%", ["+", ["-", ["get", "SECTR2"], ["get", "SECTR1"]], 360], 360], 2],
  ],
  ["match", ["to-string", ["get", "COLOUR"]], "3", 65, "4", 25, 45],
];

const LIGHT_ROTATE_PROP_SPEC = {
  type: "number",
  "property-type": "data-driven",
  expression: { interpolated: false, parameters: ["zoom", "feature"] },
} as const;

const compiledLightIconRotate = (() => {
  const r = createPropertyExpression(LIGHT_ICON_ROTATE as never, LIGHT_ROTATE_PROP_SPEC as never);
  if (r.result === "error") throw new Error(r.value.map((e) => e.message).join("; "));
  return r.value;
})();

/**
 * `LIGHT_ICON_ROTATE` evaluated directly, so the info-panel light icon
 * (`../info/ChartSpriteIcon.tsx`) rotates off the same expression the map uses.
 * `zoom` is a dummy.
 */
export function lightFlareRotationDeg(props: Record<string, unknown>): number {
  return compiledLightIconRotate.evaluate({ zoom: 12 } as never, {
    properties: props,
  } as never) as unknown as number;
}

// Symbol names are palette-neutral: chartcore serves one SVG per symbol, and
// the client substitutes the theme's colours before rasterising
// (../style/atonIcons.ts).

// The isolated-danger predicate lives in ./isolatedDanger.ts, shared with the
// info panel (../info/chartProvider.ts). WRECKS' variant adds the QUASOU=7 gate
// (S52CondRules.cpp:591).
function isDanger(safety: number): Expr {
  return isolatedDangerExpr("OBSTRN", safety);
}

function wreckDanger(safety: number): Expr {
  return isolatedDangerExpr("WRECKS", safety);
}

/** LS(DASH,w,·) = 3w/w, S57Object.cpp:389-393. */
export const RESTRICTED_BOUNDARY_DASH: [number, number] = [3, 1];

/**
 * The restricted/cautionary area boundary (RESARE, CTNARE, MIPARE, …): the
 * LUP's `LC`/`LS` degraded to a `bcol`/`bwid` dash. Exported so an overlay
 * portraying a comparable area (features/notices: a firing area is a MIPARE)
 * draws the chart's own line. `bcol` defaults to the baked chart fact; a caller
 * with no baked `bcol` passes an expression yielding the S-52 colour token its
 * class would bake.
 */
export function restrictedBoundaryPaint(
  C: S52Table,
  bcol: Expr = ["get", "bcol"],
  bwid: Expr = ["coalesce", ["get", "bwid"], 2],
) {
  return {
    "line-color": [
      "match", bcol,
      "CHMGF", C.CHMGF,
      "TRFCD", C.TRFCD,
      // Every token chartcore can bake needs an arm here, or it falls through
      // to CHMGD.
      "CHGRD", C.CHGRD,
      "CHBLK", C.CHBLK,
      // TRFCF: PILBOP's Plain-row dash colour (`LS(DASH,2,TRFCF)`), a distinct
      // token from TRFCD. Also TSEZNE's area fill colour; PILBOP's LUP uses it
      // for a line.
      "TRFCF", C.TRFCF,
      C.CHMGD,
    ] as Expr,
    "line-width": bwid,
    "line-dasharray": RESTRICTED_BOUNDARY_DASH,
  };
}

export function aidsHazardsAreaLayers(
  add: AddLayer,
  source: string,
  settings: ChartSettings,
): void {
  const C = paletteColors(settings.palette);
  const safety = settings.safetyContour;

  // Hazard area fills: chart-fact fill token, danger forces DEPVS.
  for (const [cls, id, danger] of [
    ["OBSTRN", "obstrn", isDanger(safety)],
    ["WRECKS", "wrecks", wreckDanger(safety)],
  ] as const) {
    add(PRIO.HAZARD_FILL, cls, {
      id: `${source}-${id}-fill`,
      type: "fill",
      filter: poly,
      paint: {
        "fill-color": [
          "case",
          danger, C.DEPVS,
          ["match", ["get", "fill"], "chbrn", C.CHBRN, "depit", C.DEPIT, C.DEPVS],
        ],
        "fill-opacity": ["case", ["any", danger, ["has", "fill"]], 1, 0],
      },
    }, danger);
  }

  // Restricted-group boundaries: LC/LS degraded to a bcol/bwid dash.
  // TSSCRS/TSSRON/TSSLPT are deliberately excluded (no LC/LS in their LUP).
  // `filter: poly` (not `!= Point`) matters: MARCUL/FERYRT also have a Line row
  // (./waterways.ts) that a looser filter would draw twice.
  for (const cls of [
    "RESARE", "ACHARE", "CTNARE", "MIPARE", "DMPGRD", "CBLARE", "PIPARE", "ISTZNE", "PRCARE",
    "FAIRWY", "MARCUL", "CTSARE", "FERYRT", "PILBOP", "FSHFAC",
  ] as const) {
    add(PRIO.RESTRICTED_BOUNDARY, cls, {
      id: `${source}-${cls.toLowerCase()}-bdy`,
      type: "line",
      filter: poly,
      paint: restrictedBoundaryPaint(C),
    });
  }

  // OBSTRN line hazards: dott/dash pair cross-faded by opacity so the
  // safety-contour change stays paint-only (danger forces dott).
  const obsDanger = isDanger(safety);
  const obsLineDott: Expr = ["any", obsDanger, ["==", ["get", "lsty"], "dott"]];
  add(PRIO.HAZARD_LINE, "OBSTRN", {
    id: `${source}-obstrn-line-dott`,
    type: "line",
    filter: line,
    paint: {
      "line-color": C.CHBLK,
      "line-width": 2,
      "line-dasharray": [1, 2], // DOTT, S57Object.cpp:394-400
      "line-opacity": ["case", obsLineDott, 1, 0],
    },
  }, obsDanger);
  add(PRIO.HAZARD_LINE, "OBSTRN", {
    id: `${source}-obstrn-line-dash`,
    type: "line",
    filter: line,
    paint: {
      "line-color": C.CHBLK,
      "line-width": 2,
      "line-dasharray": [3, 1],
      "line-opacity": ["case", obsLineDott, 0, 1],
    },
  }, obsDanger);

  // Hazard area boundaries: dott/dash/sold triple per class, danger forces
  // dotted CHBLK (official ISODGR treatment suppresses the styled edge).
  for (const [cls, id, danger] of [
    ["OBSTRN", "obstrn", obsDanger],
    ["WRECKS", "wrecks", wreckDanger(safety)],
  ] as const) {
    const is = (style: string): Expr => ["==", ["get", "lsty"], style];
    add(PRIO.HAZARD_LINE, cls, {
      id: `${source}-${id}-edge-dott`,
      type: "line",
      filter: poly,
      paint: {
        "line-color": ["case", danger, C.CHBLK, cls === "WRECKS" ? C.CSTLN : C.CHBLK],
        "line-width": 2,
        "line-dasharray": [1, 2],
        "line-opacity": ["case", ["any", danger, is("dott")], 1, 0],
      },
    }, danger);
    add(PRIO.HAZARD_LINE, cls, {
      id: `${source}-${id}-edge-dash`,
      type: "line",
      filter: poly,
      paint: {
        "line-color": C.CSTLN,
        "line-width": 2,
        "line-dasharray": [3, 1],
        "line-opacity": ["case", ["all", ["!", danger], is("dash")], 1, 0],
      },
    }, danger);
    add(PRIO.HAZARD_LINE, cls, {
      id: `${source}-${id}-edge-sold`,
      type: "line",
      filter: poly,
      paint: {
        "line-color": C.CSTLN,
        "line-width": 2,
        "line-opacity": ["case", ["all", ["!", danger], is("sold")], 1, 0],
      },
    }, danger);
  }
}

export function aidsHazardsSymbolLayers(
  add: AddLayer,
  source: string,
  settings: ChartSettings,
): void {
  const C = paletteColors(settings.palette);
  const safety = settings.safetyContour;
  const obsDanger = isDanger(safety);
  const wrkDanger = wreckDanger(safety);
  // ATON OBJNAM label in italic, like the names of waters: our choice, not a
  // chart rule.
  const nameItalic = themeFonts(settings.palette).italic ?? TEXT_FONT;
  const halo = haloPaint(settings.palette);

  // Restricted-group centred symbols (points + derived label points). TSSLPT
  // has its own layer below (it needs a conditional icon-rotate that is wrong
  // for every other class here). MARCUL/PILBOP's `-sym`/`-sym-cs` never match
  // (their `sym`/`sym_cs` are always absent), which is harmless.
  for (const cls of [
    "RESARE", "ACHARE", "CTNARE", "MIPARE", "DMPGRD", "CBLARE", "PIPARE",
    "TSSCRS", "TSSRON", "ISTZNE", "PRCARE",
    "FAIRWY", "MARCUL", "CTSARE", "FERYRT", "PILBOP", "FSHFAC",
  ] as const) {
    add(PRIO.SYM_RESTRICTED, cls, {
      id: `${source}-${cls.toLowerCase()}-sym`,
      type: "symbol",
      filter: ["all", point, ["has", "sym"]],
      layout: {
        "icon-image": ["get", "sym"],
        ...(ORIENTED_SYM.has(cls) ? ORIENT_ROTATE : {}),
        ...noIcon,
      },
    });
    add(PRIO.SYM_RESTRICTED, cls, {
      id: `${source}-${cls.toLowerCase()}-sym-cs`,
      type: "symbol",
      filter: ["all", point, ["has", "sym_cs"]],
      // A nudge, not a separation: the class symbol and stacked RESTRN01 symbol
      // are meant to overlap.
      layout: { "icon-image": ["get", "sym_cs"], "icon-offset": [8, 0], ...noIcon },
    });
  }

  // OBSTRN and UWTROC share the layer shape.
  for (const cls of ["OBSTRN", "UWTROC"] as const) {
    const id = cls.toLowerCase();
    add(PRIO.SYM_HAZARD, cls, {
      id: `${source}-${id}-sym`,
      type: "symbol",
      filter: point,
      layout: {
        // Danger promotion replaces the chart-fact symbol, as S-52 asks (in the
        // reference ISODGR51 is dead code). `has` guard, not coalesce: concat
        // over a missing attribute would error.
        "icon-image": [
          "case",
          obsDanger, "ISODGR51",
          ["has", "sym"], ["get", "sym"],
          "",
        ],
        ...noIcon,
      },
    }, obsDanger);
  }

  // WRECKS points: danger, then baked symbol, then depth-based DANGER51/52.
  // Keyed on `sym`'s absence, not `VALSOU`'s presence, so a wreck with neither
  // still draws.
  add(PRIO.SYM_HAZARD, "WRECKS", {
    id: `${source}-wrecks-sym`,
    type: "symbol",
    filter: point,
    layout: {
      "icon-image": [
        "case",
        wrkDanger, "ISODGR51",
        // QUASOU=7 ("depth unknown") wears the full dangerous-wreck symbol.
        ["to-boolean", ["get", "quasou7"]], "wreck-dangerous",
        ["has", "sym"], ["get", "sym"],
        ["<", ["get", "depth_value"], safety],
        "DANGER51",
        "DANGER52",
      ],
      // TX('Wk',…) group 21, S52CondRules.cpp:616: plain sans (chart shorthand,
      // not a proper name), small like the reference's rather than MapLibre's
      // 16px default.
      "text-field": [
        "case",
        ["all", ["!", ["has", "sym"]], ["!", wrkDanger]],
        "Wk",
        "",
      ],
      "text-font": TEXT_FONT,
      "text-size": 10,
      "text-offset": [1.2, 0.6],
      "text-optional": true,
      ...noIcon,
    },
    // No halo: chart shorthand draws unglowed (haloPaint's docstring).
    paint: { "text-color": C.CHBLK },
  }, wrkDanger);

  // CSQUAPNT01 positional-accuracy markers.
  for (const [cls, danger] of [
    ["OBSTRN", obsDanger],
    ["UWTROC", obsDanger],
    ["WRECKS", wrkDanger],
  ] as const) {
    add(PRIO.SYM_HAZARD, cls, {
      id: `${source}-${cls.toLowerCase()}-sym-pos`,
      type: "symbol",
      filter: ["has", "sym_pos"],
      layout: { "icon-image": ["get", "sym_pos"], ...noIcon },
    }, danger);
  }

  // Hazard VALSOU soundings; colour vs safetyDepth like SOUNDG, suppressed
  // under danger.
  for (const [cls, danger] of [
    ["OBSTRN", obsDanger],
    ["UWTROC", obsDanger],
    ["WRECKS", wrkDanger],
  ] as const) {
    add(PRIO.SYM_HAZARD, cls, {
      id: `${source}-${cls.toLowerCase()}-snd`,
      type: "symbol",
      filter: ["==", ["get", "snd"], true],
      layout: {
        "text-field": soundingText(["get", "VALSOU"]),
        "text-size": 12,
        "text-font": TEXT_FONT,
        "text-allow-overlap": true,
        "text-ignore-placement": true,
        "text-padding": 0,
        // Visibility rides the "soundings" ENC layer group (groupForLayer).
      },
      paint: {
        "text-color": [
          "case",
          [">=", ["get", "VALSOU"], settings.safetyDepth],
          C.SNDG1,
          C.SNDG2,
        ],
        "text-opacity": ["case", danger, 0, 1],
        // No halo: chart shorthand draws unglowed (haloPaint's docstring).
      },
    }, danger);
  }

  // ATON: topmarks under daymarks under buoys/beacons (DPRI 4 < 7 < 8).
  const sym = "sym_s";
  const lbl = "lbl_s";
  // User-facing scale on top of atonIcons.ts's baked ATON_ICON_SCALE, kept on
  // the layer so a slider drag is a style diff, not a re-decode of the icons.
  // Not applied to hazard/restricted symbols or light annotations.
  const iconSize = settings.atonIconScale;
  for (const [prio, layer, id, withText] of [
    [PRIO.SYM_TOPMAR, "TOPMAR", "topmar", false],
    [PRIO.SYM_DAYMAR, "DAYMAR", "daymar", false],
    [PRIO.SYM_ATON, "ATON", "aton", true],
    // chartcore::mvt::layer_name only folds BOY*/BCN* into shared "ATON"; these
    // four keep their own acronym as source-layer and need their own `add`
    // calls.
    [PRIO.SYM_ATON, "LITVES", "litves", true],
    [PRIO.SYM_ATON, "LITFLT", "litflt", true],
    [PRIO.SYM_ATON, "MORFAC", "morfac", true],
    [PRIO.SYM_ATON, "M_NSYS", "m_nsys", true],
  ] as const) {
    add(prio, layer, {
      id: `${source}-${id}`,
      type: "symbol",
      // TOPMAR simplified: sym_s absent -> hidden (faithful to the reference,
      // which draws no topmarks in simplified mode).
      filter: ["has", sym],
      layout: {
        "icon-image": ["get", sym],
        "icon-size": iconSize,
        "icon-rotate": ["coalesce", ["get", "ORIENT"], 0],
        "icon-rotation-alignment": "map",
        ...noIcon,
        ...(withText
          ? {
              "text-field":
                settings.showText && settings.showAtonText
                  ? ["coalesce", ["get", lbl], ""]
                  : "",
              // TE(…,2,1,2,…,-1,-1,…): right-justified, bottom, offset
              // (-1,-1) chars (S52TextParser.cpp:99-122)
              "text-anchor": "bottom-right" as const,
              "text-offset": [-0.7, -0.5],
              "text-size": 15,
              "text-font": nameItalic,
              "text-optional": true,
            }
          : {}),
      },
      paint: { "text-color": C.CHBLK, ...halo },
    });
  }

  // LIGHTS (topmost; visibility overrides display category).
  const litVis = settings.showLights ? "visible" : ("none" as const);

  // Gate for the custom overlay layer (SectorLightLayer, ./sectorGate.ts):
  // queries every light so one with no adjunct symbol is still tappable.
  // Invisible by opacity, not `visibility: none`, which would make
  // queryRenderedFeatures skip it (MapLibre hit-tests geometry, not alpha).
  add(PRIO.SYM_LIGHTS, SECTOR_GATE_SOURCE_LAYER, {
    id: `${source}${SECTOR_GATE_SUFFIX}`,
    type: "circle",
    filter: point,
    layout: { visibility: litVis },
    paint: { "circle-radius": 8, "circle-opacity": 0 },
  });

  // The flare icon, for lights with no sector or ring; sectors and range rings
  // are drawn by the sector-lights overlay.
  add(PRIO.SYM_LIGHTS, "LIGHTS", {
    id: `${source}-lights-sym`,
    type: "symbol",
    filter: ["has", "sym"],
    layout: {
      "icon-image": ["get", "sym"],
      "icon-size": iconSize,
      "icon-rotate": LIGHT_ICON_ROTATE,
      "icon-rotation-alignment": "map",
      "icon-offset": [0, 2],
      ...noIcon,
      visibility: litVis,
    },
    // A little see-through, so a flare never hides what it lies across.
    paint: { "icon-opacity": 0.75 },
  });
  // -lights-star: position star for lights not marked otherwise (chartcore's
  // `derive::lights::marked_positions`).
  add(PRIO.SYM_LIGHTS, "LIGHTS", {
    id: `${source}-lights-star`,
    type: "symbol",
    filter: ["has", "sym_star"],
    layout: {
      "icon-image": ["get", "sym_star"],
      "icon-size": iconSize,
      ...noIcon,
      visibility: litVis,
    },
  });
  // flood/strip/spot adjunct for all lights, even sectored. `sym_extra` values
  // load through the same styleimagemissing -> installAtonIconLoader path as
  // the ATON symbols.
  add(PRIO.SYM_LIGHTS, "LIGHTS", {
    id: `${source}-lights-extra`,
    type: "symbol",
    filter: ["has", "sym_extra"],
    layout: {
      "icon-image": ["get", "sym_extra"],
      "icon-size": iconSize,
      ...noIcon,
      visibility: litVis,
    },
  });
  // Light descriptions (LITDSN01, baked at ingest). Plain TEXT_FONT, never a
  // theme's italic: chart shorthand like "Fl(2)G.6s" is not a proper name.
  add(PRIO.SYM_LIGHTS, "LIGHTS", {
    id: `${source}-lights-text`,
    type: "symbol",
    filter: ["has", "litdsn"],
    layout: {
      "text-field": ["get", "litdsn"],
      "text-size": 13,
      "text-font": TEXT_FONT,
      "text-anchor": "left",
      "text-offset": [1.2, 0],
      "text-optional": true, // ~ bDeClutterText
      visibility:
        settings.showText && settings.showLightDescriptions && settings.showLights
          ? "visible"
          : "none",
    },
    paint: { "text-color": C.CHBLK, ...halo },
  });
}
