// Every chart object the other modules don't draw — racons, leading lines,
// pontoons, lakes, … — from one tile layer. What each looks like is decided in
// chartcore (derive/objects.rs); here its plain facts are only painted.

import type { ExpressionSpecification as Expr } from "maplibre-gl";
import { noIcon } from "./aidsHazards";
import { haloPaint, paletteColors } from "./colors";
import { LAND_FEATURE_WASH_OPACITY, line, point, poly, PRIO, TEXT_FONT, type AddLayer } from "./expr";
import type { ChartSettings } from "./settings";

/** `derive::objects::LAYER`. */
export const OBJECT_LAYER = "CHTOBJ";

/** The S-57 class of a tile feature: this layer keeps it in `cls`. */
export function objectClass(sourceLayer: string, props: Readonly<Record<string, unknown>>): string {
  return sourceLayer === OBJECT_LAYER && typeof props.cls === "string" ? props.cls : sourceLayer;
}

export const FILL_TOKENS = ["CHBRN", "DEPIT", "DEPVS", "LANDA"] as const;
export const LINE_TOKENS = [
  "CHBLK", "CHGRD", "CHGRF", "CHMGD", "CHMGF", "CSTLN", "LANDF", "TRFCD", "TRFCF",
] as const;

const notPoint: Expr = ["!=", ["geometry-type"], "Point"];

export function objectAreaLayers(add: AddLayer, source: string, settings: ChartSettings): void {
  const C = paletteColors(settings.palette);
  const onLand = settings.showOsmOnLand ? LAND_FEATURE_WASH_OPACITY : 1;
  add(PRIO.INDUSTRIAL_FILL, OBJECT_LAYER, {
    id: `${source}-object-fill`,
    type: "fill",
    filter: ["all", poly, ["has", "fill"]],
    paint: {
      "fill-color": ["match", ["get", "fill"], ...FILL_TOKENS.flatMap((t) => [t, C[t]]), C.CHBRN] as unknown as Expr,
      // water stays water; only land structures let the basemap through
      "fill-opacity": ["match", ["get", "fill"], ["DEPIT", "DEPVS"], 1, onLand],
    },
  });
}

export function objectLineLayers(add: AddLayer, source: string, settings: ChartSettings): void {
  const C = paletteColors(settings.palette);
  add(PRIO.TSS_LINE, OBJECT_LAYER, {
    id: `${source}-object-line`,
    type: "line",
    filter: ["all", notPoint, ["has", "bcol"]],
    paint: {
      "line-color": ["match", ["get", "bcol"], ...LINE_TOKENS.flatMap((t) => [t, C[t]]), C.CHGRD] as unknown as Expr,
      "line-width": ["get", "bwid"],
      "line-dasharray": ["case", ["has", "lsty"], ["literal", [3, 1]], ["literal", [1, 0]]] as unknown as Expr,
    },
  });
}

export function objectSymbolLayers(add: AddLayer, source: string, settings: ChartSettings): void {
  const C = paletteColors(settings.palette);
  const label = {
    "text-size": 11,
    "text-font": TEXT_FONT,
    "text-optional": true,
  };
  const labelPaint = { "text-color": C.CHBLK, ...haloPaint(settings.palette) };

  // Which way a track runs: arrows along the line itself.
  add(PRIO.SYM_STATIONS, OBJECT_LAYER, {
    id: `${source}-object-way`,
    type: "symbol",
    filter: ["all", line, ["has", "way"]],
    layout: {
      "symbol-placement": "line",
      "symbol-spacing": 200,
      "icon-image": ["match", ["get", "way"], "two", "track-arrows", "track-arrow"],
      "icon-rotate": ["case", ["has", "flip"], 180, 0],
      ...noIcon,
    },
  });
  // A line's own label reads along it; its symbol stays upright.
  add(PRIO.SYM_STATIONS, OBJECT_LAYER, {
    id: `${source}-object-line-txt`,
    type: "symbol",
    filter: ["all", line, ["has", "txt"]],
    layout: {
      "symbol-placement": "line",
      "symbol-spacing": 350,
      "text-field": ["get", "txt"],
      "text-offset": [0, -0.9],
      ...label,
    },
    paint: labelPaint,
  });
  add(PRIO.SYM_STATIONS, OBJECT_LAYER, {
    id: `${source}-object-line-sym`,
    type: "symbol",
    filter: ["all", line, ["has", "sym"]],
    layout: {
      "symbol-placement": "line-center",
      "icon-image": ["get", "sym"],
      "icon-rotation-alignment": "viewport",
      ...noIcon,
    },
  });
  add(PRIO.SYM_STATIONS, OBJECT_LAYER, {
    id: `${source}-object-sym`,
    type: "symbol",
    filter: ["all", point, ["any", ["has", "sym"], ["has", "txt"]]],
    layout: {
      "icon-image": ["coalesce", ["get", "sym"], ""],
      "icon-rotate": ["coalesce", ["get", "turn"], 0],
      "icon-rotation-alignment": "map",
      "text-field": ["coalesce", ["get", "txt"], ""],
      "text-anchor": "left",
      "text-offset": ["case", ["has", "sym"], ["literal", [1.3, 0.6]], ["literal", [0, 0]]],
      ...label,
      ...noIcon,
    },
    paint: labelPaint,
  });
  // What stands on the symbol, is written in its ring, or restricts the area.
  add(PRIO.SYM_STATIONS, OBJECT_LAYER, {
    id: `${source}-object-top`,
    type: "symbol",
    filter: ["all", point, ["has", "sym_top"]],
    layout: { "icon-image": ["get", "sym_top"], ...noIcon },
  });
  add(PRIO.SYM_STATIONS, OBJECT_LAYER, {
    id: `${source}-object-inside`,
    type: "symbol",
    filter: ["all", ["any", point, line], ["has", "txt_in"]],
    layout: {
      "text-field": ["get", "txt_in"],
      "text-size": 11,
      "text-font": TEXT_FONT,
      "text-allow-overlap": true,
      "text-ignore-placement": true,
    },
    paint: { "text-color": C.CHMGD },
  });
  add(PRIO.SYM_RESTRICTED, OBJECT_LAYER, {
    id: `${source}-object-sym-cs`,
    type: "symbol",
    filter: ["all", point, ["has", "sym_cs"]],
    layout: { "icon-image": ["get", "sym_cs"], "icon-offset": [16, 0], ...noIcon },
  });
}
