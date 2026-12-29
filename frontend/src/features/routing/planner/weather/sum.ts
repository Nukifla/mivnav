// A whole trip in figures, for the two ways beside each other and the graphs.

import { rangeNm, type GeoPoint } from "../../../../core/chrome/geo";
import type { ForecastGrid } from "../../routing";
import type { TimedLeg } from "../engine/timeline";
import type { PlanStop, Timeline } from "../types";
import { valueAt, type Kind } from "./forecast";

const HOUR = 3_600_000;
const MINUTE = 60_000;
/** The weather is looked up this often on the way. */
const EVERY_MS = 30 * MINUTE;

export interface TripSum {
  readonly nm: number;
  /** With the stays. */
  readonly secs: number;
  readonly etaMs: number;
  /** While under way. */
  readonly avgKn: number;
  /** null: no forecast for (some of) the trip. */
  readonly avgWind: number | null;
  readonly mostWind: number | null;
  readonly mostGust: number | null;
  readonly mostWave: number | null;
  readonly coldest: number | null;
  /** null: not by the wind. */
  readonly engineSecs: number | null;
  readonly engineStarts: number | null;
  readonly tacks: number | null;
  readonly tooWindy: boolean;
  readonly tooHigh: boolean;
  /** null: not by the wind, or no waves in the forecast. */
  readonly roughSecs: number | null;
  /** Currents were counted, all the way. */
  readonly currents: boolean;
  /** The forecast ends before the trip does, or has gaps on the way. */
  readonly partly: boolean;
}

export function sumTrip(
  stops: readonly PlanStop[],
  legs: readonly TimedLeg[],
  speedKn: number,
  departMs: number,
  forecast: ForecastGrid | null,
): TripSum {
  let t = departMs;
  let nm = 0;
  let sea = 0;
  let engine = 0;
  let starts = 0;
  let tacks = 0;
  let tooWindy = false;
  let tooHigh = false;
  let rough: number | null = null;
  let currents = legs.length > 0;
  let sailed = legs.length > 0;
  let [wind, windMs, missing] = [0, 0, 0];
  let [most, gust, wave, cold]: (number | null)[] = [null, null, null, null];
  const higher = (a: number | null, b: number | null): number | null => (b === null ? a : a === null ? b : Math.max(a, b));
  const look = (kind: Kind, p: GeoPoint, ms: number): number | null => (forecast ? valueAt(forecast, kind, p, ms) : null);

  legs.forEach((leg, i) => {
    if (i > 0) t += stops[i]!.stayMin * MINUTE;
    const s = leg.sailed;
    if (s) {
      tacks += s.tacks;
      tooWindy ||= s.tooWindy;
      tooHigh ||= !!s.tooHigh;
      if (s.roughSecs !== undefined) rough = (rough ?? 0) + s.roughSecs;
      most = higher(most, s.mostWindKn ?? null);
    } else sailed = false;
    currents &&= !!s?.currents;
    // Counted from the pieces: the departures compared count the way out of
    // a harbour as well.
    // A stay turns the engine off; a mere bend does not.
    let on = i > 0 && stops[i]!.stayMin === 0 && !!legs[i - 1]!.sailed?.engine.at(-1);
    for (let k = 1; k < leg.points.length; k++) {
      const [a, b] = [leg.points[k - 1]!, leg.points[k]!];
      const d = rangeNm(a, b);
      const ms = (s?.secs[k - 1] ?? 0) * 1000 || (d / speedKn) * HOUR;
      const now = s?.engine[k - 1] ?? false;
      if (now) engine += ms / 1000;
      if (now && !on) starts++;
      on = now;
      const n = Math.max(1, Math.ceil(ms / EVERY_MS));
      for (let j = 0; j < n; j++) {
        const f = (j + 0.5) / n;
        const p = { lng: a.lng + turned(b.lng - a.lng) * f, lat: a.lat + (b.lat - a.lat) * f };
        const at = t + ms * f;
        const kn = look("wind", p, at) ?? s?.wind[k - 1]?.kn ?? null;
        if (kn === null) missing += ms / n;
        else {
          wind += (kn * ms) / n;
          windMs += ms / n;
          most = higher(most, kn);
        }
        gust = higher(gust, look("gust", p, at));
        wave = higher(wave, look("wave", p, at));
        const c = look("temp", p, at);
        if (c !== null) cold = cold === null ? c : Math.min(cold, c);
      }
      t += ms;
      sea += ms;
    }
    nm += leg.nm;
  });
  return {
    nm,
    secs: (t - departMs) / 1000,
    etaMs: t,
    avgKn: sea > 0 ? (nm / sea) * HOUR : speedKn,
    avgWind: windMs > 0 ? wind / windMs : null,
    mostWind: most,
    mostGust: gust,
    mostWave: wave,
    coldest: cold,
    engineSecs: sailed ? engine : null,
    engineStarts: sailed ? starts : null,
    tacks: sailed ? tacks : null,
    tooWindy,
    tooHigh,
    roughSecs: rough,
    currents,
    partly: windMs > 0 && missing > 0,
  };
}

const turned = (d: number): number => d - Math.round(d / 360) * 360;

/** Values all along the trip, `n` steps; null where there are none. */
export function alongTrip(t: Timeline, n: number, value: (ms: number) => number | null): (number | null)[] {
  return Array.from({ length: n + 1 }, (_, i) => value(t.t0 + ((t.t1 - t.t0) * i) / n));
}

/** A graph 1000 wide and `h` high as path data, one shape for each stretch
 * without a gap, and the lowest and highest value in it. */
export function graphOf(values: readonly (number | null)[], h: number): { d: string; low: number; high: number } | null {
  const have = values.filter((v) => v !== null);
  if (have.length < 2) return null;
  const low = Math.min(...have);
  const high = Math.max(...have);
  // From zero, unless below it: half as high must be half as much.
  const base = Math.min(0, low);
  const span = Math.max(high - base, 1e-6);
  const x = (i: number): string => ((i / (values.length - 1)) * 1000).toFixed(1);
  const y = (v: number): string => (h - ((v - base) / span) * h * 0.92).toFixed(1);
  let d = "";
  let from = -1;
  values.forEach((v, i) => {
    if (v !== null) {
      d += from < 0 ? `M${x(i)} ${h}V${y(v)}` : `L${x(i)} ${y(v)}`;
      if (from < 0) from = i;
    }
    if (from >= 0 && (v === null || i === values.length - 1)) {
      d += `L${x(v === null ? i - 1 : i)} ${h}Z`;
      from = -1;
    }
  });
  return { d, low, high };
}
