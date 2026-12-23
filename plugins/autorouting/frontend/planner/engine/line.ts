// Plain geometry of lines on the water.

import { rangeNm, type GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import { projectOntoLeg } from "../../../../../frontend/src/features/route";
import type { CheckReason } from "../../routing";
import type { PlanWay } from "../types";

export const straightNm = rangeNm;

export const bare = (p: GeoPoint): GeoPoint => ({ lng: p.lng, lat: p.lat });

export function lineNm(points: readonly GeoPoint[]): number {
  let nm = 0;
  for (let i = 1; i < points.length; i++) nm += rangeNm(points[i - 1]!, points[i]!);
  return nm;
}

export const wayOf = (
  points: readonly GeoPoint[],
  approximate: readonly boolean[],
  checkManually: readonly boolean[] = [],
  reasons: readonly CheckReason[] = [],
): PlanWay => ({
  points,
  nm: lineNm(points),
  approximate,
  checkManually,
  ...(reasons.length ? { reasons } : {}),
});

export const reversedWay = (w: PlanWay): PlanWay => ({
  points: [...w.points].reverse(),
  nm: w.nm,
  approximate: [...w.approximate].reverse(),
  checkManually: [...w.checkManually].reverse(),
  ...(w.reasons ? { reasons: w.reasons.map((r) => ({ ...r, leg: w.points.length - 2 - r.leg })) } : {}),
});

/** Nobody checked it. */
export const straightWay = (a: GeoPoint, b: GeoPoint): PlanWay => wayOf([bare(a), bare(b)], [true]);

/** Where on the line `p` is nearest: the piece, the foot, how far off. */
export function nearestOnLine(
  line: readonly GeoPoint[],
  p: GeoPoint,
): { piece: number; t: number; at: GeoPoint; nm: number } {
  let best = { piece: 0, t: 0, at: line[0]!, nm: rangeNm(line[0]!, p) };
  for (let i = 0; i < line.length - 1; i++) {
    const f = projectOntoLeg(p, line[i]!, line[i + 1]!);
    if (f.distNm < best.nm) best = { piece: i, t: f.t, at: f.point, nm: f.distNm };
  }
  return best;
}

export const distanceToLine = (line: readonly GeoPoint[], p: GeoPoint): number => nearestOnLine(line, p).nm;

/** What is left of `way` for a boat at `p`; undefined when it is not on it. */
export function restOfWay(way: PlanWay, p: GeoPoint, withinNm: number): PlanWay | undefined {
  const near = nearestOnLine(way.points, p);
  if (near.nm > withinNm) return undefined;
  const reasons = way.reasons?.filter((r) => r.leg >= near.piece).map((r) => ({ ...r, leg: r.leg - near.piece }));
  return wayOf([bare(p), ...way.points.slice(near.piece + 1)], way.approximate.slice(near.piece), way.checkManually.slice(near.piece), reasons);
}

/** `points`, but from `a` to `b`: the shape of a line whose ends moved a bit. */
export const withEnds = (points: readonly GeoPoint[], a: GeoPoint, b: GeoPoint): GeoPoint[] => [
  bare(a),
  ...points.slice(1, -1),
  bare(b),
];

/** Is `way` worth showing beside `best`: clearly longer, or elsewhere? */
export function wayIsOther(best: PlanWay, way: PlanWay): boolean {
  if (way.nm > best.nm * 1.04) return true;
  const apart = Math.max(0.3, best.nm * 0.05);
  return way.points.some((p) => distanceToLine(best.points, p) > apart);
}
