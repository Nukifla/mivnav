// The chart as a flat sheet (web Mercator, 0..1 across the world): screen px
// are one multiplication away, so nothing here asks the map per point. The
// chart is always north-up and flat (MapView turns rotation off).

import type { Map as MLMap } from "maplibre-gl";
import type { GeoPoint } from "../../../../../frontend/src/core/chrome/geo";

export interface XY {
  x: number;
  y: number;
}
/** x0, y0, x1, y1, … */
export type Path = Float64Array;

const RAD = Math.PI / 180;

export const worldX = (lng: number): number => (lng + 180) / 360;
export const worldY = (lat: number): number => 0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * RAD) / 2)) / (2 * Math.PI);
export const toWorld = (p: GeoPoint): XY => ({ x: worldX(p.lng), y: worldY(p.lat) });
export const toGeo = (p: XY): GeoPoint => {
  const lng = p.x * 360 - 180;
  return {
    lng: ((((lng + 180) % 360) + 360) % 360) - 180,
    lat: (2 * Math.atan(Math.exp((0.5 - p.y) * 2 * Math.PI)) - Math.PI / 2) / RAD,
  };
};

const cache = new WeakMap<readonly GeoPoint[], Path>();

/** A line on the sheet; over the date line it runs on instead of jumping back. */
export function pathOf(points: readonly GeoPoint[]): Path {
  const known = cache.get(points);
  if (known) return known;
  const out = new Float64Array(points.length * 2);
  let last = 0;
  points.forEach((p, i) => {
    let x = worldX(p.lng);
    if (i) x += Math.round(last - x);
    last = x;
    out[i * 2] = x;
    out[i * 2 + 1] = worldY(p.lat);
  });
  cache.set(points, out);
  return out;
}

/** From the sheet to screen px. */
export interface View {
  /** Px per world. */
  readonly k: number;
  readonly ox: number;
  readonly oy: number;
  /** World x of the middle: picks the copy of the world being looked at. */
  readonly cx: number;
}

export function viewOf(map: Pick<MLMap, "getZoom" | "getCenter" | "project">): View {
  const k = 512 * 2 ** map.getZoom();
  const c = map.getCenter();
  const at = map.project(c);
  const w = toWorld(c);
  return { k, ox: at.x - w.x * k, oy: at.y - w.y * k, cx: w.x };
}

export const sameView = (a: View | null, b: View): boolean => !!a && a.k === b.k && a.ox === b.ox && a.oy === b.oy;

/** Whole worlds to add to an x so it lies in the copy on screen. */
export const copyOf = (v: View, x: number): number => Math.round(v.cx - x);
export const toScreen = (v: View, p: XY): XY => ({ x: (p.x + copyOf(v, p.x)) * v.k + v.ox, y: p.y * v.k + v.oy });
export const fromScreen = (v: View, p: XY): XY => ({ x: (p.x - v.ox) / v.k, y: (p.y - v.oy) / v.k });

export interface Foot extends XY {
  /** Piece of the path, 0-based. */
  seg: number;
  d: number;
}

/** The point of `path` nearest to `p`, all on the sheet; null for no line. */
export function nearest(path: Path, p: XY): Foot | null {
  let best: Foot | null = null;
  const px = path.length ? p.x + Math.round(path[0]! - p.x) : 0;
  for (let i = 0; i + 3 < path.length; i += 2) {
    const ax = path[i]!;
    const ay = path[i + 1]!;
    const dx = path[i + 2]! - ax;
    const dy = path[i + 3]! - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (p.y - ay) * dy) / len2));
    const x = ax + dx * t;
    const y = ay + dy * t;
    const d = Math.hypot(x - px, y - p.y);
    if (!best || d < best.d) best = { x, y, seg: i / 2, d };
  }
  return best;
}

/** The line in two, each ending at `at`. */
export function splitAt(path: Path, at: XY): [Path, Path] {
  const f = nearest(path, at);
  if (!f) return [path, path];
  const cut = (f.seg + 1) * 2;
  const a = new Float64Array(cut + 2);
  a.set(path.subarray(0, cut));
  a[cut] = f.x;
  a[cut + 1] = f.y;
  const b = new Float64Array(path.length - cut + 2);
  b[0] = f.x;
  b[1] = f.y;
  b.set(path.subarray(cut), 2);
  return [a, b];
}
