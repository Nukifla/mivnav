// The measure overlay: the line with its ruler marks, its two ends, and the
// reading — a GeoJSON source and six layers, following signalkShips.ts's ensure*/update*
// pattern. See docs/architecture/measure-overlay.md, and note:
// ⚠️ MEASURE_LAYER_IDS MUST stay in MapView.wireMap's ensureOverlays()
// re-hoist list, or a palette/settings restyle makes this overlay vanish.

import type { FeatureCollection } from "geojson";
import type { ExpressionSpecification, GeoJSONSource, Map as MLMap } from "maplibre-gl";
import type { MeasureModel } from "./index";
import { formatRangeStr, padDeg } from "../../core/format";
import { TEXT_FONT } from "../../core/style/expr";
import { haloPaint, overlayColors, type Palette } from "../../core/style/colors";
import { Z, type Overlay } from "../../core/layers/overlay";
import { addLayer } from "../../core/layers/addLayer";
import { along, labelAnchor, ticksOf } from "./geometry";

const SOURCE = "measure";
const CASING_LAYER_ID = "measure-casing";
const LINE_LAYER_ID = "measure-line";
const TICKS_LAYER_ID = "measure-ticks";
const POINTS_CASING_LAYER_ID = "measure-points-casing";
const POINTS_LAYER_ID = "measure-points";
const LABEL_LAYER_ID = "measure-label";

/** Bottom to top. MapView re-hoists in this order, so the order here IS the
 * stacking: the line under its ends, the reading over both. */
export const MEASURE_LAYER_IDS = [
  CASING_LAYER_ID,
  LINE_LAYER_ID,
  TICKS_LAYER_ID,
  POINTS_CASING_LAYER_ID,
  POINTS_LAYER_ID,
  LABEL_LAYER_ID,
] as const;

// Paint properties are fed to WebGL, not the cascade, so `--color-accent`
// can't resolve there — the hex lives in `style/colors.ts`'s `OVERLAY_COLORS`
// instead, same pattern as `layers/route.ts`'s `ROUTE_OVERLAY_COLORS`.

const EMPTY: FeatureCollection = { type: "FeatureCollection", features: [] };

/** Filtered by `kind` and never by geometry type, so an end point can never be
 * mistaken for the label's anchor. `signalkShips.ts` makes the same rule. */
const KIND = { end: "end", leg: "leg", tick: "tick", label: "label" } as const;
const isKind = (kind: string): ExpressionSpecification => ["==", ["get", "kind"], kind];

/** Around the boat the ring clears its symbol. */
const END_RADIUS: ExpressionSpecification = ["case", ["get", "boat"], 19, 7];

const RATIO = 2;
/** One image per colour, so a palette switch only names another. */
const tickImage = (color: string): ExpressionSpecification => [
  "concat",
  "measure-tick-",
  ["case", ["get", "long"], "long-", "short-"],
  color,
];

/** The ruler marks as images: across the line, the same size at every zoom. */
function ensureTickImages(map: MLMap, color: string): void {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(color);
  const rgb = hex ? hex.slice(1, 4).map((h) => Number.parseInt(h, 16)) : [0, 0, 0];
  for (const [name, w] of [["short", 7], ["long", 15]] as const) {
    const id = `measure-tick-${name}-${color}`;
    if (map.hasImage(id)) continue;
    const width = w * RATIO;
    const height = 1.5 * RATIO;
    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < data.length; i += 4) data.set([...rgb, 255], i);
    map.addImage(id, { width, height, data }, { pixelRatio: RATIO });
  }
}

/** Idempotent: (re-)create the source and layers after any style application,
 * seeded with the given palette's colours (recolour later via `applyMeasurePaint`). */
export function ensureMeasureLayers(map: MLMap, palette: Palette): void {
  if (!map.getSource(SOURCE)) map.addSource(SOURCE, { type: "geojson", data: EMPTY });
  const c = overlayColors(palette);

  const layer = (spec: Parameters<MLMap["addLayer"]>[0]) => {
    if (!map.getLayer(spec.id)) addLayer(map, spec);
  };

  ensureTickImages(map, c.accent);

  layer({
    id: CASING_LAYER_ID,
    type: "line",
    source: SOURCE,
    filter: isKind(KIND.leg),
    layout: { "line-cap": "round" },
    paint: { "line-color": c.halo, "line-width": 5.5 },
  });

  layer({
    id: LINE_LAYER_ID,
    type: "line",
    source: SOURCE,
    filter: isKind(KIND.leg),
    layout: { "line-cap": "round" },
    paint: { "line-color": c.accent, "line-width": 2.5 },
  });

  layer({
    id: TICKS_LAYER_ID,
    type: "symbol",
    source: SOURCE,
    filter: isKind(KIND.tick),
    layout: {
      "icon-image": tickImage(c.accent),
      "icon-rotate": ["get", "brg"],
      "icon-rotation-alignment": "map",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
    },
  });

  // Hollow rings: an end is a place you pointed at, and a filled dot would hide
  // the very thing you pointed at.
  layer({
    id: POINTS_CASING_LAYER_ID,
    type: "circle",
    source: SOURCE,
    filter: isKind(KIND.end),
    paint: {
      "circle-radius": ["-", END_RADIUS, 1.5],
      "circle-color": "rgba(0,0,0,0)",
      "circle-stroke-width": 5.5,
      "circle-stroke-color": c.halo,
    },
  });
  layer({
    id: POINTS_LAYER_ID,
    type: "circle",
    source: SOURCE,
    filter: isKind(KIND.end),
    paint: {
      "circle-radius": END_RADIUS,
      "circle-color": "rgba(0,0,0,0)",
      "circle-stroke-width": 2.5,
      "circle-stroke-color": c.accent,
    },
  });

  layer({
    id: LABEL_LAYER_ID,
    type: "symbol",
    source: SOURCE,
    filter: isKind(KIND.label),
    layout: {
      "text-field": [
        "format",
        ["get", "range"],
        {},
        "\n",
        {},
        ["get", "bearing"],
        { "font-scale": 0.75 },
      ],
      "text-font": TEXT_FONT,
      "text-size": 20,
      "text-line-height": 1.05,
      "text-anchor": ["get", "anchor"],
      // Off the line by the longest ruler mark.
      "text-radial-offset": 0.7,
      // The reading must be readable over a wreck symbol and over open water
      // alike, and it must never be dropped for colliding with a buoy's name:
      // it is the answer to the question the user is asking right now.
      "text-allow-overlap": true,
      "text-ignore-placement": true,
    },
    paint: {
      "text-color": c.accent,
      ...haloPaint(palette, c.halo),
    },
  });
}

/** Recolour for a palette switch — a paint-property swap needing no style
 * reload, mirrors `applyRoutePaint`. Guarded per layer for a style-reload
 * beat where a layer is momentarily absent. */
export function applyMeasurePaint(map: MLMap, palette: Palette): void {
  const c = overlayColors(palette);
  const set = (id: string, prop: string, value: unknown) => {
    if (map.getLayer(id)) map.setPaintProperty(id, prop, value);
  };
  set(CASING_LAYER_ID, "line-color", c.halo);
  set(LINE_LAYER_ID, "line-color", c.accent);
  if (map.getLayer(TICKS_LAYER_ID)) {
    ensureTickImages(map, c.accent);
    map.setLayoutProperty(TICKS_LAYER_ID, "icon-image", tickImage(c.accent));
  }
  set(POINTS_CASING_LAYER_ID, "circle-stroke-color", c.halo);
  set(POINTS_LAYER_ID, "circle-stroke-color", c.accent);
  set(LABEL_LAYER_ID, "text-color", c.accent);
  // A palette switch changes WHETHER there is a halo, not just its colour, so
  // every key needs an explicit fallback or a stale width/blur survives.
  const glow = haloPaint(palette, c.halo);
  set(LABEL_LAYER_ID, "text-halo-color", glow["text-halo-color"] ?? c.halo);
  set(LABEL_LAYER_ID, "text-halo-width", glow["text-halo-width"] ?? 0);
  set(LABEL_LAYER_ID, "text-halo-blur", glow["text-halo-blur"] ?? 0);
}

/**
 * Push the current measurement into the (ensured) source.
 *
 * ⚠️ Model accessors are read BEFORE the `getSource` guard, unconditionally —
 * not `source && model?.a()`. Reordering this reintroduces a real bug where
 * the effect's dependency set goes stale after the first `loaded` flip and
 * the map source stops updating. See docs/architecture/measure-overlay.md.
 */
export function updateMeasureData(map: MLMap, model: MeasureModel | undefined): void {
  const a = model?.a();
  const b = model?.b();
  const leg = model?.leg();
  const step = model?.step();
  const boat = model?.fromBoat() ?? false;

  const source = map.getSource(SOURCE) as GeoJSONSource | undefined;
  if (!source) return;

  const features: FeatureCollection["features"] = [];

  for (const end of [a, b]) {
    if (!end) continue;
    features.push({
      type: "Feature",
      properties: { kind: KIND.end, boat: boat && end === a },
      geometry: { type: "Point", coordinates: [end.lng, end.lat] },
    });
  }

  if (leg) {
    // Unwrapped, so a line over the antimeridian goes the short way.
    const far = along(leg.from, leg.to, 1);
    const mid = along(leg.from, leg.to, 0.5);
    features.push({
      type: "Feature",
      properties: { kind: KIND.leg },
      geometry: {
        type: "LineString",
        coordinates: [
          [leg.from.lng, leg.from.lat],
          [far.lng, far.lat],
        ],
      },
    });
    for (const { lng, lat, long } of step ? ticksOf(leg.from, leg.to, leg.rangeNm, step) : []) {
      features.push({
        type: "Feature",
        properties: { kind: KIND.tick, long, brg: leg.brgDeg },
        geometry: { type: "Point", coordinates: [lng, lat] },
      });
    }
    features.push({
      type: "Feature",
      properties: {
        kind: KIND.label,
        range: formatRangeStr(leg.rangeNm),
        bearing: `${padDeg(leg.brgDeg)}°`,
        anchor: labelAnchor(leg.brgDeg),
      },
      geometry: { type: "Point", coordinates: [mid.lng, mid.lat] },
    });
  }

  source.setData({ type: "FeatureCollection", features });
}

/** A factory closing over the feature's `model` (weather/POI pattern), so
 * `layers/overlay.ts` no longer imports this feature directly. */
export function createMeasureOverlay(model: MeasureModel | undefined): Overlay {
  return {
    id: "measure",
    layerIds: MEASURE_LAYER_IDS,
    z: Z.measure,
    ensure(map, ctx) {
      ensureMeasureLayers(map, ctx.settings().palette);
    },
    update(map) {
      updateMeasureData(map, model);
    },
    paint(map, ctx) {
      applyMeasurePaint(map, ctx.settings().palette);
    },
  };
}
