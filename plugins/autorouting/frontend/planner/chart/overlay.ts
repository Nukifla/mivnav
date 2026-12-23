// The plan at rest on the map: three small sources, each sent again only when
// what it shows changed. What lights up, and what a drag takes over
// (./live.ts), is feature state: in the next frame, with no trip through
// MapLibre's worker.

import type { GeoJSONSource, Map as MLMap } from "maplibre-gl";
import { untrack, type Accessor } from "solid-js";
import { addLayer } from "../../../../../frontend/src/core/layers/addLayer";
import { Z, type Overlay } from "../../../../../frontend/src/core/layers/overlay";
import { lazyImage } from "../../../../../frontend/src/core/map/lazyImages";
import { TEXT_FONT } from "../../../../../frontend/src/core/style/expr";
import type { GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import type { PlannerCtx } from "../ctx";
import { clock, nm1 } from "../parts/format";
import { isDark } from "../parts/sun";
import {
  collection,
  createIds,
  EMPTY,
  hasOtherWay,
  hourMarks,
  hourStep,
  labelSpots,
  legKey,
  line,
  planFeatures,
  point,
  stopKey,
  wayKey,
} from "./features";
import { colorsOf, LOOK, type Colors } from "./look";
import { toScreen, toWorld, viewOf } from "./world";

const PLAN = "planner-plan";
/** Hours along the way and the length of the other way. */
const NOTES = "planner-notes";
/** What is being looked at: a moment, a spot, a held point, a preview. */
const LOOKED = "planner-looked";

type Spec = Parameters<MLMap["addLayer"]>[0];
type Expr = unknown;

const is = (key: string, value: string): Expr => ["==", ["get", key], value];
const all = (...e: Expr[]): Expr => ["all", ...e];
const state = (name: "off" | "on"): Expr => ["boolean", ["feature-state", name], false];
const shown = (opacity: Expr): Expr => ["case", state("off"), 0, opacity];
const wider = (px: number, by: number = LOOK.wider): Expr => ["case", state("on"), px + by, px];
const paleOr = (full: number): Expr => ["case", ["get", "pale"], full * LOOK.pale, full];
const byShape = (stop: number, last: number, quiet: number): Expr => [
  "match",
  ["get", "shape"],
  "last",
  last,
  "quiet",
  quiet,
  stop,
];

const ROUND = { "line-cap": "round", "line-join": "round" } as const;
const isLeg = is("kind", "leg");
const isStop = is("kind", "stop");
const stroke = (s: string): Expr => all(isLeg, is("stroke", s));
const label = { "text-font": TEXT_FONT, "text-padding": 3, "text-optional": true } as const;

const tickIcon = (c: Colors): string => `planner-tick-${c.route}-${c.halo}`;

/** Bottom to top. */
function layers(c: Colors): Spec[] {
  const text = { "text-color": c.text, "text-halo-color": c.halo, "text-halo-width": 1.6 };
  const leg = (id: string, s: string, color: string, dash?: readonly number[]): unknown => ({
    id,
    type: "line",
    source: PLAN,
    filter: stroke(s),
    layout: ROUND,
    paint: {
      "line-color": color,
      "line-width": wider(LOOK.line),
      "line-opacity": shown(paleOr(1)),
      ...(dash ? { "line-dasharray": [...dash] } : {}),
    },
  });
  const hours = (id: string, upright: boolean): unknown => ({
    id,
    type: "symbol",
    source: NOTES,
    filter: all(is("kind", "hour"), ["==", ["get", "upright"], upright]),
    layout: {
      ...label,
      "icon-image": tickIcon(c),
      "icon-rotate": ["get", "course"],
      "icon-rotation-alignment": "map",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "text-field": ["get", "text"],
      "text-size": 12,
      // Beside the line, never on it.
      "text-variable-anchor": upright ? ["left", "right"] : ["top", "bottom"],
      "text-radial-offset": upright ? 0.9 : 0.7,
    },
    paint: { ...text, "text-color": ["case", ["get", "dark"], c.amber, c.text] },
  });
  return [
    {
      id: "planner-way-halo",
      type: "line",
      source: PLAN,
      filter: is("kind", "way"),
      layout: ROUND,
      paint: { "line-color": c.halo, "line-width": wider(LOOK.way.halo, LOOK.way.hotWider), "line-opacity": shown(1) },
    },
    {
      id: "planner-way",
      type: "line",
      source: PLAN,
      filter: is("kind", "way"),
      layout: ROUND,
      paint: {
        "line-color": c.route,
        "line-width": wider(LOOK.way.line, LOOK.way.hotWider),
        "line-opacity": shown(["case", state("on"), LOOK.way.hotOpacity, LOOK.way.opacity]),
      },
    },
    {
      id: "planner-halo",
      type: "line",
      source: PLAN,
      filter: isLeg,
      layout: ROUND,
      paint: { "line-color": c.halo, "line-width": wider(LOOK.halo), "line-opacity": shown(1) },
    },
    leg("planner-line", "line", c.route),
    leg("planner-dash", "dash", c.route, LOOK.dash),
    leg("planner-check", "check", c.amber),
    leg("planner-guess", "guess", c.amber, LOOK.dash),
    leg("planner-none", "none", c.amber, LOOK.dots),
    {
      id: "planner-preview-halo",
      type: "line",
      source: LOOKED,
      filter: is("kind", "preview"),
      layout: ROUND,
      paint: { "line-color": c.halo, "line-width": LOOK.preview.halo },
    },
    {
      id: "planner-preview",
      type: "line",
      source: LOOKED,
      filter: is("kind", "preview"),
      layout: ROUND,
      paint: { "line-color": c.route, "line-width": LOOK.preview.line, "line-opacity": LOOK.preview.opacity },
    },
    {
      id: "planner-preview-to",
      type: "circle",
      source: LOOKED,
      filter: is("kind", "preview-to"),
      paint: { "circle-radius": LOOK.preview.dot, "circle-color": c.route, "circle-stroke-width": 2, "circle-stroke-color": c.halo },
    },
    hours("planner-hours-side", true),
    hours("planner-hours-over", false),
    {
      id: "planner-way-nm",
      type: "symbol",
      source: NOTES,
      filter: is("kind", "way-nm"),
      layout: { ...label, "text-field": ["get", "text"], "text-size": 13, "text-variable-anchor": ["left", "right"], "text-radial-offset": 0.8 },
      paint: text,
    },
    {
      id: "planner-glow",
      type: "circle",
      source: PLAN,
      filter: isStop,
      paint: {
        "circle-radius": LOOK.glow,
        "circle-color": c.route,
        "circle-opacity": shown(["case", state("on"), LOOK.glowOpacity, 0]),
      },
    },
    {
      id: "planner-stop-halo",
      type: "circle",
      source: PLAN,
      filter: isStop,
      paint: {
        "circle-radius": byShape(LOOK.stop + LOOK.stopHalo, LOOK.last + LOOK.stopHalo, LOOK.quiet + LOOK.stopHalo - 1),
        "circle-color": c.halo,
        "circle-opacity": shown(1),
      },
    },
    {
      id: "planner-stops",
      type: "circle",
      source: PLAN,
      filter: isStop,
      paint: {
        // MapLibre puts the stroke outside the radius, the canvas centres it.
        "circle-radius": byShape(
          LOOK.stop - LOOK.stopStroke / 2,
          LOOK.last - LOOK.stopStroke / 2,
          LOOK.quiet - LOOK.quietStroke / 2,
        ),
        "circle-stroke-width": byShape(LOOK.stopStroke, LOOK.stopStroke, LOOK.quietStroke),
        "circle-color": ["match", ["get", "shape"], "last", c.route, c.halo],
        "circle-stroke-color": c.route,
        "circle-opacity": shown(1),
        "circle-stroke-opacity": shown(1),
      },
    },
    {
      id: "planner-last-dot",
      type: "circle",
      source: PLAN,
      filter: all(isStop, is("shape", "last")),
      paint: { "circle-radius": LOOK.lastDot, "circle-color": c.halo, "circle-opacity": shown(1) },
    },
    {
      id: "planner-names",
      type: "symbol",
      source: PLAN,
      filter: isStop,
      layout: { ...label, "text-field": ["get", "name"], "text-size": 13, "text-anchor": "bottom", "text-offset": [0, -0.95], "text-max-width": 14 },
      paint: { ...text, "text-opacity": shown(1) },
    },
    {
      id: "planner-ring-halo",
      type: "circle",
      source: LOOKED,
      filter: is("kind", "ring"),
      paint: { "circle-radius": 7.5, "circle-opacity": 0, "circle-stroke-width": 5, "circle-stroke-color": c.halo },
    },
    {
      id: "planner-ring",
      type: "circle",
      source: LOOKED,
      filter: is("kind", "ring"),
      paint: {
        "circle-radius": 8.75,
        "circle-opacity": 0,
        "circle-stroke-width": 2.5,
        "circle-stroke-color": ["case", ["get", "warn"], c.amber, c.route],
      },
    },
    {
      id: "planner-ring-text",
      type: "symbol",
      source: LOOKED,
      filter: is("kind", "ring"),
      layout: { ...label, "text-field": ["get", "text"], "text-size": 14, "text-anchor": "bottom", "text-offset": [0, -1], "text-allow-overlap": true },
      paint: { ...text, "text-color": ["case", ["get", "warn"], c.amber, c.route] },
    },
    {
      id: "planner-at",
      type: "circle",
      source: LOOKED,
      filter: is("kind", "at"),
      paint: {
        "circle-radius": 6.5,
        "circle-color": ["case", ["get", "dark"], c.amber, c.route],
        "circle-stroke-width": 2.5,
        "circle-stroke-color": c.halo,
      },
    },
    {
      id: "planner-at-text",
      type: "symbol",
      source: LOOKED,
      filter: is("kind", "at"),
      layout: {
        "text-font": TEXT_FONT,
        "text-field": ["format", ["get", "text"], {}, ["get", "place"], { "font-scale": 0.78, "text-color": c.text }],
        "text-size": 16,
        "text-justify": "auto",
        "text-variable-anchor": ["left", "right"],
        "text-radial-offset": 0.95,
        "text-allow-overlap": true,
        "text-ignore-placement": true,
      },
      paint: { ...text, "text-color": ["case", ["get", "dark"], c.amber, c.route] },
    },
  ] as unknown as Spec[];
}

/** A short bar across the line; turned with the course. */
function tickImage(c: Colors): ImageData {
  const el = document.createElement("canvas");
  el.width = el.height = 36;
  const g = el.getContext("2d", { willReadFrequently: true })!;
  g.scale(2, 2);
  g.lineCap = "round";
  for (const [color, width] of [
    [c.halo, 5],
    [c.route, 2],
  ] as const) {
    g.strokeStyle = color;
    g.lineWidth = width;
    g.beginPath();
    g.moveTo(4, 9);
    g.lineTo(14, 9);
    g.stroke();
  }
  return g.getImageData(0, 0, el.width, el.height);
}

export interface PlanOverlay {
  readonly overlay: Overlay;
  /** Take a stop and the legs into and out of it off the map; it stays so,
   * also for the data that comes next, until `release`. */
  hold(keys: readonly string[]): void;
  release(): void;
  /** Is everything that was sent also on the map? */
  ready(): boolean;
}

/** `over`: the moment under the mouse on the line. `own`: the preview is drawn
 * by the canvas, not here. */
export function createPlanOverlay(ctx: PlannerCtx, over: Accessor<number | null>, own: Accessor<boolean>): PlanOverlay {
  const { planner, places, ui } = ctx;
  const id = createIds();
  let map: MLMap | null = null;
  let painted = "";
  let held: readonly string[] = [];
  let lit: string[] = [];
  let sent: Partial<Record<string, readonly unknown[]>> = {};

  const setState = (keys: readonly string[], s: Record<string, boolean>) => {
    if (!map?.getSource(PLAN)) return;
    for (const k of keys) map.setFeatureState({ source: PLAN, id: id(k) }, s);
  };

  /** Send `make()` unless it would be made from the very same things. */
  const send = (source: string, from: readonly unknown[], make: () => ReturnType<typeof collection>) => {
    const was = sent[source];
    if (was && was.length === from.length && was.every((v, i) => v === from[i])) return;
    const src = map?.getSource(source) as GeoJSONSource | undefined;
    if (!src) return;
    sent[source] = from;
    src.setData(make());
  };

  /** Notes depend on the scale and, for the label, on what is in sight. */
  const notes = () => {
    const m = map;
    if (!m) return;
    const t = planner.timeline();
    const stops = planner.stops();
    const legs = planner.legs();
    const quiet =
      !planner.open() ||
      ui.view() !== "route" ||
      planner.dragging() ||
      planner.legs().some((l) => l.state === "none" || l.state === "planning");
    const looking = ui.at() !== null || over() !== null;
    const speed = planner.speedKn();
    ctx.palette();
    if (quiet) return send(NOTES, [null], () => EMPTY);
    const v = viewOf(m);
    const pxPerNm = v.k / 21_600 / Math.cos((m.getCenter().lat * Math.PI) / 180);
    const step = hourStep(speed * pxPerNm);
    const box = m.getContainer();
    const pad = m.getPadding();
    const seen = (p: GeoPoint): boolean => {
      const s = toScreen(v, toWorld(p));
      return (
        s.x > pad.left! + 20 && s.x < box.clientWidth - pad.right! - 90 && s.y > pad.top! + 24 && s.y < box.clientHeight - pad.bottom! - 24
      );
    };
    const ways = legs.flatMap((l) => {
      if (!hasOtherWay(l)) return [];
      const way = l.ways[1 - l.chosen]!;
      const spots = spotsOf(way, l.ways[l.chosen]!);
      const best = spots.find((s) => seen(s.at));
      return best && best.d * v.k > 30 ? [{ at: best.at, nm: way.nm }] : [];
    });
    // Stops the hours keep clear of: about their own size on screen.
    const clear = 11 / pxPerNm;
    send(NOTES, [t, stops, legs, looking, step, ...ways.map((w) => w.at)], () =>
      collection([
        ...(t && !looking
          ? hourMarks(t, step, stops, clear).map((h) => {
              const c = ((h.courseDeg % 180) + 180) % 180;
              return point(h.at, {
                kind: "hour",
                text: clock(h.ms),
                course: h.courseDeg,
                upright: c < 50 || c > 130,
                dark: isDark(h.ms, h.at),
              });
            })
          : []),
        ...ways.map((w) => point(w.at, { kind: "way-nm", text: nm1(w.nm) })),
      ]),
    );
  };
  const spotCache = new WeakMap<object, ReturnType<typeof labelSpots>>();
  const spotsOf = (way: Parameters<typeof labelSpots>[0], chosen: Parameters<typeof labelSpots>[1]) => {
    let s = spotCache.get(way);
    if (!s) spotCache.set(way, (s = labelSpots(way, chosen)));
    return s;
  };

  // The name beside the moment looked at: asked once it stands still.
  let nameTimer: ReturnType<typeof setTimeout> | undefined;
  let named: { ms: number; text: string } | null = null;

  const looked = () => {
    const open = planner.open();
    const route = open && ui.view() === "route";
    const sel = ui.selection();
    const spot = ui.spot();
    const problem = planner.summary()?.problem ?? null;
    const t = planner.timeline();
    const ms = ui.at() ?? over();
    const preview = ui.preview();
    const mine = own();
    const dragging = planner.dragging();
    const at = route && !dragging && ms !== null ? ms : null;
    clearTimeout(nameTimer);
    if (at !== null && t && named?.ms !== at)
      nameTimer = setTimeout(async () => {
        const text = await places.nameAt(t.where(at));
        if (!text || untrack(() => ui.at() ?? over()) !== at) return;
        named = { ms: at, text };
        untrack(looked);
      }, 160);
    const shownPreview = open && !route && !mine ? preview : null;
    const held = route && sel && "point" in sel ? sel.point : null;
    const warn = route && !dragging ? problem : null;
    const ring = route && !dragging ? spot : null;
    send(LOOKED, [shownPreview, held, warn, ring, at, at === null ? null : t, named?.ms === at ? named : null], () => {
      const out: ReturnType<typeof collection>["features"] = [];
      if (shownPreview) {
        if (shownPreview.points.length > 1) out.push(line(shownPreview.points, { kind: "preview" }));
        out.push(point(shownPreview.to, { kind: "preview-to" }));
      }
      if (warn?.noWay.at)
        out.push(
          point(warn.noWay.at, { kind: "ring", warn: true, text: warn.noWay.depthM === undefined ? "" : `${warn.noWay.depthM.toFixed(1)} m` }),
        );
      if (held) out.push(point(held, { kind: "ring", warn: false, text: "" }));
      if (ring) out.push(point(ring.at, { kind: "ring", warn: false, text: ring.text }));
      if (at !== null && t) {
        const when = Math.max(t.t0, Math.min(t.t1, at));
        const p = t.where(when);
        const place = named?.ms === at ? `\n${named.text}` : "";
        out.push(point(p, { kind: "at", text: clock(when), place, dark: isDark(when, p) }));
      }
      return collection(out);
    });
  };

  const light = () => {
    const stops = planner.stops();
    const sel = planner.open() && ui.view() === "route" ? ui.selection() : null;
    const hot = planner.open() && ui.view() === "route" ? ui.hot() : null;
    const next: string[] = [];
    if (sel && "stop" in sel) next.push(stopKey(sel.stop));
    if (sel && "leg" in sel && stops[sel.leg + 1]) next.push(legKey(stops[sel.leg + 1]!.id));
    if (hot?.stop) next.push(stopKey(hot.stop));
    if (hot?.leg !== undefined && stops[hot.leg + 1]) next.push(hot.way === undefined ? legKey(stops[hot.leg + 1]!.id) : wayKey(stops[hot.leg + 1]!.id));
    setState(
      lit.filter((k) => !next.includes(k)),
      { on: false },
    );
    setState(
      next.filter((k) => !lit.includes(k)),
      { on: true },
    );
    lit = next;
  };

  const update = () => {
    const open = planner.open();
    const stops = planner.stops();
    const legs = planner.legs();
    const searching = ui.view() === "search";
    // Looking for a first or other target: the old plan would be in the way.
    const hide = !open || (searching && ui.searchFor().kind === "to");
    send(PLAN, [hide, hide ? null : stops, hide ? null : legs], () => (hide ? EMPTY : planFeatures(stops, legs, id)));
    notes();
    looked();
    light();
  };

  const paint = (m: MLMap) => {
    const c = colorsOf(ctx.palette());
    const now = JSON.stringify(c);
    if (now === painted) return;
    painted = now;
    lazyImage(m, tickIcon(c), () => tickImage(c), 2);
    for (const l of layers(c) as { id: string; paint?: object; layout?: object }[]) {
      if (!m.getLayer(l.id)) continue;
      for (const [k, v] of Object.entries(l.paint ?? {})) if (k.includes("color")) m.setPaintProperty(l.id, k, v);
      for (const [k, v] of Object.entries(l.layout ?? {})) if (k === "icon-image" || k === "text-field") m.setLayoutProperty(l.id, k, v);
    }
  };

  const onMoveEnd = () => untrack(notes);

  return {
    overlay: {
      id: "planner",
      layerIds: layers(colorsOf("day")).map((l) => l.id),
      z: Z.route + 0.5,
      ensure(m) {
        if (map !== m) {
          map = m;
          m.on("moveend", onMoveEnd);
        }
        const c = colorsOf(untrack(ctx.palette));
        lazyImage(m, tickIcon(c), () => tickImage(c), 2);
        for (const s of [PLAN, NOTES, LOOKED]) {
          if (m.getSource(s)) continue;
          // tolerance 0: the line must be the very same as the canvas draws.
          m.addSource(s, { type: "geojson", data: EMPTY, tolerance: 0 });
          delete sent[s];
          if (s === PLAN) {
            lit = [];
            setState(held, { off: true });
          }
        }
        let added = false;
        for (const l of layers(c))
          if (!m.getLayer(l.id)) {
            addLayer(m, l);
            added = true;
          }
        if (added) painted = "";
      },
      update,
      paint,
    },
    hold(keys) {
      setState(
        held.filter((k) => !keys.includes(k)),
        { off: false },
      );
      held = keys;
      setState(keys, { off: true });
    },
    release() {
      setState(held, { off: false });
      held = [];
    },
    ready: () => !map?.getSource(PLAN) || map.isSourceLoaded(PLAN),
  };
}
