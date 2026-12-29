// The forecast at a place and a moment, between the points of its grid. What
// it does not have stays missing: nothing here makes a number up.

import type { GeoPoint } from "../../../../core/chrome/geo";
import type { Box, ForecastGrid } from "../../routing";

export const KINDS = ["wind", "gust", "wave", "temp"] as const;
export type Kind = (typeof KINDS)[number];

export const MISSING = -32768;
const MS_TO_KN = 3600 / 1852;
/** So much of the four points around must be there: beside the land the waves
 * have only some. */
const ENOUGH = 0.45;

export const KIND: Record<Kind, { name: string; short: string; unit: string; text: (v: number) => string }> = {
  wind: { name: "Wind", short: "wind", unit: "kn", text: (v) => v.toFixed(0) },
  gust: { name: "Gusts", short: "gusts", unit: "kn", text: (v) => v.toFixed(0) },
  wave: { name: "Waves", short: "waves", unit: "m", text: (v) => v.toFixed(1) },
  temp: { name: "Temperature", short: "air", unit: "°C", text: (v) => (Math.round(v) || 0).toFixed(0) },
};

/** Where in the grid: the lower corner and how far into the cell. */
function placeIn(f: ForecastGrid, p: GeoPoint): { x: number; y: number; fx: number; fy: number } | null {
  let dx = p.lng - f.west;
  dx -= Math.floor(dx / 360) * 360;
  // Just west of the edge is a whole turn away from it.
  if (dx > 360 - 1e-6) dx = 0;
  const gx = dx / f.dlon;
  const gy = (p.lat - f.south) / f.dlat;
  if (gx > f.nx - 1 + 1e-9 || gy < -1e-9 || gy > f.ny - 1 + 1e-9) return null;
  const x = Math.min(Math.max(0, f.nx - 2), Math.floor(gx));
  const y = Math.min(Math.max(0, f.ny - 2), Math.max(0, Math.floor(gy)));
  return { x, y, fx: gx - x, fy: gy - y };
}

function timeIn(f: ForecastGrid, ms: number): { t: number; ft: number } | null {
  const T = f.timesMs;
  const n = T.length;
  if (n === 0 || ms > T[n - 1]!) return null;
  // The newest run may begin a little after now.
  if (ms <= T[0]!) return T[0]! - ms < 3 * 3_600_000 ? { t: 0, ft: 0 } : null;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (T[mid]! <= ms) lo = mid;
    else hi = mid;
  }
  return { t: lo, ft: (ms - T[lo]!) / (T[hi]! - T[lo]! || 1) };
}

/** One field, as reckoned from the corners it has. */
function read(f: ForecastGrid, a: Int16Array, g: NonNullable<ReturnType<typeof placeIn>>, t: number): number | null {
  let sum = 0;
  let weight = 0;
  for (let k = 0; k < 4; k++) {
    const i = k & 1;
    const j = k >> 1;
    const w = (i ? g.fx : 1 - g.fx) * (j ? g.fy : 1 - g.fy);
    if (w < 1e-9) continue;
    const v = a[(t * f.ny + g.y + j) * f.nx + g.x + i];
    if (v === undefined || v === MISSING) continue;
    sum += v * w;
    weight += w;
  }
  return weight >= ENOUGH ? sum / weight / 10 : null;
}

function between(f: ForecastGrid, a: Int16Array, p: GeoPoint, ms: number): number | null {
  const g = placeIn(f, p);
  const at = timeIn(f, ms);
  if (!g || !at) return null;
  const v0 = read(f, a, g, at.t);
  if (at.ft < 1e-6) return v0;
  const v1 = read(f, a, g, at.t + 1);
  return v0 === null || v1 === null ? null : v0 + (v1 - v0) * at.ft;
}

/** Where the wind blows to, knots east and north. */
export function windTo(f: ForecastGrid, p: GeoPoint, ms: number): readonly [number, number] | null {
  const u = between(f, f.u, p, ms);
  const v = between(f, f.v, p, ms);
  return u === null || v === null ? null : [u * MS_TO_KN, v * MS_TO_KN];
}

/** In the unit of `KIND`; null: the forecast has none there and then. */
export function valueAt(f: ForecastGrid, kind: Kind, p: GeoPoint, ms: number): number | null {
  if (kind === "wind") {
    const w = windTo(f, p, ms);
    return w && Math.hypot(w[0], w[1]);
  }
  const a = f[kind];
  if (!a) return null;
  const v = between(f, a, p, ms);
  return v === null ? null : kind === "gust" ? v * MS_TO_KN : v;
}

export const endOf = (f: ForecastGrid): number => f.timesMs[f.timesMs.length - 1] ?? 0;

// ── What to ask for ─────────────────────────────────────────────────────────

/** The box around some points, however they lie to the date line. */
export function boxOf(points: Iterable<GeoPoint>): Box | null {
  let first: number | null = null;
  let [w, e, s, n] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const p of points) {
    first ??= p.lng;
    const lng = p.lng + Math.round((first - p.lng) / 360) * 360;
    w = Math.min(w, lng);
    e = Math.max(e, lng);
    s = Math.min(s, p.lat);
    n = Math.max(n, p.lat);
  }
  return first === null ? null : { west: w, east: e, south: s, north: n };
}

/** Larger by `share` of itself on every side, at least `least` degrees. */
export function widened(b: Box, share: number, least = 0): Box {
  const dx = Math.max((b.east - b.west) * share, least);
  const dy = Math.max((b.north - b.south) * share, least);
  return { west: b.west - dx, east: b.east + dx, south: Math.max(-89, b.south - dy), north: Math.min(89, b.north + dy) };
}

export const contains = (outer: Box, b: Box): boolean => {
  const turn = Math.round((outer.west + outer.east - b.west - b.east) / 720) * 360;
  return outer.west <= b.west + turn + 1e-6 && outer.east >= b.east + turn - 1e-6 && outer.south <= b.south + 1e-6 && outer.north >= b.north - 1e-6;
};

/** Whole degrees round the world do no harm to an address, but this does. */
export function normal(b: Box): Box {
  if (b.east - b.west >= 360) return { ...b, west: -180, east: 180 };
  const turn = Math.floor((b.west + 180) / 360) * 360;
  const west = b.west - turn;
  const east = b.east - turn;
  return { ...b, west, east: east > 180 ? east - 360 : east };
}
