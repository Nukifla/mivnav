// Px and degrees behind the measuring line: where it starts out, which end is
// under a finger, the ruler marks and the reading's side. Pure, no map.

import { wrapLonDeltaDeg } from "../../core/cpa";
import type { GeoPoint } from "../../core/chrome/geo";

export interface XY {
  x: number;
  y: number;
}

export interface Room {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** How long the line is when it first appears, px. */
const FIRST_PX = 130;
/** Kept free between a new end and the edge of the visible chart, px. */
const MARGIN = 56;
/** The way a new line points when there is no course to go by. */
const FIRST_DEG = 55;

export const middleOf = (r: Room): XY => ({ x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 });

/** The far end of a new line: a short way off `from`, near `deg` when that is
 * on the visible chart. From a place out of sight it is the chart's middle. */
export function firstEnd(from: XY, room: Room, deg: number = FIRST_DEG): XY {
  const inside = (p: XY, m: number) =>
    p.x >= room.left + m && p.x <= room.right - m && p.y >= room.top + m && p.y <= room.bottom - m;
  if (!inside(from, 0)) return middleOf(room);
  const len = Math.min(FIRST_PX, 0.35 * Math.min(room.right - room.left, room.bottom - room.top));
  const to = (d: number): XY => {
    const a = (d * Math.PI) / 180;
    return { x: from.x + Math.sin(a) * len, y: from.y - Math.cos(a) * len };
  };
  for (const turn of [0, 45, -45, 90, -90, 135, -135, 180]) {
    const p = to(deg + turn);
    if (inside(p, MARGIN)) return p;
  }
  return to(deg);
}

export type End = "from" | "to";

/** The end within `reach` px of `p`, the nearer of two. */
export function endAt(p: XY, ends: { from: XY | null; to: XY | null }, reach: number): End | null {
  const d = (q: XY | null) => (q ? Math.hypot(q.x - p.x, q.y - p.y) : Infinity);
  const from = d(ends.from);
  const to = d(ends.to);
  if (Math.min(from, to) > reach) return null;
  return to <= from ? "to" : "from";
}

/** MapLibre's world is 512 px wide at zoom 0. */
export const pxPerNm = (zoom: number, lat: number): number =>
  (512 * 2 ** zoom) / (360 * 60 * Math.cos((lat * Math.PI) / 180));

const M = 1 / 1852;
const STEPS_NM = [10 * M, 50 * M, 100 * M, 500 * M, 1, 5, 10, 50, 100, 500];
const MIN_TICK_PX = 11;
/** Far more than fit on a screen: a long line, zoomed in at one end. */
const MOST_TICKS = 300;

/** The round distance between two ruler marks, or null for none. */
export function tickStep(lengthNm: number, pxNm: number): number | null {
  const step = STEPS_NM.find((s) => s * pxNm >= MIN_TICK_PX && lengthNm / s <= MOST_TICKS);
  return step !== undefined && step < lengthNm ? step : null;
}

const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const mercLat = (y: number) => (Math.atan(Math.sinh(y)) * 180) / Math.PI;

/** The point a share `t` along the line as the chart draws it. */
export function along(from: GeoPoint, to: GeoPoint, t: number): GeoPoint {
  const y = mercY(from.lat);
  return { lng: from.lng + wrapLonDeltaDeg(to.lng - from.lng) * t, lat: mercLat(y + (mercY(to.lat) - y) * t) };
}

export interface Tick extends GeoPoint {
  /** Every fifth. */
  long: boolean;
}

export function ticksOf(from: GeoPoint, to: GeoPoint, lengthNm: number, step: number): Tick[] {
  const out: Tick[] = [];
  for (let i = 1; i * step < lengthNm; i++) out.push({ ...along(from, to, (i * step) / lengthNm), long: i % 5 === 0 });
  return out;
}

export type LabelAnchor = "left" | "bottom" | "bottom-left" | "bottom-right";

/** Which corner of the reading touches the line's middle: it stands on the
 * upper side, clear of the line whatever way that runs. */
export function labelAnchor(brgDeg: number): LabelAnchor {
  const t = ((brgDeg % 180) + 180) % 180;
  if (t < 15 || t > 165) return "left";
  if (t > 75 && t < 105) return "bottom";
  return t < 90 ? "bottom-right" : "bottom-left";
}
