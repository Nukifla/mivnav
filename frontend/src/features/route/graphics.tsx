// How the values of a followed route look in the new dashboard.

import { formatRange, padDeg } from "../../core/format";
import { deviation, progress } from "../../core/shell/values/draw";
import type { FaceReading, InstrumentGraphics, Stat } from "../../core/shell/values/types";
import { rangeNm } from "../../core/chrome/geo";
import type { Route, Waypoint } from "../../core/routes";
import { sailedPart } from "./index";
import { formatWhen } from "../legTable/table";

/** What the pictures need from the routes feature, all live. */
export interface RouteSource {
  metrics: () => {
    brgDeg: number;
    dtwNm: number;
    dtgNm: number;
    ttgSec: number;
    ttgDestSec: number;
    xte: { nm: number; side: "L" | "R" } | null;
  } | null;
  leg: () => { index: number; to: Waypoint; route: Route } | null;
}

export type RouteValueId =
  | "route.wpt"
  | "route.brg"
  | "route.dtw"
  | "route.dtg"
  | "route.xte"
  | "route.eta"
  | "route.ttg"
  | "route.ttd";

/** Off track further than this is worth a colour (`route.xte`'s own limit). */
const OFF_NM = 0.1;
/** The ends of the off-track scale. */
const SCALE_NM = 0.2;

/** `17 min`, then `1:17 h`; nothing when there is no arrival to speak of. */
export function howLong(sec: number): FaceReading | null {
  if (!Number.isFinite(sec) || sec < 0) return null;
  const min = Math.round(sec / 60);
  if (min < 60) return { value: String(min), unit: "min" };
  if (min < 6000) return { value: `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}`, unit: "h" };
  return { value: String(Math.round(min / 1440)), unit: "days" };
}

/** `15:44`, with the day as its unit when that is not today. */
export function arrival(sec: number, nowMs = Date.now()): FaceReading | null {
  if (!Number.isFinite(sec) || sec < 0) return null;
  const t = formatWhen(nowMs + sec * 1000, nowMs);
  const cut = t.lastIndexOf(" ");
  return cut < 0 ? { value: t } : { value: t.slice(cut + 1), unit: t.slice(0, cut) };
}

/** Each mark as a share of the whole route, and the route's length. */
export function shares(points: readonly { lat: number; lon: number }[]): { at: number[]; totalNm: number } {
  const run = [0];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    run.push(run[i - 1] + rangeNm({ lat: a.lat, lng: a.lon }, { lat: b.lat, lng: b.lon }));
  }
  const totalNm = run[run.length - 1] ?? 0;
  return { at: totalNm > 0 ? run.slice(1).map((r) => r / totalNm) : [], totalNm };
}

const NONE: readonly number[] = [];
const text = (r: FaceReading | null) => (r ? `${r.value}${r.unit ? ` ${r.unit}` : ""}` : "—");

export function routeGraphics(src: RouteSource): Record<RouteValueId, InstrumentGraphics> {
  const m = () => src.metrics();
  let last: { of: readonly Waypoint[]; n: number; s: ReturnType<typeof shares> } | null = null;
  const measured = () => {
    const l = src.leg();
    if (!l) return null;
    const w = l.route.waypoints;
    const sailed = sailedPart(w, l.index);
    if (last?.of !== w || last.n !== sailed.length) last = { of: w, n: sailed.length, s: shares(sailed) };
    return last.s;
  };
  const bar = progress({
    done: () => {
      const s = measured();
      const now = m();
      return s && now && s.totalNm > 0 ? 1 - now.dtgNm / s.totalNm : null;
    },
    marks: () => measured()?.at ?? NONE,
  });
  const nm = (v: number): FaceReading => formatRange(v);
  const markName = () => {
    const l = src.leg();
    return l ? l.to.name.trim() || `Mark ${l.index + 1}` : null;
  };
  /** A reading that exists only while there is a leg and a position. */
  const of = (f: (x: NonNullable<ReturnType<typeof m>>) => FaceReading | null) => () => {
    const x = m();
    return x ? f(x) : null;
  };
  const facts = (f: (x: NonNullable<ReturnType<typeof m>>) => Stat[]) => () => {
    const x = m();
    return x ? f(x) : [];
  };
  const line = { medium: bar, large: bar, needsFix: true };
  const off = () => {
    const x = m()?.xte;
    return x ? (x.nm / SCALE_NM) * (x.side === "R" ? 1 : -1) : null;
  };
  const beside = deviation({ off, warn: () => (m()?.xte?.nm ?? 0) > OFF_NM });

  return {
    "route.wpt": {
      ...line,
      name: "Next mark",
      read: () => {
        const n = markName();
        return n === null ? null : { value: n };
      },
      stats: facts((x) => [
        { label: "distance", value: text(nm(x.dtwNm)) },
        { label: "bearing", value: `${padDeg(x.brgDeg)}°` },
        { label: "time", value: text(howLong(x.ttgSec)) },
      ]),
    },
    "route.brg": {
      name: "Bearing",
      code: "BTW",
      usual: "000°",
      needsFix: true,
      read: of((x) => ({ value: `${padDeg(x.brgDeg)}°` })),
      stats: facts((x) => [{ label: markName() ?? "mark", value: text(nm(x.dtwNm)) }]),
    },
    "route.dtw": {
      ...line,
      name: "To mark",
      code: "DTW",
      usual: "00.00",
      read: of((x) => nm(x.dtwNm)),
      stats: facts((x) => [
        { label: "bearing", value: `${padDeg(x.brgDeg)}°` },
        { label: "time", value: text(howLong(x.ttgSec)) },
        { label: "next", value: markName() ?? "—" },
      ]),
    },
    "route.dtg": {
      ...line,
      name: "To go",
      code: "DTG",
      usual: "00.00",
      read: of((x) => nm(x.dtgNm)),
      stats: facts((x) => [
        { label: "time left", value: text(howLong(x.ttgDestSec)) },
        { label: "arrival", value: text(arrival(x.ttgDestSec)) },
      ]),
    },
    "route.xte": {
      name: "Off track",
      code: "XTE",
      usual: "000",
      needsFix: true,
      medium: beside,
      large: beside,
      read: of((x) => {
        if (!x.xte) return null;
        const r = nm(x.xte.nm);
        // The side the boat is on; nothing to say on the line itself.
        return Number(r.value) === 0 ? r : { value: r.value, unit: `${r.unit} ${x.xte.side === "R" ? "S" : "P"}` };
      }),
      stats: facts((x) =>
        x.xte && x.xte.nm > OFF_NM ? [{ label: "steer", value: x.xte.side === "R" ? "Left" : "Right" }] : [],
      ),
    },
    "route.eta": {
      ...line,
      name: "Arrival",
      code: "ETA",
      usual: "00:00",
      read: of((x) => arrival(x.ttgDestSec)),
      stats: facts((x) => [
        { label: "to go", value: text(nm(x.dtgNm)) },
        { label: "time left", value: text(howLong(x.ttgDestSec)) },
      ]),
    },
    "route.ttg": {
      ...line,
      name: "Mark in",
      code: "TTW",
      usual: "0:00",
      read: of((x) => howLong(x.ttgSec)),
      stats: facts((x) => [
        { label: "distance", value: text(nm(x.dtwNm)) },
        { label: "next", value: markName() ?? "—" },
      ]),
    },
    "route.ttd": {
      ...line,
      name: "Time left",
      code: "TTD",
      usual: "0:00",
      read: of((x) => howLong(x.ttgDestSec)),
      stats: facts((x) => [
        { label: "to go", value: text(nm(x.dtgNm)) },
        { label: "arrival", value: text(arrival(x.ttgDestSec)) },
      ]),
    },
  };
}
