// Distances and times of a plan: arrival at every stop, and where the boat is
// when. Stays are gaps in which the place stands still.

import { bearingDeg, rangeNm, type GeoPoint } from "../../../../core/chrome/geo";
import type { Sailed } from "../../routing";
import type { NoWay, PlanStop, PlanSummary, Timeline } from "../types";
import { nearestOnLine } from "./line";

export interface TimedLeg {
  readonly points: readonly GeoPoint[];
  readonly nm: number;
  readonly noWay?: NoWay;
  /** Then its times count, not the speed. */
  readonly sailed?: Sailed;
}

const HOUR = 3_600_000;
const MINUTE = 60_000;

export const legMs = (l: TimedLeg, speedKn: number): number =>
  l.sailed ? l.sailed.secs.reduce((a, b) => a + b, 0) * 1000 : (l.nm / speedKn) * HOUR;

export function summarize(
  stops: readonly PlanStop[],
  legs: readonly TimedLeg[],
  speedKn: number,
  departMs: number,
): PlanSummary | null {
  if (stops.length < 2 || legs.length !== stops.length - 1) return null;
  let nm = 0;
  let wait = 0;
  let under = 0;
  const marks = stops.map((s, i) => {
    if (i > 0) {
      nm += legs[i - 1]!.nm;
      under += legMs(legs[i - 1]!, speedKn);
    }
    if (i > 1) wait += stops[i - 1]!.stayMin * MINUTE;
    return { id: s.id, name: s.name, nm, etaMs: departMs + under + wait, stayMin: s.stayMin };
  });
  const etaMs = marks[marks.length - 1]!.etaMs;
  const bad = legs.findIndex((l) => l.noWay);
  return {
    nm,
    secs: (etaMs - departMs) / 1000,
    departMs,
    etaMs,
    marks,
    problem: bad < 0 ? null : { leg: bad, noWay: legs[bad]!.noWay! },
  };
}

export function buildTimeline(
  stops: readonly PlanStop[],
  legs: readonly TimedLeg[],
  speedKn: number,
  departMs: number,
): Timeline | null {
  if (stops.length < 2 || legs.length !== stops.length - 1) return null;
  // One entry per point, two where the boat stays.
  const points: GeoPoint[] = [];
  const times: number[] = [];
  /** Per entry, how the piece arriving there goes. */
  const hows: ReturnType<Timeline["how"]>[] = [];
  let t = departMs;
  const add = (p: GeoPoint, how: ReturnType<Timeline["how"]> = null): void => {
    hows.push(how);
    points.push(p);
    times.push(t);
  };
  legs.forEach((leg, i) => {
    const line = leg.points;
    if (i === 0) add(line[0]!);
    else if (stops[i]!.stayMin > 0) {
      t += stops[i]!.stayMin * MINUTE;
      add(line[0]!);
    }
    for (let k = 1; k < line.length; k++) {
      const nm = rangeNm(line[k - 1]!, line[k]!);
      const s = leg.sailed;
      const ms = (s?.secs[k - 1] ?? 0) * 1000 || (nm / speedKn) * HOUR;
      t += ms;
      add(line[k]!, {
        kn: ms > 0 ? (nm / ms) * HOUR : speedKn,
        engine: s?.engine[k - 1] ?? false,
        wind: s?.wind[k - 1] ?? null,
        byWind: !!s,
      });
    }
  });
  const last = points.length - 1;

  const courseAt = (i: number): number => {
    for (let k = i; k < last; k++) {
      if (rangeNm(points[k]!, points[k + 1]!) > 0) return bearingDeg(points[k]!, points[k + 1]!);
    }
    for (let k = Math.min(i, last); k > 0; k--) {
      if (rangeNm(points[k - 1]!, points[k]!) > 0) return bearingDeg(points[k - 1]!, points[k]!);
    }
    return 0;
  };

  return {
    t0: departMs,
    t1: times[last]!,
    where(ms) {
      if (ms <= departMs) return { lng: points[0]!.lng, lat: points[0]!.lat, courseDeg: courseAt(0) };
      if (ms >= times[last]!) return { lng: points[last]!.lng, lat: points[last]!.lat, courseDeg: courseAt(last) };
      let lo = 0;
      let hi = last;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (times[mid]! <= ms) lo = mid;
        else hi = mid;
      }
      const [a, b] = [points[lo]!, points[hi]!];
      const span = times[hi]! - times[lo]!;
      const f = span > 0 ? (ms - times[lo]!) / span : 0;
      return { lng: a.lng + (b.lng - a.lng) * f, lat: a.lat + (b.lat - a.lat) * f, courseDeg: courseAt(lo) };
    },
    how(ms) {
      let i = 1;
      while (i < last && times[i]! < ms) i++;
      return hows[i] ?? null;
    },
    when(p) {
      const near = nearestOnLine(points, p);
      const from = times[near.piece]!;
      return from + (times[Math.min(last, near.piece + 1)]! - from) * near.t;
    },
  };
}
