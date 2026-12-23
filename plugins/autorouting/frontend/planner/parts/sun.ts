// Sunrise and sunset for any place and moment, without time zones: everything
// is UTC milliseconds. NOAA's solar equations (good to about a minute).

import type { GeoPoint } from "../../../../../frontend/src/core/chrome/geo";

const DAY = 86_400_000;
const MIN = 60_000;
const RAD = Math.PI / 180;
/** The sun's upper edge on the horizon, refraction included. */
const HORIZON = -0.833;
const J2000 = Date.UTC(2000, 0, 1, 12);

const sin = (d: number): number => Math.sin(d * RAD);
const cos = (d: number): number => Math.cos(d * RAD);

/** Declination in degrees and the equation of time in minutes. */
function sunAt(ms: number): { dec: number; eot: number } {
  const t = (ms - J2000) / DAY / 36_525;
  const l0 = (280.46646 + t * (36_000.76983 + t * 0.0003032)) % 360;
  const m = 357.52911 + t * (35_999.05029 - 0.0001537 * t);
  const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
  const c =
    sin(m) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    sin(2 * m) * (0.019993 - 0.000101 * t) +
    sin(3 * m) * 0.000289;
  const node = 125.04 - 1934.136 * t;
  const lon = l0 + c - 0.00569 - 0.00478 * sin(node);
  const tilt = 23.4392911 - 0.0130042 * t + 0.00256 * cos(node);
  const y = Math.tan((tilt / 2) * RAD) ** 2;
  const eot =
    y * sin(2 * l0) -
    2 * e * sin(m) +
    4 * e * y * sin(m) * cos(2 * l0) -
    0.5 * y * y * sin(4 * l0) -
    1.25 * e * e * sin(2 * m);
  return { dec: Math.asin(sin(tilt) * sin(lon)) / RAD, eot: (4 * eot) / RAD };
}

/** Height of the sun over the horizon, degrees. */
export function sunAltitude(ms: number, p: GeoPoint): number {
  const { dec, eot } = sunAt(ms);
  const minutes = (((ms % DAY) + DAY) % DAY) / MIN;
  const hour = (minutes + eot + 4 * p.lng) / 4 - 180;
  return Math.asin(sin(p.lat) * sin(dec) + cos(p.lat) * cos(dec) * cos(hour)) / RAD;
}

export const isDark = (ms: number, p: GeoPoint): boolean => sunAltitude(ms, p) < HORIZON;

export interface SunEvent {
  readonly ms: number;
  /** Sunrise, else sunset. */
  readonly up: boolean;
}

/** A place, or where the boat is at a moment. */
export type SunPlace = GeoPoint | ((ms: number) => GeoPoint);

/** Every sunrise and sunset in a stretch of time, in order. None: the sun stays
 * up or down all through it (ask `isDark` at either end). */
export function sunEvents(t0: number, t1: number, place: SunPlace): SunEvent[] {
  const at = typeof place === "function" ? place : () => place;
  const out: SunEvent[] = [];
  // Noon there can fall into the UTC day before or after.
  for (let d = Math.floor(t0 / DAY) - 1; d <= Math.floor(t1 / DAY) + 1; d++) {
    for (const up of [true, false]) {
      let ms = d * DAY + DAY / 2;
      let found = true;
      // Sun and boat move while we look for the moment: settles in a few steps.
      for (let i = 0; i < 6; i++) {
        const p = at(ms);
        const { dec, eot } = sunAt(ms);
        const noon = d * DAY + (720 - 4 * wrap(p.lng) - eot) * MIN;
        const c = (sin(HORIZON) - sin(p.lat) * sin(dec)) / (cos(p.lat) * cos(dec));
        // Near the start and end of the polar day the first guess can miss.
        found = Math.abs(c) <= 1;
        const half = (Math.acos(Math.max(-1, Math.min(1, c))) / RAD) * 4 * MIN;
        const next = up ? noon - half : noon + half;
        if (found && Math.abs(next - ms) < 1000) {
          ms = next;
          break;
        }
        ms = next;
      }
      if (found && ms > t0 && ms < t1) out.push({ ms, up });
    }
  }
  return out.sort((a, b) => a.ms - b.ms);
}

const wrap = (lng: number): number => ((((lng + 180) % 360) + 360) % 360) - 180;

/** Stops of a gradient for a stretch of light and dark: `at` is 0..1. */
export interface Shade {
  readonly at: number;
  readonly dark: boolean;
}

/** The stretch as runs of light and dark, the first one starting at 0. */
export function shades(t0: number, t1: number, place: SunPlace): Shade[] {
  const at = typeof place === "function" ? place : () => place;
  const span = t1 - t0 || 1;
  const events = sunEvents(t0, t1, place);
  const first = events[0];
  return [
    { at: 0, dark: first ? first.up : isDark(t0, at(t0)) },
    ...events.map((e) => ({ at: (e.ms - t0) / span, dark: !e.up })),
  ];
}

/** The runs as a CSS gradient; `soft` is half the width of each dusk. */
export function shadeGradient(list: readonly Shade[], soft: number): string {
  const paint = (dark: boolean): string => (dark ? "var(--rp-dk)" : "var(--rp-lt)");
  const pct = (v: number): string => `${(Math.max(0, Math.min(1, v)) * 100).toFixed(2)}%`;
  const stops = list.flatMap((s, i) =>
    i === 0 ? [`${paint(s.dark)} 0%`] : [`${paint(!s.dark)} ${pct(s.at - soft)}`, `${paint(s.dark)} ${pct(s.at + soft)}`],
  );
  return `linear-gradient(90deg, ${[...stops, `${paint(list[list.length - 1]!.dark)} 100%`].join(", ")})`;
}
