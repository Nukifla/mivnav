// The weather view on the map: the area outlines, the wind just below them,
// the tapped place, and the frame an area is added with.

import type { FeatureCollection } from "geojson";
import type { GeoJSONSource, LayerSpecification, Map as MLMap } from "maplibre-gl";
import { createEffect, createMemo, createSignal, onCleanup, Show, untrack, type Accessor, type JSX } from "solid-js";
import { measureObscured } from "../../core/chrome/Sheet";
import { addLayer } from "../../core/layers/addLayer";
import { Z, type Overlay } from "../../core/layers/overlay";
import { MapMarker } from "../../core/map/MapMarker";
import { isCompact } from "../../core/media";
import { chartCover, type Cover } from "../../core/shell/geometry";
import { TEXT_FONT } from "../../core/style/expr";
import { overlayColors, weatherLineColors } from "../../core/style/colors";
import type { ChartSettings } from "../../core/style/settings";
import type { Box } from "./api";
import { windTexture } from "./field";
import { rampOf, strokeOf } from "./fields";
import { AREAS_LAYER_ID, ForecastFlow, LINES_LAYER_ID } from "./flowLayer";
import { NO_LINES } from "./lines";
import type { ForecastModel } from "./model";
import { CARD_WIDTH } from "./ForecastSheet";
import { isDarkPalette } from "./theme";
import WindVane from "./WindVane";
import { forecastBounds } from "./packed";
import { readingOf } from "./reading";

export const FORECAST_OVERLAY_ID = "forecast";
const SOURCE = "forecast-areas";
/** Px the label needs above the place it is about. */
const LABEL_ROOM = 60;

const LINES = "forecast-lines";
const LABELS_LAYER_ID = "forecast-line-labels";
const EXTREMES_LAYER_ID = "forecast-extremes";

const geojson = (map: MLMap, id: string, data: FeatureCollection) =>
  (map.getSource(id) as GeoJSONSource | undefined)?.setData(data);

/** The view's own lines: isobars and isotherms, and the outlines of the
 * downloaded areas while it is open. The layers are always there: the app seats
 * them under the routes, ships and boat, and the wind goes right below them. */
export function createForecastOverlay(model: ForecastModel, active: Accessor<boolean>): Overlay {
  const boxes = createMemo<FeatureCollection>(() => ({
    type: "FeatureCollection",
    features: (active() ? model.areas() : []).flatMap((a) => {
      if (!a.forecast) return [];
      const [w, s, e, n] = forecastBounds(a.forecast.grid);
      const coordinates = [[w, s], [e, s], [e, n], [w, n], [w, s]];
      return [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates } }];
    }),
  }));
  // What each source holds, so the time slider doesn't send the outlines again.
  const sent = new Map<string, FeatureCollection>();
  const update = (map: MLMap) => {
    for (const [id, data] of [[SOURCE, boxes()], [LINES, model.lines()]] as const) {
      if (sent.get(id) === data) continue;
      geojson(map, id, data);
      sent.set(id, data);
    }
  };
  return {
    id: FORECAST_OVERLAY_ID,
    layerIds: [LINES_LAYER_ID, LABELS_LAYER_ID, EXTREMES_LAYER_ID, AREAS_LAYER_ID],
    z: Z.wash,
    ensure: (map, ctx) => {
      const palette = ctx.settings().palette;
      const { ink, halo } = weatherLineColors(isDarkPalette(palette));
      for (const id of [SOURCE, LINES]) {
        if (map.getSource(id)) continue;
        map.addSource(id, { type: "geojson", data: NO_LINES });
        sent.delete(id);
      }
      const add = (layer: LayerSpecification) => map.getLayer(layer.id) || addLayer(map, layer);
      add({
        id: LINES_LAYER_ID,
        type: "line",
        source: LINES,
        filter: ["==", ["geometry-type"], "LineString"],
        layout: { "line-join": "round" },
        paint: {
          "line-color": ink,
          "line-width": ["case", ["get", "main"], 1.6, 0.7],
          "line-opacity": ["case", ["get", "main"], 0.85, 0.6],
        },
      });
      add({
        id: LABELS_LAYER_ID,
        type: "symbol",
        source: LINES,
        filter: ["==", ["geometry-type"], "LineString"],
        layout: {
          "symbol-placement": "line",
          "symbol-spacing": 280,
          "text-field": ["to-string", ["get", "value"]],
          "text-font": TEXT_FONT,
          "text-size": ["case", ["get", "main"], 13, 11],
          "symbol-sort-key": ["case", ["get", "main"], 0, 1],
        },
        paint: { "text-color": ink, "text-halo-color": halo, "text-halo-width": 2 },
      });
      add({
        id: EXTREMES_LAYER_ID,
        type: "symbol",
        source: LINES,
        filter: ["==", ["geometry-type"], "Point"],
        layout: {
          "text-field": ["format", ["get", "extreme"], { "font-scale": 1.9 }, "\n", {}, ["to-string", ["get", "value"]], {}],
          "text-font": TEXT_FONT,
          "text-size": 13,
          "text-allow-overlap": true,
        },
        paint: { "text-color": ink, "text-halo-color": halo, "text-halo-width": 2 },
      });
      add({
        id: AREAS_LAYER_ID,
        type: "line",
        source: SOURCE,
        paint: {
          "line-color": overlayColors(palette).accent,
          "line-width": 1.5,
          "line-dasharray": [4, 3],
        },
      });
      update(map);
    },
    update,
  };
}

export interface ForecastMapDeps {
  model: ForecastModel;
  settings: Accessor<ChartSettings>;
  active: Accessor<boolean>;
  /** The view is open, or the wind is kept on. */
  wanted: Accessor<boolean>;
  dark: Accessor<boolean>;
  /** The device asked for less motion, and the sailor did not overrule it. */
  still: Accessor<boolean>;
  onFail: (why: string) => void;
}

interface FrameRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The frame, in container px: what the sheet leaves free, with a margin. */
export function frameRect(size: { width: number; height: number }, hidden: Cover): FrameRect {
  const margin = 24;
  const left = hidden.left + margin;
  const top = hidden.top + margin * 2;
  return {
    left,
    top,
    width: Math.max(80, size.width - left - hidden.right - margin),
    height: Math.max(80, size.height - top - hidden.bottom - margin),
  };
}

export function attachForecastMap(map: MLMap, deps: ForecastMapDeps): () => JSX.Element {
  const { model } = deps;

  const readView = () => {
    const b = map.getBounds();
    model.setView([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]);
  };
  readView();
  map.on("moveend", readView);
  onCleanup(() => map.off("moveend", readView));

  const ramp = () => rampOf(model.field(), deps.dark());
  const flow =
    typeof map.getCanvasContainer === "function" && map.getCanvasContainer()
      ? new ForecastFlow(map, { reducedMotion: deps.still, onFail: deps.onFail, ramp: untrack(ramp), stroke: untrack(() => strokeOf(model.field())) })
      : undefined;
  onCleanup(() => flow?.destroy());
  createEffect(() => {
    deps.still();
    flow?.wake();
  });

  // At most one upload a frame, however fast the slider moves.
  let queued = 0;
  onCleanup(() => cancelAnimationFrame(queued));
  createEffect(() => {
    const fc = deps.wanted() && !model.draft() && !model.missing() ? model.forecast() : null;
    const field = model.field();
    const colors = ramp();
    const time = model.range() ? model.time() : null;
    cancelAnimationFrame(queued);
    queued = requestAnimationFrame(() => {
      flow?.setLook(colors, strokeOf(field));
      flow?.setWind(fc && time !== null ? windTexture(fc, time, field) : null);
    });
  });

  // A mouse reads the chart by moving over it; a finger taps.
  createEffect(() => {
    if (!deps.active() || model.draft()) return;
    const el = map.getCanvasContainer();
    // Set while the mouse is on the chart. When it goes, the label stays where
    // it was, so the time slider still has a place to tell about.
    let mouse: [number, number] | null = null;
    const read = () => {
      if (!mouse) return;
      const { lng, lat } = map.unproject(mouse);
      model.setAt({ lng, lat });
    };
    const move = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const r = el.getBoundingClientRect();
      mouse = [e.clientX - r.left, e.clientY - r.top];
      read();
    };
    const leave = () => (mouse = null);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerleave", leave);
    // The chart also moves under a mouse that stands still.
    map.on("move", read);
    onCleanup(() => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerleave", leave);
      map.off("move", read);
    });
  });

  const label = createMemo(() => {
    const p = deps.active() ? model.point() : null;
    return p ? readingOf(p, model.field(), deps.settings().windUnit) : null;
  });
  /** Too near the top for a label above it. */
  const below = () => {
    const at = model.at();
    return !!at && map.project(at).y < LABEL_ROOM;
  };

  const [rect, setRect] = createSignal<FrameRect | null>(null);
  createEffect(() => {
    // An area being changed keeps its box.
    const adding = model.draft() && !model.draft()!.area;
    if (!deps.active() || !adding) {
      setRect(null);
      return;
    }
    const measure = () => {
      const el = map.getContainer();
      const sheet = measureObscured(el);
      const cover = untrack(chartCover);
      const r = frameRect(
        { width: el.clientWidth, height: el.clientHeight },
        {
          top: cover.top + (sheet.top ?? 0),
          bottom: cover.bottom + sheet.bottom,
          left: Math.max(cover.left, isCompact() ? 0 : CARD_WIDTH),
          right: cover.right,
        },
      );
      setRect(r);
      const corners = [
        [r.left, r.top],
        [r.left + r.width, r.top],
        [r.left, r.top + r.height],
        [r.left + r.width, r.top + r.height],
      ].map((p) => map.unproject(p as [number, number]));
      const turn = (lng: number) => ((((lng + 180) % 360) + 360) % 360) - 180;
      const lngs = corners.map((c) => c.lng);
      const lats = corners.map((c) => c.lat);
      const west = Math.min(...lngs);
      const east = Math.max(...lngs);
      const box: Box = east - west >= 360
        ? [-180, Math.min(...lats), 180, Math.max(...lats)]
        : [turn(west), Math.min(...lats), turn(east), Math.max(...lats)];
      model.setFrame(box);
    };
    measure();
    map.on("move", measure);
    // The sheet slides and changes height without the map moving.
    const timer = setInterval(measure, 300);
    onCleanup(() => {
      map.off("move", measure);
      clearInterval(timer);
    });
  });

  return () => (
    <>
      <MapMarker
        map={map}
        lngLat={() => (label()?.value ? (model.at() ?? undefined) : undefined)}
        anchor={below() ? "top" : "bottom"}
        offset={[0, below() ? 22 : -12]}
        class="pointer-events-none z-10"
      >
        <div class="flex items-center gap-1 whitespace-nowrap rounded-md border border-line bg-chrome px-2 py-1 text-base font-semibold leading-tight text-fg shadow-md tabular-nums">
          <Show when={label()?.toward != null}>
            <WindVane bearing={label()!.toward!} animate={false} class="size-5 flex-none text-accent" />
          </Show>
          {label()?.value}
        </div>
      </MapMarker>
      <Show when={rect()}>
        {(r) => (
          <div
            class="pointer-events-none absolute z-10 rounded border-2 border-accent"
            style={{
              left: `${r().left}px`,
              top: `${r().top}px`,
              width: `${r().width}px`,
              height: `${r().height}px`,
              "box-shadow": "0 0 0 1px var(--color-chrome), inset 0 0 0 1px var(--color-chrome)",
            }}
          />
        )}
      </Show>
    </>
  );
}
