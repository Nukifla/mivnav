// The plan as a saved route and back, and the plan kept on this device when
// the planner is closed.

import type { GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import type { Route, Waypoint } from "../../../../../frontend/src/core/routes";
import { wpPoint } from "../../../../../frontend/src/features/route";
import type { PlanLeg, PlanStop } from "../types";
import { emptyDoc, type Doc, type DocLeg } from "./doc";
import { bare, straightNm, wayOf } from "./line";

/** This near to the boat a route starts at the boat. */
export const AT_BOAT_NM = 0.1;
const MAX_NAME = 64;
/** A drawn route with more points than this is one line, not a list of stops. */
const MAX_DRAWN_STOPS = 60;

export const clip = (name: string): string => name.slice(0, MAX_NAME);

/** The waypoints of a plan: its stops, and the bends of the ways between. A
 * leg nobody checked is marked so (`approximate`), one that is straight on
 * purpose says that instead: the boat may be steered along it. */
export function toWaypoints(
  stops: readonly PlanStop[],
  legs: readonly PlanLeg[],
  nameOf: (s: PlanStop) => string,
  mintId: () => string,
): Waypoint[] {
  const stopAt = (i: number): Waypoint => {
    const s = stops[i]!;
    const leg = legs[i - 1];
    return {
      id: s.id,
      name: s.quiet && i > 0 && i < stops.length - 1 ? "" : clip(nameOf(s)),
      lat: s.lat,
      lon: s.lng,
      approximate: leg?.mode === "auto" ? (leg.approximate[leg.approximate.length - 1] ?? false) : false,
      stop: true,
      ...(s.stayMin > 0 ? { stay_min: s.stayMin } : {}),
      ...(leg?.mode === "straight" ? { straight: true } : {}),
    };
  };
  return stops.flatMap((_, i) => {
    const leg = legs[i - 1];
    const bends =
      leg?.points.slice(1, -1).map((p, k) => ({
        id: mintId(),
        name: "Waypoint",
        lat: p.lat,
        lon: p.lng,
        approximate: leg.approximate[k] ?? false,
        stop: false,
      })) ?? [];
    return [...bends, stopAt(i)];
  });
}

export const isoSeconds = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

/** Which waypoints are the stops of `route`, and is it drawn by hand? */
function stopsOf(wps: readonly Waypoint[]): { at: number[]; drawn: boolean } {
  const last = wps.length - 1;
  const marked = wps.some((w) => w.stop);
  const all = !marked || wps.every((w) => w.stop);
  // Every point chosen, none by the router: made in the manual editor, or
  // imported. Its lines are the user's own.
  if (all && last > 1) {
    return last < MAX_DRAWN_STOPS
      ? { at: wps.map((_, i) => i), drawn: true }
      : { at: [0, last], drawn: false };
  }
  return { at: wps.flatMap((w, i) => (w.stop || i === 0 || i === last ? [i] : [])), drawn: false };
}

/** `route` as a plan. Its lines are kept as they were saved. */
export function fromRoute(
  route: Route,
  boat: GeoPoint | null,
  nowMs: number,
  mintId: () => string,
): { doc: Doc; /** Per stop, its place in `route.waypoints`. */ at: number[] } {
  const wps = route.waypoints;
  const { at, drawn } = stopsOf(wps);
  const stops = at.map((k, i): PlanStop => {
    const w = wps[k]!;
    const p = wpPoint(w);
    const boatHere = i === 0 && boat !== null && straightNm(p, boat) < AT_BOAT_NM;
    const name = w.name.trim();
    return {
      id: mintId(),
      ...p,
      // "Boat" is where the boat was then.
      name: boatHere ? "Boat" : i === 0 && name === "Boat" ? "" : name,
      boat: boatHere,
      quiet: i > 0 && i < at.length - 1 && name === "" && !w.stay_min,
      stayMin: w.stay_min ?? 0,
    };
  });
  const legs = at.slice(1).map((k, i): DocLeg => {
    const piece = wps.slice(at[i]!, k + 1);
    if ((drawn || wps[k]!.straight) && piece.length === 2) return { mode: "straight", chosen: 0 };
    return {
      mode: "auto",
      chosen: 0,
      given: wayOf(
        piece.map(wpPoint),
        piece.slice(1).map((w) => w.approximate ?? false),
      ),
    };
  });
  const depart = route.depart_at ? Date.parse(route.depart_at) : NaN;
  return {
    doc: {
      ...emptyDoc(route.plan_speed_kn),
      stops,
      legs,
      departMs: depart > nowMs ? depart : null,
      from: route.id,
    },
    at,
  };
}

// ── The plan closed without sailing it ─────────────────────────────────────

export interface LastPlan {
  title: string;
  nm: number;
  doc: Doc;
}

/** `checkManually` is not kept: neither here nor in a saved route.
 * The plan with its lines in it, so it is there at once, also offline. */
export function keepable(doc: Doc, legs: readonly PlanLeg[]): Doc {
  return {
    ...doc,
    from: null,
    legs: doc.legs.map((l, i) => {
      const leg = legs[i];
      return l.mode === "auto" && leg?.state === "ok"
        ? { mode: l.mode, chosen: 0, given: { points: leg.points.map(bare), nm: leg.nm, approximate: leg.approximate, checkManually: [] } }
        : { mode: l.mode, chosen: 0 };
    }),
  };
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isPoint = (v: unknown): boolean => !!v && num((v as GeoPoint).lng) && num((v as GeoPoint).lat);

/** What an older version, or a hand, left in the storage. */
export function coerceLast(raw: unknown): LastPlan | null {
  const l = raw as LastPlan | null | undefined;
  const d = l?.doc;
  if (!d || typeof l.title !== "string" || !num(l.nm) || !num(d.speedKn)) return null;
  if (!Array.isArray(d.stops) || !Array.isArray(d.legs) || d.stops.length < 2) return null;
  if (d.legs.length !== d.stops.length - 1 || !d.stops.every(isPoint)) return null;
  return {
    title: l.title,
    nm: l.nm,
    doc: {
      stops: d.stops.map((s, i) => ({
        id: typeof s.id === "string" ? s.id : `last-${i}`,
        lng: s.lng,
        lat: s.lat,
        name: typeof s.name === "string" ? s.name : "",
        boat: i === 0 && s.boat === true,
        quiet: s.quiet === true,
        stayMin: num(s.stayMin) ? s.stayMin : 0,
      })),
      legs: d.legs.map((g) => {
        const w = g?.given;
        const ok =
          w && Array.isArray(w.points) && w.points.length > 1 && w.points.every(isPoint) && Array.isArray(w.approximate);
        return {
          mode: g?.mode === "straight" ? ("straight" as const) : ("auto" as const),
          chosen: 0,
          ...(ok ? { given: wayOf(w.points, w.points.slice(1).map((_: GeoPoint, i: number) => w.approximate[i] !== false)) } : {}),
        };
      }),
      speedKn: d.speedKn,
      departMs: num(d.departMs) ? d.departMs : null,
      needM: num(d.needM) ? d.needM : null,
      mastM: num(d.mastM) ? d.mastM : null,
      from: null,
    },
  };
}
