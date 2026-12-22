// The bar's wording: numbers in, plain words out. No DOM.

import { formatRange, padDeg } from "../../format";
import { knotsFromMs } from "../../cpa";
import type { NavStale } from "./types";

export const NONE = "—";

export interface Measure {
  v: string;
  u: string;
}

/** The app's own range format; from 100 nm the hundredths go, they only cost
 * room. */
export function range(nm: number | null | undefined): Measure {
  if (nm === null || nm === undefined || !Number.isFinite(nm)) return { v: NONE, u: "" };
  if (nm >= 99.995) return { v: nm.toFixed(0), u: "nm" };
  const r = formatRange(nm);
  return { v: r.value, u: r.unit };
}
export const rangeText = (nm: number | null | undefined): string => {
  const r = range(nm);
  return r.u ? `${r.v} ${r.u}` : r.v;
};

export const metres = (m: number | null): string => (m === null ? NONE : `${Math.round(m)} m`);

/** `40 s`, `15 min`, `1 h 37`, `2 d 4 h`. */
export function lasting(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec) || sec < 0) return NONE;
  if (sec < 59.5) return `${Math.round(sec)} s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ${String(min % 60).padStart(2, "0")}`;
  const hours = Math.round(sec / 3600);
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Local time, and which day when that is not today. */
export function clock(ms: number | null, now: number): { time: string; day: string } {
  if (ms === null || !Number.isFinite(ms)) return { time: NONE, day: "" };
  const d = new Date(ms);
  const n = new Date(now);
  const p = (x: number) => String(x).padStart(2, "0");
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const days = Math.round(
    (Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())) / 864e5,
  );
  const day = days === 0 ? "" : Math.abs(days) < 7 ? DAYS[d.getDay()]! : `${d.getDate()} ${MONTHS[d.getMonth()]!}`;
  return { time, day };
}
export function clockText(ms: number | null, now: number): string {
  const c = clock(ms, now);
  return c.day ? `${c.day} ${c.time}` : c.time;
}

export const degrees = (d: number | null): string => (d === null ? NONE : `${padDeg(((d % 360) + 360) % 360)}°`);

export function turnText(deg: number | null): string {
  if (deg === null) return "Last";
  const t = Math.round(deg);
  return t === 0 ? "0°" : `${Math.abs(t)}° ${t < 0 ? "P" : "S"}`;
}

type Xte = { nm: number; side: "L" | "R" } | null | undefined;

/** Right of the track means steer left. */
export const steerTo = (x: Xte): "left" | "right" | null => (x ? (x.side === "R" ? "left" : "right") : null);

export function steerText(x: Xte, short: boolean): string {
  const to = steerTo(x);
  if (!to) return "";
  return short ? `${to === "left" ? "Left" : "Right"} ${rangeText(x!.nm)}` : `Steer ${to}, ${rangeText(x!.nm)}`;
}

export function offTrackText(x: Xte): string {
  if (!x) return NONE;
  const r = range(x.nm);
  return r.v === "0" ? "0 m" : `${r.v} ${r.u} ${x.side === "R" ? "S" : "P"}`;
}

export function staleText(s: NavStale, narrow = false): string {
  const what = s.why === "gps" ? "GPS" : "link";
  return narrow ? `${s.why === "gps" ? "GPS" : "Link"} lost, ${lasting(s.age)}` : `No ${what} for ${lasting(s.age)}`;
}
/** For the tab, where there is room for little else. */
export const staleTag = (s: NavStale): string => `${s.why === "gps" ? "GPS" : "Link"} ${lasting(s.age)}`;

export function shiftText(deg: number | null): string {
  if (deg === null) return NONE;
  const d = Math.round(deg);
  return d === 0 ? "0°" : `${Math.abs(d)}° ${d < 0 ? "left" : "right"}`;
}

export const windText = (ms: number | null): string => (ms === null ? NONE : `${knotsFromMs(ms).toFixed(1)} kn`);
export const speedText = (kn: number | null): string => (kn === null ? NONE : `${kn.toFixed(1)} kn`);
export const depthText = (m: number | null): string => (m === null ? NONE : `${m >= 100 ? m.toFixed(0) : m.toFixed(1)} m`);

/** The marks worth a notch: closer than `gap` to the one before they would
 * only make a grey smear. `keep` always gets one. */
export function notches<T extends { at: number; index: number }>(marks: readonly T[], width: number, keep: number, gap = 6): T[] {
  const out: T[] = [];
  for (const m of marks) {
    if (m.index === 0) continue;
    const last = out[out.length - 1];
    if (last && (m.at - last.at) * width < gap) {
      if (m.index !== keep) continue;
      if (last.index !== keep) out.pop();
    }
    out.push(m);
  }
  return out;
}
