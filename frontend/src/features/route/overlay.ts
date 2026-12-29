// The route overlay: line, legs, stop handles, router bends and the active-leg
// highlight — GeoJSON sources/layers, not SVG. `ensure*` is idempotent
// (installs after any style application); `update*` pushes via `setData` only.
//
// `ROUTE_LAYER_IDS` MUST stay in MapView.wireMap's `ensureOverlays()` re-hoist
// list: these layers live outside the generated style, so a palette/settings
// `setStyle(diff)` removes them and re-adds the chart on top — an overlay not
// re-hoisted disappears UNDER the chart (same rule as the measure overlay).

import type { FeatureCollection } from "geojson";
import type { GeoJSONSource, Map as MLMap } from "maplibre-gl";
import { ROUTE_LINE_LAYER, ROUTE_WAYPOINTS_LAYER } from "./layers";
import type { RouteOverlay } from "./index";
import { unwrappedLine } from "../../core/chrome/geo";
import { lerpDensity, type Density } from "../../core/chrome/registry";
import { groupApproximateRuns } from "./runs";
import { lazyImage } from "../../core/map/lazyImages";
import {
  DAY,
  PALETTES,
  ROUTE_OVERLAY_COLORS,
  ROUTE_WARNING,
  routeOverlayColors,
  THEME_BY_ID,
  type Palette,
  type RouteOverlayColors,
} from "../../core/style/colors";
import { Z, type Overlay } from "../../core/layers/overlay";
import { addLayer } from "../../core/layers/addLayer";

const SOURCE = "route";
const ACTIVE_LEG_LAYER = "route-active-leg";
// The approximate run(s) of a route: straight-line stretches the router
// couldn't verify, anywhere along it. Dashed and warning-coloured, its own
// layer so it never inherits `ROUTE_LINE_LAYER`'s solid paint. Not hit-tested:
// the line-layer hit test covers it.
const ROUTE_WARN_LAYER = "route-warn-line";
// The route being followed while a planner changes a copy of it
// (`RouteOverlay.faded`): dots in a quiet grey, all that is drawn of it, so
// the new plan on top reads as the one that counts.
const ROUTE_FADED_LAYER = "route-faded";

// Boat → active waypoint, dashed/accent-coloured so it reads as steering
// intent, not part of the route. Not hit-tested, so the mode never names it.
const ROUTE_STEER_LAYER = "route-steer-line";
// Solid yellow boat → target, drawn whenever SignalK reports an active course
// (model.targetLine, backed by signalk.course), independent of mivnav's own
// local route state: it shows the actual course no matter which client set it.
const ROUTE_TARGET_LAYER = "route-target-line";
const ROUTE_TARGET_WP_LAYER = "route-waypoint-target";
const DIRECTION_LAYER = "route-direction";
const ACTIVE_WP_LAYER = "route-waypoint-active";
// A router-inserted bend: a small unlabeled dot, no handle; it is the
// planner's own choice, not a point a person set and can grab. Below
// `ROUTE_WAYPOINTS_LAYER` (the stops, which the mode hit-tests), so a bend
// never visually competes with a stop sitting near it.
const ROUTE_BENDS_LAYER = "route-bends";

/**
 * Bottom to top. MapView re-hoists in this order, so the order here IS the
 * stacking: the line under the active leg, the steer-to line over both (it is
 * the live intent, and must not hide under the route it rejoins), the router's
 * own bends under the stop handles, the active ring over both.
 */
export const ROUTE_LAYER_IDS = [
  ROUTE_FADED_LAYER,
  ROUTE_LINE_LAYER,
  // Right after the real line — a stub reads as "part of this same
  // route", not a separate thing, so it belongs at the same tier.
  ROUTE_WARN_LAYER,
  ACTIVE_LEG_LAYER,
  ROUTE_STEER_LAYER,
  ROUTE_TARGET_LAYER,
  DIRECTION_LAYER,
  // Bends under the stop handles, so a stop sitting near one is never hidden.
  ROUTE_BENDS_LAYER,
  ROUTE_WAYPOINTS_LAYER,
  ACTIVE_WP_LAYER,
  ROUTE_TARGET_WP_LAYER,
] as const;

// Per-palette colours live in style/colors.ts's ROUTE_OVERLAY_COLORS; `halo`
// tracks the chrome GROUND so day white doesn't glare on a night chart.

/**
 * Handle/line sizes by density (a setting, not a breakpoint; `lerpDensity`).
 * Keyed on `density`, not `pointerCoarse`: `tapRadius` already grows the pick
 * tolerance, but the drawn handle needs a bigger visual target regardless of
 * mouse or glove.
 */
interface RouteSizes {
  line: number;
  activeLeg: number;
  /** The steer-to line — a touch thinner than the route line, so it reads as a
   * cue laid over the plan, not another route to sail. */
  steer: number;
  /**
   * The target-mode line: the same weight as the steer line, solid (not
   * dashed); colour tells it apart.
   */
  target: number;
  /**
   * The yellow target dot: filled, sized like the active dot so "the target"
   * reads at the same glance.
   */
  targetWp: number;
  /** A STOP's handle — a bigger, grabbable ring (a person chose this point and
   * can drag it). */
  wp: number;
  wpStroke: number;
  activeWp: number;
  activeStroke: number;
  /** A router-inserted BEND — small, filled, no handle: there to show the
   * route bent around something, not to be grabbed. */
  bend: number;
  /** Direction-arrow `icon-size` (a factor of the baked image). Grows at helm
   * so a glanced arrow still reads which way the route flows from arm's length. */
  arrow: number;
}
const ROUTE_SIZES_DESK: RouteSizes = {
  line: 1.5,
  activeLeg: 3,
  steer: 1,
  target: 1.5,
  targetWp: 3.5,
  wp: 4.5,
  wpStroke: 1.5,
  activeWp: 3.5,
  activeStroke: 1.25,
  bend: 1.75,
  arrow: 0.85,
};
const ROUTE_SIZES_HELM: RouteSizes = {
  line: 2,
  activeLeg: 3.5,
  steer: 1.5,
  target: 2,
  targetWp: 5,
  wp: 6.5,
  wpStroke: 1.75,
  activeWp: 5,
  activeStroke: 1.5,
  bend: 2.5,
  arrow: 1.1,
};

const routeSizes = (density: Density): RouteSizes => {
  const t = <K extends keyof RouteSizes>(field: K) =>
    lerpDensity(ROUTE_SIZES_DESK[field], ROUTE_SIZES_HELM[field], density);
  return {
    line: t("line"),
    activeLeg: t("activeLeg"),
    steer: t("steer"),
    target: t("target"),
    targetWp: t("targetWp"),
    wp: t("wp"),
    wpStroke: t("wpStroke"),
    activeWp: t("activeWp"),
    activeStroke: t("activeStroke"),
    bend: t("bend"),
    arrow: t("arrow"),
  };
};

/** The paint inputs the overlay needs beyond its geometry: which palette to
 * colour with and which density to size for. */
export interface RoutePaint {
  palette: Palette;
  density: Density;
}

// The direction arrow: a baked `addImage` icon, not a text-field: the
// chart font may lack the glyph. A solid, unhaloed triangle.

/** Canvas supersampling; MapLibre is told via `{ pixelRatio: RATIO }`. Mirrors
 * `signalkShips.ts` — the same idiom for the same reason (crisp on retina). */
const RATIO = 2;
const arrowCtx = (w: number, h: number): CanvasRenderingContext2D => {
  const el = document.createElement("canvas");
  el.width = w * RATIO;
  el.height = h * RATIO;
  const ctx = el.getContext("2d", { willReadFrequently: true })!;
  ctx.scale(RATIO, RATIO);
  return ctx;
};

/** The `addImage` id for the arrow baked in a given palette's colours. */
const arrowIcon = (palette: Palette): string => `route-arrow-${palette}`;

/**
 * One direction arrow pointing +x (east); `symbol-placement:"line"` rotates it
 * to each leg's tangent.
 */
function directionImage(c: RouteOverlayColors): ImageData {
  const w = 16;
  const h = 14;
  const ctx = arrowCtx(w, h);
  const path = new Path2D();
  path.moveTo(3.5, 2.5);
  path.lineTo(13.5, 7);
  path.lineTo(3.5, 11.5);
  path.closePath();
  ctx.fillStyle = c.route;
  ctx.fill(path);
  return ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
}

const EMPTY: FeatureCollection = { type: "FeatureCollection", features: [] };

const KIND = {
  line: "line",
  faded: "faded",
  warn: "warn",
  activeLeg: "active-leg",
  steer: "steer",
  target: "target",
  targetWp: "wp-target",
  wp: "wp",
  activeWp: "wp-active",
  bend: "bend",
} as const;
const isKind = (k: string) => ["==", ["get", "kind"], k] as ["==", ["get", "kind"], string];

/**
 * Idempotent: (re-)create the source and layers after any style application,
 * then paint them for the given palette/density.
 *
 * Colours and sizes come from `applyRoutePaint` rather than the `addLayer`
 * specs, so one place knows the palette table and the density sizes, and a
 * palette or density change updates the existing layers through the same
 * function.
 */
export function ensureRouteLayers(map: MLMap, paint: RoutePaint): void {
  if (!map.getSource(SOURCE)) map.addSource(SOURCE, { type: "geojson", data: EMPTY });

  // Every palette's arrow built up front (signalkShips.ts idiom), so a
  // palette switch is a layout-property swap, not an image rebuild.
  for (const palette of PALETTES) {
    const id = arrowIcon(palette);
    lazyImage(map, id, () => directionImage(ROUTE_OVERLAY_COLORS[palette]), RATIO);
  }

  const layer = (spec: Parameters<MLMap["addLayer"]>[0]) => {
    if (!map.getLayer(spec.id)) addLayer(map, spec);
  };

  layer({
    id: ROUTE_FADED_LAYER,
    type: "line",
    source: SOURCE,
    filter: isKind(KIND.faded),
    layout: { "line-cap": "round", "line-join": "round" },
  });

  // Solid: a route is a plan for a thing that will be there, unlike the
  // dashed measure line, which is only a question.
  layer({
    id: ROUTE_LINE_LAYER,
    type: "line",
    source: SOURCE,
    filter: isKind(KIND.line),
    layout: { "line-cap": "round", "line-join": "round" },
  });

  // The approximate run(s): dashed, warning-coloured, same width as the real
  // line so it still reads as "this route"; only the dash and colour say "this
  // part is a guess". Colour/width from `applyRoutePaint`.
  layer({
    id: ROUTE_WARN_LAYER,
    type: "line",
    source: SOURCE,
    filter: isKind(KIND.warn),
    layout: { "line-cap": "round", "line-join": "round" },
  });

  // The followed leg, brighter/thicker: "this is the one you're steering".
  layer({
    id: ACTIVE_LEG_LAYER,
    type: "line",
    source: SOURCE,
    filter: isKind(KIND.activeLeg),
    layout: { "line-cap": "round" },
    paint: { "line-opacity": 0.9 },
  });

  // Dashed (live intent, not a committed leg — measure overlay's rule) and
  // accent-coloured so it never blurs into the route/active-leg lines.
  layer({
    id: ROUTE_STEER_LAYER,
    type: "line",
    source: SOURCE,
    filter: isKind(KIND.steer),
    layout: { "line-cap": "round" },
    paint: { "line-opacity": 0.85 },
  });

  // Solid (unlike the dashed steer line) because this is the course being
  // steered; yellow so SignalK's real course reads distinctly.
  layer({
    id: ROUTE_TARGET_LAYER,
    type: "line",
    source: SOURCE,
    filter: isKind(KIND.target),
    layout: { "line-cap": "round", "line-join": "round" },
  });

  // Replaces the route-coloured local active dot while a real course is
  // reported (both suppressed there, see updateRouteData).
  layer({ id: ROUTE_TARGET_WP_LAYER, type: "circle", source: SOURCE, filter: isKind(KIND.targetWp) });

  // Above the line/active-leg, under the handles, so a grab target is never
  // hidden behind an arrow.
  layer({
    id: DIRECTION_LAYER,
    type: "symbol",
    source: SOURCE,
    filter: isKind(KIND.line),
    layout: {
      "symbol-placement": "line",
      "symbol-spacing": 100,
      "icon-image": arrowIcon(paint.palette),
      "icon-size": routeSizes(paint.density).arrow,
      "icon-rotation-alignment": "map",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
    },
  });

  // Every ROUTER-INSERTED BEND: a small filled dot, no handle — under the stop
  // layer so it never visually competes with a real stop sitting near it.
  layer({ id: ROUTE_BENDS_LAYER, type: "circle", source: SOURCE, filter: isKind(KIND.bend) });

  // Every STOP, as a hollow ring — a handle you can grab. This is the layer
  // the mode hit-tests (drag) and the overlay's own press-drag targets.
  layer({ id: ROUTE_WAYPOINTS_LAYER, type: "circle", source: SOURCE, filter: isKind(KIND.wp) });

  layer({ id: ACTIVE_WP_LAYER, type: "circle", source: SOURCE, filter: isKind(KIND.activeWp) });

  applyRoutePaint(map, paint);
}

/**
 * Recolour and resize the overlay for the current palette/density. Separate
 * from `ensureRouteLayers` because a density change triggers no style reload,
 * so the paint has to be updatable without re-adding the layers. Guarded per
 * layer so it is a no-op on a style-reload beat where a layer is momentarily
 * absent.
 */
export function applyRoutePaint(map: MLMap, { palette, density }: RoutePaint): void {
  // routeOverlayColors, not the raw table, so the theme editor's session
  // override (themes/override.ts) reaches the line live. The arrow icon is a
  // cached raster and does not repaint from this (known gap).
  const c = routeOverlayColors(palette);
  const s = routeSizes(density);
  const set = (id: string, prop: string, value: unknown) => {
    if (map.getLayer(id)) map.setPaintProperty(id, prop, value);
  };
  const setLayout = (id: string, prop: string, value: unknown) => {
    if (map.getLayer(id)) map.setLayoutProperty(id, prop, value);
  };
  set(ROUTE_FADED_LAYER, "line-color", (THEME_BY_ID[palette] ?? THEME_BY_ID[DAY])!.chrome["fg-2"]!);
  set(ROUTE_FADED_LAYER, "line-width", s.line * 1.2);
  set(ROUTE_FADED_LAYER, "line-dasharray", [0.6, 3]);
  set(ROUTE_LINE_LAYER, "line-color", c.route);
  set(ROUTE_LINE_LAYER, "line-width", s.line);
  // The approximate run(s): not per-palette (see `ROUTE_WARNING`), since a
  // warning must read the same regardless of theme. Same dash shape as the
  // steer-to line below, at the route's own width.
  set(ROUTE_WARN_LAYER, "line-color", ROUTE_WARNING);
  set(ROUTE_WARN_LAYER, "line-width", s.line);
  set(ROUTE_WARN_LAYER, "line-dasharray", [3, 2.5]);
  set(ACTIVE_LEG_LAYER, "line-color", c.route);
  set(ACTIVE_LEG_LAYER, "line-width", s.activeLeg);
  // dasharray is in line-WIDTHS; a fixed [3, 2.5] keeps the same dash shape
  // as the width grows at helm.
  set(ROUTE_STEER_LAYER, "line-color", c.accent);
  set(ROUTE_STEER_LAYER, "line-width", s.steer);
  set(ROUTE_STEER_LAYER, "line-dasharray", [3, 2.5]);
  set(ROUTE_TARGET_LAYER, "line-color", c.target);
  set(ROUTE_TARGET_LAYER, "line-width", s.target);
  set(ROUTE_TARGET_WP_LAYER, "circle-radius", s.targetWp);
  set(ROUTE_TARGET_WP_LAYER, "circle-color", c.target);
  set(ROUTE_TARGET_WP_LAYER, "circle-stroke-width", s.activeStroke);
  set(ROUTE_TARGET_WP_LAYER, "circle-stroke-color", c.halo);
  // Baked-per-palette image (colour can't follow a paint property): a
  // palette switch swaps `icon-image`, both are LAYOUT properties.
  setLayout(DIRECTION_LAYER, "icon-image", arrowIcon(palette));
  setLayout(DIRECTION_LAYER, "icon-size", s.arrow);
  set(ROUTE_BENDS_LAYER, "circle-radius", s.bend);
  set(ROUTE_BENDS_LAYER, "circle-color", c.route);
  set(ROUTE_WAYPOINTS_LAYER, "circle-radius", s.wp);
  set(ROUTE_WAYPOINTS_LAYER, "circle-color", c.halo);
  set(ROUTE_WAYPOINTS_LAYER, "circle-stroke-width", s.wpStroke);
  set(ROUTE_WAYPOINTS_LAYER, "circle-stroke-color", c.route);
  set(ACTIVE_WP_LAYER, "circle-radius", s.activeWp);
  set(ACTIVE_WP_LAYER, "circle-color", c.route);
  set(ACTIVE_WP_LAYER, "circle-stroke-width", s.activeStroke);
  set(ACTIVE_WP_LAYER, "circle-stroke-color", c.halo);
}

/** Push the model's current route into the (ensured) source. */
export function updateRouteData(map: MLMap, model: RouteOverlay | undefined): void {
  if (!model) return;

  // Don't return on a missing source here; see the guard at the bottom. A
  // style reload removes the source before `ensure()` re-adds it, and
  // returning before the reads below would leave this effect subscribed to
  // nothing: the map would stay frozen until a full reload.
  const source = map.getSource(SOURCE) as GeoJSONSource | undefined;

  const features: FeatureCollection["features"] = [];
  const route = model.route();

  // Computed outside `if (route)`: it must draw even with no local route,
  // since SignalK's active course may come from another client. The dot goes
  // on `target.to` directly, because SignalK's target may not correspond to
  // any waypoint mivnav knows about.
  const target = model.targetLine?.();
  // Suppresses the local steering cues below: showing "you're steering this
  // leg" next to a yellow line pointing elsewhere would contradict it.
  const targetMode = !!target;
  if (target) {
    features.push({
      type: "Feature",
      properties: { kind: KIND.target },
      geometry: {
        type: "LineString",
        coordinates: [
          [target.from.lng, target.from.lat],
          [target.to.lng, target.to.lat],
        ],
      },
    });
    features.push({
      type: "Feature",
      properties: { kind: KIND.targetWp },
      geometry: { type: "Point", coordinates: [target.to.lng, target.to.lat] },
    });
  }

  if (route) {
    const pts = route.waypoints;
    const coords = unwrappedLine(pts);
    if (model.faded?.()) {
      if (pts.length >= 2)
        features.push({
          type: "Feature",
          properties: { kind: KIND.faded },
          geometry: { type: "LineString", coordinates: coords },
        });
      source?.setData({ type: "FeatureCollection", features });
      return;
    }

    // Each waypoint's own persisted `approximate` flag (`routeFromPlan`,
    // `core/routes.ts`), so the warning survives a reload. Waypoint `i`'s flag
    // is leg `i - 1`'s (the leg arriving at it); waypoint 0 has no incoming
    // leg.
    const approxLegs = pts.slice(1).map((w) => w.approximate ?? false);
    if (pts.length >= 2) {
      for (const run of groupApproximateRuns(coords, approxLegs)) {
        if (run.points.length < 2) continue;
        features.push({
          type: "Feature",
          properties: { kind: run.approximate ? KIND.warn : KIND.line, id: route.id },
          geometry: { type: "LineString", coordinates: run.points },
        });
      }
    }

    // Is leg `i` (`coords[i]` -> `coords[i+1]`) one of the approximate runs
    // above? `ACTIVE_LEG_LAYER` renders above `ROUTE_WARN_LAYER`, so without
    // this check the bright "this is what you're steering" highlight would
    // cover the dashed warning on the last leg of a "Go here" route.
    const legIsApproximate = (i: number): boolean => approxLegs[i] ?? false;

    // Suppressed under targetMode — this is planning display, not the live
    // steering claim.
    const activeId = model.activeWaypoint();
    const ai = activeId ? pts.findIndex((w) => w.id === activeId) : -1;
    if (ai > 0 && !targetMode && !legIsApproximate(ai - 1)) {
      features.push({
        type: "Feature",
        properties: { kind: KIND.activeLeg },
        geometry: { type: "LineString", coordinates: [coords[ai - 1], coords[ai]] },
      });
    }

    // Null unless following locally (model handles the editing/targetLine
    // cases). Boat end is live, so this segment redraws as the boat moves.
    const steer = model.steerLine?.();
    if (steer) {
      features.push({
        type: "Feature",
        properties: { kind: KIND.steer },
        geometry: {
          type: "LineString",
          coordinates: [
            [steer.from.lng, steer.from.lat],
            [steer.to.lng, steer.to.lat],
          ],
        },
      });
    }

    // Every waypoint: a STOP gets a ring (`kind: wp`), a router-inserted BEND a small unlabeled
    // dot (`kind: bend`). `id` in properties (not the feature id) so
    // MapLibre's numeric-id rule is a non-issue and hit-testing reads it back
    // plainly.
    for (const w of pts) {
      features.push({
        type: "Feature",
        properties: { kind: w.stop ? KIND.wp : KIND.bend, id: w.id },
        geometry: { type: "Point", coordinates: [w.lon, w.lat] },
      });
    }

    if (ai >= 0 && !targetMode) {
      features.push({
        type: "Feature",
        properties: { kind: KIND.activeWp },
        geometry: { type: "Point", coordinates: coords[ai] },
      });
    }
  }

  // Safe to skip only now: every accessor above has been read (and so
  // tracked), so the next change will find the source and catch up.
  if (!source) return;
  source.setData({ type: "FeatureCollection", features });
}

/**
 * The route overlay: the line, legs, stop/bend handles, and the
 * active/steer/flash highlights. A factory closing over the feature's `model`,
 * so `layers/overlay.ts` imports no feature.
 *
 * `paint` recolours (palette) and resizes (density) in a second effect,
 * because a density switch triggers no style reload.
 *
 * `onMap` forwards the live map for the sibling info provider, which hit-tests
 * `ROUTE_LINE_LAYER` through it.
 */
export function createRouteOverlay(
  model: RouteOverlay | undefined,
  onMap?: (map: MLMap) => void,
): Overlay {
  return {
    id: "route",
    layerIds: ROUTE_LAYER_IDS,
    z: Z.route,
    ensure(map, ctx) {
      onMap?.(map);
      ensureRouteLayers(map, { palette: ctx.settings().palette, density: ctx.density() });
    },
    update(map) {
      // updateRouteData reads every one of the model's accessors it needs, so
      // calling it in the update effect is what subscribes that effect to
      // route/activeWaypoint/steerLine/targetLine — no explicit read
      // list needed.
      updateRouteData(map, model);
    },
    paint(map, ctx) {
      applyRoutePaint(map, { palette: ctx.settings().palette, density: ctx.density() });
    },
  };
}
