// Lines of equal value (isobars, isotherms) and the highs and lows between
// them, worked out on the screen for one moment. Pure — no map, no DOM.

import type { Feature, FeatureCollection } from "geojson";
import { sample, type Forecast } from "./packed";

export interface LineSpec {
  /** Between lines, and between the heavier, numbered ones. */
  every: number;
  main: number;
  /** Mark highs and lows. */
  extremes?: boolean;
}

/** Points along the longer side: these fields are smooth, and this keeps a
 * whole sea quick enough to follow the time slider. */
const FINEST = 90;
/** How far around a high or low must be higher or lower, degrees. */
const EXTREME_REACH = 1.5;
/** And by how much on average: a small bump inside a low is no high. */
const EXTREME_DEPTH = 1;

export const NO_LINES: FeatureCollection = { type: "FeatureCollection", features: [] };

interface Field {
  cols: number;
  rows: number;
  at: Float32Array;
  lng: (i: number) => number;
  lat: (j: number) => number;
}

function smoothField(fc: Forecast, plane: string, time: number): Field {
  const g = fc.grid;
  const shrink = Math.max(1, (Math.max(g.nx, g.ny) - 1) / (FINEST - 1));
  const cols = Math.max(2, Math.round((g.nx - 1) / shrink) + 1);
  const rows = Math.max(2, Math.round((g.ny - 1) / shrink) + 1);
  // A hair inside, so rounding never puts the last point off the grid.
  const inside = 1 - 1e-9;
  const lng = (i: number) => g.west + (i / (cols - 1)) * (g.nx - 1) * g.dlon * inside;
  const lat = (j: number) => g.south + (j / (rows - 1)) * (g.ny - 1) * g.dlat * inside;
  let at = new Float32Array(cols * rows);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) at[j * cols + i] = sample(fc, plane, lng(i), lat(j), time) ?? NaN;
  }
  // The file's values are rounded; without this the lines run in steps.
  for (let pass = 0; pass < 2; pass++) {
    const out = new Float32Array(at.length);
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        let sum = 0;
        let weight = 0;
        for (let b = -1; b <= 1; b++) {
          for (let a = -1; a <= 1; a++) {
            // Mirrored at the edge, or the lines would bend there.
            const x = i + a < 0 || i + a >= cols ? i - a : i + a;
            const y = j + b < 0 || j + b >= rows ? j - b : j + b;
            const w = (2 - Math.abs(a)) * (2 - Math.abs(b));
            sum += w * at[Math.min(rows - 1, Math.max(0, y)) * cols + Math.min(cols - 1, Math.max(0, x))]!;
            weight += w;
          }
        }
        out[j * cols + i] = sum / weight;
      }
    }
    at = out;
  }
  return { cols, rows, at, lng, lat };
}

/** The line at `level` as strings of points in grid units (marching squares). */
export function contour(at: ArrayLike<number>, cols: number, rows: number, level: number): [number, number][][] {
  const points = new Map<number, [number, number]>();
  const next = new Map<number, number[]>();
  const above = (k: number) => at[k]! >= level;
  // An edge starts at a grid point and goes right (even) or up (odd).
  const edge = (i: number, j: number, up: 0 | 1): number => {
    const k = j * cols + i;
    const id = k * 2 + up;
    if (!points.has(id)) {
      const a = at[k]!;
      const f = (level - a) / (at[up ? k + cols : k + 1]! - a);
      points.set(id, up ? [i, j + f] : [i + f, j]);
    }
    return id;
  };
  const join = (a: number, b: number) => {
    for (const [p, q] of [[a, b], [b, a]] as const) {
      const list = next.get(p);
      if (list) list.push(q);
      else next.set(p, [q]);
    }
  };
  for (let j = 0; j < rows - 1; j++) {
    for (let i = 0; i < cols - 1; i++) {
      const k = j * cols + i;
      const sum = at[k]! + at[k + 1]! + at[k + cols]! + at[k + cols + 1]!;
      if (Number.isNaN(sum)) continue;
      const sw = above(k);
      const se = above(k + 1);
      const nw = above(k + cols);
      const ne = above(k + cols + 1);
      const cut: number[] = [];
      if (sw !== se) cut.push(edge(i, j, 0));
      if (se !== ne) cut.push(edge(i + 1, j, 1));
      if (nw !== ne) cut.push(edge(i, j + 1, 0));
      if (sw !== nw) cut.push(edge(i, j, 1));
      if (cut.length === 2) join(cut[0]!, cut[1]!);
      else if (cut.length === 4) {
        // A saddle: the middle decides which corners belong together.
        const same = sum / 4 >= level === sw;
        join(cut[0]!, cut[same ? 1 : 3]!);
        join(cut[2]!, cut[same ? 3 : 1]!);
      }
    }
  }
  const out: [number, number][][] = [];
  const walk = (from: number) => {
    const line = [points.get(from)!];
    let here = from;
    for (;;) {
      const to = next.get(here)?.pop();
      if (to === undefined) break;
      const back = next.get(to)!;
      back.splice(back.indexOf(here), 1);
      line.push(points.get(to)!);
      here = to;
    }
    if (line.length > 1) out.push(line);
  };
  // Open lines from their ends first; what is left are rings.
  for (const [id, list] of next) if (list.length === 1) walk(id);
  for (const [id, list] of next) if (list.length > 0) walk(id);
  return out;
}

const isMultiple = (v: number, of: number): boolean => Math.abs(v / of - Math.round(v / of)) < 1e-6;

export function linesAt(fc: Forecast, plane: string, time: number, spec: LineSpec): FeatureCollection {
  const f = smoothField(fc, plane, time);
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of f.at) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!Number.isFinite(lo)) return NO_LINES;
  const features: Feature[] = [];
  for (let n = Math.ceil(lo / spec.every); n * spec.every <= hi; n++) {
    const level = n * spec.every;
    for (const line of contour(f.at, f.cols, f.rows, level)) {
      features.push({
        type: "Feature",
        properties: { value: level, main: isMultiple(level, spec.main) },
        geometry: { type: "LineString", coordinates: line.map(([x, y]) => [f.lng(x), f.lat(y)]) },
      });
    }
  }
  if (spec.extremes) features.push(...extremes(f));
  return { type: "FeatureCollection", features };
}

function extremes(f: Field): Feature[] {
  const rx = Math.ceil(EXTREME_REACH / ((f.lng(1) - f.lng(0)) * Math.cos((f.lat(f.rows / 2) * Math.PI) / 180)));
  const ry = Math.ceil(EXTREME_REACH / (f.lat(1) - f.lat(0)));
  const out: Feature[] = [];
  for (let j = ry; j < f.rows - ry; j++) {
    for (let i = rx; i < f.cols - rx; i++) {
      const v = f.at[j * f.cols + i]!;
      let high = true;
      let low = true;
      for (let b = -ry; (high || low) && b <= ry; b++) {
        for (let a = -rx; a <= rx; a++) {
          if (a === 0 && b === 0) continue;
          const o = f.at[(j + b) * f.cols + i + a]!;
          // Of two equal ones the first counts.
          const first = b > 0 || (b === 0 && a > 0);
          if (o > v || (o === v && !first)) high = false;
          if (o < v || (o === v && !first)) low = false;
        }
      }
      if (high === low) continue;
      let around = 0;
      for (const [a, b] of [[-rx, 0], [rx, 0], [0, -ry], [0, ry]] as const) around += f.at[(j + b) * f.cols + i + a]! / 4;
      if (Math.abs(around - v) < EXTREME_DEPTH) continue;
      out.push({
        type: "Feature",
        properties: { extreme: high ? "H" : "L", value: Math.round(v) },
        geometry: { type: "Point", coordinates: [f.lng(i), f.lat(j)] },
      });
    }
  }
  return out;
}
