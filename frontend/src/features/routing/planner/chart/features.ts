// The plan at rest as map features. Pure: ./overlay.ts puts them on the map.

import type { Feature, FeatureCollection, Point } from "geojson";
import type { GeoPoint } from "../../../../core/chrome/geo";
import type { PlanLeg, PlanStop, PlanWay, Timeline } from "../types";
import { isPale, strokeOf, type Stroke } from "./look";
import { nearest, pathOf, toWorld, type Path } from "./world";

/** What a drag takes off the map and draws itself, and what lights up: every
 * feature of a thing carries the thing's number as its id. A leg is known by
 * the stop it arrives at, so it keeps its number when others come and go. */
export const stopKey = (id: string): string => `s:${id}`;
export const legKey = (arrival: string): string => `l:${arrival}`;
export const wayKey = (arrival: string): string => `w:${arrival}`;

export function createIds(): (key: string) => number {
  const ids = new Map<string, number>();
  return (key) => {
    let id = ids.get(key);
    if (id === undefined) ids.set(key, (id = ids.size + 1));
    return id;
  };
}

export const collection = (features: Feature[]): FeatureCollection => ({ type: "FeatureCollection", features });
export const EMPTY: FeatureCollection = collection([]);

/** Longitudes that run on over the date line, as MapLibre wants a line. */
function coords(points: readonly GeoPoint[]): [number, number][] {
  let last = points[0]?.lng ?? 0;
  return points.map((p) => {
    const lng = p.lng + Math.round((last - p.lng) / 360) * 360;
    last = lng;
    return [lng, p.lat];
  });
}

export const line = (points: readonly GeoPoint[], properties: object, id?: number): Feature => ({
  type: "Feature",
  ...(id === undefined ? {} : { id }),
  properties,
  geometry: { type: "LineString", coordinates: coords(points) },
});
export const point = (p: GeoPoint, properties: object, id?: number): Feature<Point> => ({
  type: "Feature",
  ...(id === undefined ? {} : { id }),
  properties,
  geometry: { type: "Point", coordinates: [p.lng, p.lat] },
});

/** The leg in pieces of one stroke each. */
export function strokesOf(leg: PlanLeg): { stroke: Stroke; points: readonly GeoPoint[] }[] {
  const out: { stroke: Stroke; points: GeoPoint[] }[] = [];
  for (let i = 1; i < leg.points.length; i++) {
    const plain = strokeOf(leg, leg.approximate[i - 1] ?? false, leg.checkManually[i - 1] ?? false);
    const stroke = plain === "line" && leg.sailed?.engine[i - 1] ? "engine" : plain;
    const last = out.at(-1);
    if (last?.stroke === stroke) last.points.push(leg.points[i]!);
    else out.push({ stroke, points: [leg.points[i - 1]!, leg.points[i]!] });
  }
  return out;
}

export const hasOtherWay = (l: PlanLeg): boolean => l.mode === "auto" && l.state === "ok" && l.ways.length > 1;

export type StopShape = "stop" | "last" | "quiet";
export function shapeOf(stops: readonly PlanStop[], i: number): StopShape {
  if (i > 0 && i === stops.length - 1) return "last";
  return stops[i]!.quiet ? "quiet" : "stop";
}

export function planFeatures(
  stops: readonly PlanStop[],
  legs: readonly PlanLeg[],
  id: (key: string) => number,
): FeatureCollection {
  const out: Feature[] = [];
  legs.forEach((l, i) => {
    const to = stops[i + 1];
    if (!to) return;
    if (hasOtherWay(l))
      l.ways.forEach((w, k) => {
        if (k !== l.chosen && w.points.length > 1) out.push(line(w.points, { kind: "way" }, id(wayKey(to.id))));
      });
    for (const s of strokesOf(l)) out.push(line(s.points, { kind: "leg", stroke: s.stroke, pale: isPale(l) }, id(legKey(to.id))));
  });
  stops.forEach((s, i) => {
    // The boat draws itself.
    if (s.boat) return;
    const shape = shapeOf(stops, i);
    out.push(point(s, { kind: "stop", shape, name: shape === "quiet" ? "" : s.name }, id(stopKey(s.id))));
  });
  return collection(out);
}

// ── Written on the chart ─────────────────────────────────────────────────────

export const HOUR = 3_600_000;

/** Every how many hours a mark fits, at `pxPerHour` along the route. */
export function hourStep(pxPerHour: number): number {
  return [1, 2, 3, 6, 12].find((h) => pxPerHour * h > 62) ?? 24;
}

export interface HourMark {
  readonly ms: number;
  readonly at: GeoPoint;
  readonly courseDeg: number;
}

/** Whole hours of the clock along the way. Not while the boat lies still, and
 * not within `clearNm` of a stop. */
export function hourMarks(t: Timeline, step: number, stops: readonly GeoPoint[], clearNm: number): HourMark[] {
  const out: HourMark[] = [];
  const d = new Date(t.t0);
  d.setMinutes(0, 0, 0);
  for (let ms = d.getTime() + HOUR; ms < t.t1; ms += HOUR) {
    if (new Date(ms).getHours() % step) continue;
    const at = t.where(ms);
    if (stops.some((s) => nmApart(s, at) < clearNm)) continue;
    out.push({ ms, at: { lng: at.lng, lat: at.lat }, courseDeg: at.courseDeg });
  }
  return out;
}

/** Near enough for two points in sight of each other. */
export function nmApart(a: GeoPoint, b: GeoPoint): number {
  let dx = a.lng - b.lng;
  dx -= Math.round(dx / 360) * 360;
  return Math.hypot(dx * Math.cos((a.lat * Math.PI) / 180), a.lat - b.lat) * 60;
}

/** Points of the other way, the one furthest from the chosen way first: where
 * its label can stand. */
export function labelSpots(way: PlanWay, chosen: PlanWay): { at: GeoPoint; d: number }[] {
  const other: Path = pathOf(chosen.points);
  const pts = way.points;
  const out: { at: GeoPoint; d: number }[] = [];
  // Long pieces have their furthest point somewhere inside.
  const per = Math.max(1, Math.round(60 / Math.max(1, pts.length - 1)));
  for (let i = 1; i < pts.length; i++)
    for (let k = 0; k < per; k++) {
      const f = k / per;
      const a = pts[i - 1]!;
      const b = pts[i]!;
      const at = { lng: a.lng + (b.lng - a.lng) * f, lat: a.lat + (b.lat - a.lat) * f };
      out.push({ at, d: nearest(other, toWorld(at))?.d ?? 0 });
    }
  return out.sort((a, b) => b.d - a.d);
}
