// The route-test overlay: the candidate line, its two ends, and the distance;
// the same GeoJSON-source-plus-layers shape as measure/overlay.ts. Solid, not
// dashed, unlike Measure's ruler: this line stands for an actual candidate
// route.

import type { FeatureCollection } from "geojson";
import type {
  ExpressionSpecification,
  GeoJSONSource,
  Map as MLMap,
} from "maplibre-gl";
import type { RouteTestModel } from "./index";
import type { GeoPoint } from "../../../core/chrome/geo";
import { formatRangeStr } from "../../../core/format";
import { groupApproximateRuns } from "../../route/runs";
import { TEXT_FONT } from "../../../core/style/expr";
import {
  ROUTE_WARNING_CONTRAST,
  haloPaint,
  overlayColors,
  ROUTE_WARNING,
  type Palette,
} from "../../../core/style/colors";
import { Z, type Overlay } from "../../../core/layers/overlay";
import { addLayer } from "../../../core/layers/addLayer";

const SOURCE = "route-test";
const LINE_LAYER_ID = "route-test-line";
// The APPROXIMATE run(s) — one or more straight-line stand-ins for water
// the search couldn't actually verify (`PlanResult.approximateLegs`,
// the host's `groupApproximateRuns` (features/route/runs.ts)). Dashed and warning-coloured,
// its own layer so it never picks up `LINE_LAYER_ID`'s solid accent paint.
const WARN_LAYER_ID = "route-test-warn-line";
const POINTS_LAYER_ID = "route-test-points";
const LABEL_LAYER_ID = "route-test-label";
// One small badge per contiguous run of `PlanResult.checkManuallyLegs`: legs
// that cross charted UNSARE (unsurveyed) water, or a BRIDGE this boat can't
// clear closed but that can open. Purely informational, never dashed like an
// approximate run. A filled circle plus a text glyph: bare text does not stand
// out against the chart.
const CHECK_MANUALLY_CIRCLE_LAYER_ID = "route-test-check-manually-circle";
const CHECK_MANUALLY_LAYER_ID = "route-test-check-manually";

/**
 * Bottom to top; MapView re-hoists in this order. This list must stay in
 * `MapView.wireMap`'s re-hoist set (see measure/overlay.ts).
 */
export const ROUTE_TEST_LAYER_IDS = [
  LINE_LAYER_ID,
  WARN_LAYER_ID,
  POINTS_LAYER_ID,
  LABEL_LAYER_ID,
  CHECK_MANUALLY_CIRCLE_LAYER_ID,
  CHECK_MANUALLY_LAYER_ID,
] as const;

const EMPTY: FeatureCollection = { type: "FeatureCollection", features: [] };

const KIND = {
  end: "end",
  leg: "leg",
  warn: "warn",
  label: "label",
  checkManually: "checkManually",
} as const;
const isKind = (kind: string): ExpressionSpecification => ["==", ["get", "kind"], kind];

export function ensureRouteTestLayers(map: MLMap, palette: Palette): void {
  if (!map.getSource(SOURCE)) map.addSource(SOURCE, { type: "geojson", data: EMPTY });
  const c = overlayColors(palette);

  const layer = (spec: Parameters<MLMap["addLayer"]>[0]) => {
    if (!map.getLayer(spec.id)) addLayer(map, spec);
  };

  layer({
    id: LINE_LAYER_ID,
    type: "line",
    source: SOURCE,
    filter: isKind(KIND.leg),
    layout: { "line-cap": "round" },
    paint: { "line-color": c.accent, "line-width": 3 },
  });

  // The approximate stub(s): dashed, warning-coloured, same width as the
  // real line so it reads as "still the route" rather than a different
  // feature — only the dash + colour say "this part is a guess".
  layer({
    id: WARN_LAYER_ID,
    type: "line",
    source: SOURCE,
    filter: isKind(KIND.warn),
    layout: { "line-cap": "round" },
    paint: {
      "line-color": ROUTE_WARNING,
      "line-width": 3,
      "line-dasharray": [2, 1.5],
    },
  });

  layer({
    id: POINTS_LAYER_ID,
    type: "circle",
    source: SOURCE,
    filter: isKind(KIND.end),
    paint: {
      "circle-radius": 5,
      "circle-color": c.accent,
      "circle-stroke-width": 2,
      "circle-stroke-color": c.halo,
    },
  });

  layer({
    id: LABEL_LAYER_ID,
    type: "symbol",
    source: SOURCE,
    filter: isKind(KIND.label),
    layout: {
      "text-field": ["get", "text"],
      "text-font": TEXT_FONT,
      "text-size": 12,
      "text-offset": [0, -0.9],
      "text-allow-overlap": true,
      "text-ignore-placement": true,
    },
    paint: {
      "text-color": c.accent,
      ...haloPaint(palette, c.halo),
    },
  });

  // One badge per contiguous "check manually" run (see
  // `CHECK_MANUALLY_LAYER_ID`). A solid `ROUTE_WARNING` circle, not
  // `c.accent`: this is a caution about the chart, the same fixed amber as an
  // approximate run.
  layer({
    id: CHECK_MANUALLY_CIRCLE_LAYER_ID,
    type: "circle",
    source: SOURCE,
    filter: isKind(KIND.checkManually),
    paint: {
      "circle-radius": 9,
      "circle-color": ROUTE_WARNING,
      "circle-stroke-width": 2,
      "circle-stroke-color": ROUTE_WARNING_CONTRAST,
    },
  });
  layer({
    id: CHECK_MANUALLY_LAYER_ID,
    type: "symbol",
    source: SOURCE,
    filter: isKind(KIND.checkManually),
    layout: {
      // A single "?" glyph, not an emoji: an emoji renders flat black
      // regardless of `text-color`.
      "text-field": "?",
      "text-font": TEXT_FONT,
      "text-size": 13,
      "text-allow-overlap": true,
      "text-ignore-placement": true,
    },
    paint: {
      "text-color": ROUTE_WARNING_CONTRAST,
    },
  });
}

export function applyRouteTestPaint(map: MLMap, palette: Palette): void {
  const c = overlayColors(palette);
  const set = (id: string, prop: string, value: unknown) => {
    if (map.getLayer(id)) map.setPaintProperty(id, prop, value);
  };
  set(LINE_LAYER_ID, "line-color", c.accent);
  set(POINTS_LAYER_ID, "circle-color", c.accent);
  set(POINTS_LAYER_ID, "circle-stroke-color", c.halo);
  set(LABEL_LAYER_ID, "text-color", c.accent);
  const glow = haloPaint(palette, c.halo);
  set(LABEL_LAYER_ID, "text-halo-color", glow["text-halo-color"] ?? c.halo);
  set(LABEL_LAYER_ID, "text-halo-width", glow["text-halo-width"] ?? 0);
  set(LABEL_LAYER_ID, "text-halo-blur", glow["text-halo-blur"] ?? 0);
}

/**
 * Push the current probe into the (ensured) source. Reads the model before the
 * `getSource` guard, so the effect stays subscribed; see measure/overlay.ts's
 * `updateMeasureData`.
 */
export function updateRouteTestData(map: MLMap, model: RouteTestModel | undefined): void {
  const from = model?.from();
  const to = model?.to();
  const result = model?.result();

  const source = map.getSource(SOURCE) as GeoJSONSource | undefined;
  if (!source) return;

  const features: FeatureCollection["features"] = [];

  for (const end of [from, to]) {
    if (!end) continue;
    features.push({
      type: "Feature",
      properties: { kind: KIND.end },
      geometry: { type: "Point", coordinates: [end.lng, end.lat] },
    });
  }

  if (from && to) {
    // The returned path once one exists, falling back to the plain two-point
    // line while waiting. Any run flagged approximate
    // (`result.approximateLegs`, which can land anywhere along the route)
    // draws on its own dashed, warning-coloured layer instead of the ordinary
    // line.
    const toLine = (pts: readonly GeoPoint[]): [number, number][] => pts.map((w) => [w.lng, w.lat]);
    if (result) {
      for (const run of groupApproximateRuns(result.waypoints, result.approximateLegs)) {
        if (run.points.length < 2) continue;
        features.push({
          type: "Feature",
          properties: { kind: run.approximate ? KIND.warn : KIND.leg },
          geometry: { type: "LineString", coordinates: toLine(run.points) },
        });
      }
    } else {
      features.push({
        type: "Feature",
        properties: { kind: KIND.leg },
        geometry: {
          type: "LineString",
          coordinates: [
            [from.lng, from.lat],
            [to.lng, to.lat],
          ],
        },
      });
    }
    if (result) {
      features.push({
        type: "Feature",
        properties: { kind: KIND.label, text: formatRangeStr(result.distanceNm) },
        geometry: {
          type: "Point",
          coordinates: [(from.lng + to.lng) / 2, (from.lat + to.lat) / 2],
        },
      });
      // One badge per contiguous "check manually" run, at that run's own
      // midpoint. `groupApproximateRuns` is a generic "group by a per-leg
      // boolean" helper despite its name, so it is reused here.
      for (const run of groupApproximateRuns(result.waypoints, result.checkManuallyLegs)) {
        if (!run.approximate) continue;
        // The run's own first/last point averaged, not a middle VERTEX —
        // a run is as short as one leg (two points, no middle vertex to
        // pick), and this is a coarse marker position, not a geometrically
        // exact midpoint of a possibly-bent multi-leg run.
        const first = run.points[0]!;
        const last = run.points[run.points.length - 1]!;
        features.push({
          type: "Feature",
          properties: { kind: KIND.checkManually },
          geometry: {
            type: "Point",
            coordinates: [(first.lng + last.lng) / 2, (first.lat + last.lat) / 2],
          },
        });
      }
    }
  }

  source.setData({ type: "FeatureCollection", features });
}

export function createRouteTestOverlay(model: RouteTestModel | undefined): Overlay {
  return {
    id: "route-test",
    layerIds: ROUTE_TEST_LAYER_IDS,
    // Same tier as Measure: an actively-held interactive test tool, above
    // AIS so a target can't eat its taps. The two are mutually exclusive in
    // practice (one chart mode at a time), so the exact order between them
    // doesn't matter beyond both being above the safety-relevant stack.
    z: Z.measure,
    ensure(map, ctx) {
      ensureRouteTestLayers(map, ctx.settings().palette);
    },
    update(map) {
      updateRouteTestData(map, model);
    },
    paint(map, ctx) {
      applyRouteTestPaint(map, ctx.settings().palette);
    },
  };
}
