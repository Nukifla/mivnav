// Ship-track overlay: one GeoJSON MultiLineString of where the boat has been —
// several lines, because the server breaks the track at holes in the record.
// `TRACK_LAYER_IDS` must be in the overlay's `layerIds` for MapView's
// re-hoist. See docs/architecture/track-overlay.md.

import type { Feature, FeatureCollection, MultiLineString } from "geojson";
import type { ExpressionSpecification, GeoJSONSource, Map as MLMap } from "maplibre-gl";
import type { Accessor } from "solid-js";
import { Z, type Overlay } from "../../core/layers/overlay";
import { overlayColors, type Palette } from "../../core/style/colors";
import type { TrackCoordinate } from "./client";
import { addLayer } from "../../core/layers/addLayer";

const SOURCE = "track";
/** The last stretch, which grows with every fix. Apart from the record: that
 * can be megabytes, and every change of a source is sent to a worker whole. */
const LIVE_SOURCE = "track-live";
const CASING_LAYER_ID = "track-casing";
const LINE_LAYER_ID = "track-line";
const LIVE_CASING_LAYER_ID = "track-live-casing";
const LIVE_LINE_LAYER_ID = "track-live-line";

/** Bottom to top: both casings under both lines, so the join is not seen. */
export const TRACK_LAYER_IDS = [CASING_LAYER_ID, LIVE_CASING_LAYER_ID, LINE_LAYER_ID, LIVE_LINE_LAYER_ID] as const;

const EMPTY: FeatureCollection = { type: "FeatureCollection", features: [] };

/** The last 24 h stands out; older track recedes to a faint record of where
 * the boat has been — present, not competing with the chart. Opacity rather
 * than a second colour, so it follows every palette and theme override. */
export const TRACK_STYLE = {
  recent: { width: 3, opacity: 1, casingWidth: 6, casingOpacity: 0.85 },
  older: { width: 2, opacity: 0.4, casingWidth: 4, casingOpacity: 0.15 },
} as const;

/** A paint value chosen by the feature's `recent` property. */
function byAge(recent: number, older: number): ExpressionSpecification {
  return ["case", ["==", ["get", "recent"], true], recent, older];
}

/** Idempotent: (re-)create the source and both layers after any style
 * application, seeded with this palette's colours (recolour via
 * `applyTrackPaint`). */
export function ensureTrackLayers(map: MLMap, palette: Palette): void {
  for (const id of [SOURCE, LIVE_SOURCE])
    if (!map.getSource(id)) map.addSource(id, { type: "geojson", data: EMPTY });
  const c = overlayColors(palette);
  const layer = (spec: Parameters<MLMap["addLayer"]>[0]) => {
    if (!map.getLayer(spec.id)) addLayer(map, spec);
  };
  const layout = { "line-cap": "round", "line-join": "round" } as const;
  const { recent, older } = TRACK_STYLE;
  layer({
    id: CASING_LAYER_ID,
    type: "line",
    source: SOURCE,
    layout,
    paint: {
      "line-color": c.halo,
      "line-width": byAge(recent.casingWidth, older.casingWidth),
      "line-opacity": byAge(recent.casingOpacity, older.casingOpacity),
    },
  });
  layer({
    id: LIVE_CASING_LAYER_ID,
    type: "line",
    source: LIVE_SOURCE,
    layout,
    paint: { "line-color": c.halo, "line-width": recent.casingWidth, "line-opacity": recent.casingOpacity },
  });
  layer({
    id: LINE_LAYER_ID,
    type: "line",
    source: SOURCE,
    layout,
    paint: {
      "line-color": c.accent,
      "line-width": byAge(recent.width, older.width),
      "line-opacity": byAge(recent.opacity, older.opacity),
    },
  });
  layer({
    id: LIVE_LINE_LAYER_ID,
    type: "line",
    source: LIVE_SOURCE,
    layout,
    paint: { "line-color": c.accent, "line-width": recent.width, "line-opacity": recent.opacity },
  });
}

/** Recolour for the current palette — a paint-property swap, no style reload.
 * Guarded per layer so it is a no-op on a style-reload beat where a layer is
 * momentarily absent. */
export function applyTrackPaint(map: MLMap, palette: Palette): void {
  const c = overlayColors(palette);
  const set = (id: string, prop: string, value: unknown) => {
    if (map.getLayer(id)) map.setPaintProperty(id, prop, value);
  };
  for (const id of [CASING_LAYER_ID, LIVE_CASING_LAYER_ID]) set(id, "line-color", c.halo);
  for (const id of [LINE_LAYER_ID, LIVE_LINE_LAYER_ID]) set(id, "line-color", c.accent);
}

/** The record each source already holds. By source, not by map: one made anew
 * after a style change is empty and needs it again. */
const drawn = new WeakMap<object, readonly [unknown, unknown]>();

/** Lines of fewer than two points are dropped, and no lines is an empty
 * collection rather than a degenerate geometry: "nothing to draw" stays one
 * readable branch. Older track and the recent stretch are two features, the
 * recent one LAST so it draws on top where they meet. The record is sent only
 * when it is another one (the arrays' identity: the client replaces them). */
export function updateTrackData(
  map: MLMap,
  lines: readonly (readonly TrackCoordinate[])[],
  recent: readonly (readonly TrackCoordinate[])[] = [],
  live: readonly TrackCoordinate[] = [],
): void {
  const source = map.getSource(SOURCE) as GeoJSONSource | undefined;
  const has = source && drawn.get(source);
  if (source && (!has || has[0] !== lines || has[1] !== recent)) {
    drawn.set(source, [lines, recent]);
    source.setData(collection(feature(lines, false), feature(recent, true)));
  }
  (map.getSource(LIVE_SOURCE) as GeoJSONSource | undefined)?.setData(collection(feature([live], true)));
}

const collection = (...all: (Feature<MultiLineString> | null)[]): FeatureCollection => {
  const features = all.filter((f): f is Feature<MultiLineString> => f !== null);
  return features.length === 0 ? EMPTY : { type: "FeatureCollection", features };
};

function feature(
  lines: readonly (readonly TrackCoordinate[])[],
  recent: boolean,
): Feature<MultiLineString> | null {
  const long = lines.filter((line) => line.length >= 2);
  if (long.length === 0) return null;
  return {
    type: "Feature",
    properties: { recent },
    // Copied, not aliased: GeoJSON's `coordinates` is mutable and these
    // arrays belong to the client's signal. One shallow copy per poll is
    // nothing next to the tessellation that follows.
    geometry: {
      type: "MultiLineString",
      coordinates: long.map((line) => line.map((c) => [c[0], c[1]])),
    },
  };
}

const NONE: readonly (readonly TrackCoordinate[])[] = [];

/** The slice of the feature this overlay reads — kept narrow, like
 * region-draw's own `RegionDrawOverlayModel`. */
export interface TrackOverlayModel {
  lines: Accessor<readonly (readonly TrackCoordinate[])[]>;
  recent?: Accessor<readonly (readonly TrackCoordinate[])[]>;
  /** The stretch since the record ends, up to the boat. */
  live?: Accessor<readonly TrackCoordinate[]>;
}

/** The past-track overlay. Its layers are installed regardless (an empty
 * source draws nothing) — the *fetching* is what the `showTrack` toggle gates,
 * in `./client`, which is where the cost actually is. */
export function createTrackOverlay(model: TrackOverlayModel): Overlay {
  return {
    id: "track",
    layerIds: TRACK_LAYER_IDS,
    z: Z.track,
    ensure(map, ctx) {
      ensureTrackLayers(map, ctx.settings().palette);
    },
    update(map) {
      updateTrackData(map, model.lines(), model.recent?.() ?? NONE, model.live?.());
    },
    paint(map, ctx) {
      applyTrackPaint(map, ctx.settings().palette);
    },
  };
}
