// The plan as a document: stops, how each leg is made, speed, departure, what
// the boat needs. Every edit is a pure function giving a new document; what
// the router said about a leg is not in here (ask.ts remembers it), so undo
// is just an older document.

import type { GeoPoint } from "../../../../core/chrome/geo";
import type { LegMode, Place, PlanStop, PlanWay } from "../types";
import { distanceToLine, reversedWay, straightNm } from "./line";

export interface DocLeg {
  readonly mode: LegMode;
  /** Which of the router's ways. */
  readonly chosen: number;
  /** The line it came with (a saved or followed route): holds, unasked, until
   * the leg changes. */
  readonly given?: PlanWay;
}

export interface Doc {
  readonly stops: readonly PlanStop[];
  /** One less than the stops. */
  readonly legs: readonly DocLeg[];
  readonly speedKn: number;
  readonly departMs: number | null;
  /** The saved route this came from. */
  readonly from: string | null;
}

export const emptyDoc = (speedKn: number): Doc => ({
  stops: [],
  legs: [],
  speedKn,
  departMs: null,
  from: null,
});

const freshLeg = (mode: LegMode): DocLeg => ({ mode, chosen: 0 });
const samePoint = (a: GeoPoint, b: GeoPoint): boolean => a.lng === b.lng && a.lat === b.lat;

export function stopFrom(p: Place, id: string, quiet = false): PlanStop {
  return {
    id,
    lng: p.lng,
    lat: p.lat,
    name: p.boat ? p.name || "Boat" : p.name,
    boat: p.boat ?? false,
    quiet,
    stayMin: 0,
  };
}

/** The boat is only ever the start. */
const boatFirst = (stops: readonly PlanStop[]): readonly PlanStop[] =>
  stops.some((s, i) => i > 0 && s.boat)
    ? stops.map((s, i) => (i > 0 && s.boat ? { ...s, boat: false, name: s.name === "Boat" ? "" : s.name } : s))
    : stops;

/** `doc` with other stops. A leg whose two ends did not move is kept as it is. */
function withStops(doc: Doc, order: readonly PlanStop[], modeOf: (leg: number) => LegMode): Doc {
  const stops = boatFirst(order);
  const at = new Map(doc.stops.map((s, i) => [s.id, i]));
  const legs = stops.slice(1).map((b, i): DocLeg => {
    const a = stops[i]!;
    const mode = modeOf(i);
    const was = at.get(a.id);
    const old = was !== undefined && doc.stops[was + 1]?.id === b.id ? doc.legs[was] : undefined;
    return old && old.mode === mode && samePoint(doc.stops[was!]!, a) && samePoint(doc.stops[was! + 1]!, b)
      ? old
      : freshLeg(mode);
  });
  return { ...doc, stops, legs };
}

const indexOf = (doc: Doc, id: string): number => doc.stops.findIndex((s) => s.id === id);

/** Another route altogether. Speed, departure and boat stay. */
export function setRoute(doc: Doc, stops: readonly PlanStop[], modes: readonly LegMode[] = []): Doc {
  return { ...doc, from: null, stops, legs: stops.slice(1).map((_, i) => freshLeg(modes[i] ?? "auto")) };
}

/** Between two stops the new legs are made as the one they split. */
export function addStop(doc: Doc, stop: PlanStop, index = doc.stops.length, mode?: LegMode): Doc {
  const i = Math.max(0, Math.min(doc.stops.length, index));
  const split = i > 0 && i < doc.stops.length ? doc.legs[i - 1]!.mode : "auto";
  const stops = [...doc.stops.slice(0, i), stop, ...doc.stops.slice(i)];
  const modes = doc.legs.map((l) => l.mode);
  if (i === 0) modes.unshift(mode ?? "auto");
  else if (i === doc.stops.length) modes.push(mode ?? "auto");
  else modes.splice(i - 1, 1, mode ?? split, mode ?? split);
  return withStops(doc, stops, (k) => modes[k] ?? "auto");
}

export function updateStop(doc: Doc, id: string, p: Place): Doc {
  const i = indexOf(doc, id);
  if (i < 0) return doc;
  const old = doc.stops[i]!;
  const next = { ...stopFrom(p, id, old.quiet && !p.name && !p.boat), stayMin: old.stayMin };
  const stops = doc.stops.map((s, k) => (k === i ? next : s));
  return withStops(doc, stops, (k) => doc.legs[k]!.mode);
}

export function removeStop(doc: Doc, id: string): Doc {
  const i = indexOf(doc, id);
  if (i < 0) return doc;
  const modes = doc.legs.map((l) => l.mode);
  modes.splice(Math.min(i, modes.length - 1), 1);
  return withStops(doc, doc.stops.filter((s) => s.id !== id), (k) => modes[k]!);
}

/** The way a leg is made goes with the stop it arrives at. */
export function moveStop(doc: Doc, from: number, to: number): Doc {
  const n = doc.stops.length;
  if (from === to || from < 0 || to < 0 || from >= n || to >= n) return doc;
  const mode = new Map(doc.legs.map((l, i) => [doc.stops[i + 1]!.id, l.mode]));
  const stops = [...doc.stops];
  stops.splice(to, 0, ...stops.splice(from, 1));
  return withStops(doc, stops, (k) => mode.get(stops[k + 1]!.id) ?? "auto");
}

export function reverse(doc: Doc): Doc {
  if (doc.stops.length < 2) return doc;
  const legs = doc.legs.map((l) => (l.given ? { ...l, given: reversedWay(l.given) } : l)).reverse();
  return { ...doc, stops: boatFirst([...doc.stops].reverse()), legs };
}

const withLeg = (doc: Doc, i: number, leg: DocLeg): Doc => ({
  ...doc,
  legs: doc.legs.map((l, k) => (k === i ? leg : l)),
});

export function setMode(doc: Doc, leg: number, mode: LegMode): Doc {
  const l = doc.legs[leg];
  return !l || l.mode === mode ? doc : withLeg(doc, leg, freshLeg(mode));
}

export function chooseWay(doc: Doc, leg: number, way: number): Doc {
  const l = doc.legs[leg];
  return !l || l.chosen === way ? doc : withLeg(doc, leg, { ...l, chosen: way });
}

/** A stop to stay at is more than a bend in the line. */
export function setStay(doc: Doc, id: string, minutes: number): Doc {
  const stayMin = Math.max(0, Math.round(minutes));
  const i = indexOf(doc, id);
  if (i < 0 || doc.stops[i]!.stayMin === stayMin) return doc;
  return { ...doc, stops: doc.stops.map((s, k) => (k === i ? { ...s, stayMin, quiet: false } : s)) };
}

export const setSpeed = (doc: Doc, kn: number): Doc => {
  const speedKn = Math.max(0.5, Math.min(60, kn));
  return speedKn === doc.speedKn ? doc : { ...doc, speedKn };
};

export const setDepart = (doc: Doc, departMs: number | null): Doc =>
  departMs === doc.departMs ? doc : { ...doc, departMs };

/** What was planned for a boat with other needs no longer holds. */
export const otherBoat = (doc: Doc): Doc => ({
  ...doc,
  legs: doc.legs.map((l) => (l.mode === "auto" ? freshLeg("auto") : l)),
});

/** The same line, drawn by hand: every bend of it a point of one's own. */
export function asManual(doc: Doc, lines: readonly (readonly GeoPoint[])[], mintId: () => string): Doc {
  if (doc.stops.length < 2) return doc;
  const stops = doc.stops.flatMap((s, i) => {
    const bends = i > 0 && doc.legs[i - 1]!.mode === "auto" ? (lines[i - 1] ?? []).slice(1, -1) : [];
    return [...bends.map((p) => stopFrom({ lng: p.lng, lat: p.lat, name: "" }, mintId(), true)), s];
  });
  return { ...doc, stops, legs: stops.slice(1).map(() => freshLeg("straight")) };
}

/** Drawn by hand before: the router finds the way between the real stops. */
export function asRouted(doc: Doc): Doc {
  const end = doc.stops.length - 1;
  const stops = doc.stops.filter((s, i) => i === 0 || i === end || !s.quiet);
  return { ...doc, stops, legs: stops.slice(1).map(() => freshLeg("auto")) };
}

/** The start moved with the boat. `given`: the rest of its line, still good. */
export function moveStart(doc: Doc, to: GeoPoint, given?: PlanWay): Doc {
  const first = doc.stops[0];
  if (!first) return doc;
  const stops = [{ ...first, lng: to.lng, lat: to.lat }, ...doc.stops.slice(1)];
  const leg = doc.legs[0];
  const legs = leg ? [{ mode: leg.mode, chosen: leg.chosen, ...(given ? { given } : {}) }, ...doc.legs.slice(1)] : [];
  return { ...doc, stops, legs };
}

/** Between which two stops `p` fits best: beside the line that passes nearest,
 * and of two alike the one with the smaller detour. */
export function bestIndex(
  stops: readonly GeoPoint[],
  lines: readonly (readonly GeoPoint[])[],
  p: GeoPoint,
): number {
  let best = stops.length;
  let cost = Infinity;
  for (let i = 1; i < stops.length; i++) {
    const [a, b] = [stops[i - 1]!, stops[i]!];
    const detour = straightNm(a, p) + straightNm(p, b) - straightNm(a, b);
    const c = distanceToLine(lines[i - 1] ?? [a, b], p) + detour * 0.05;
    if (c < cost) {
      cost = c;
      best = i;
    }
  }
  return best;
}

/** Nothing changed that would be saved. */
export function sameDoc(a: Doc, b: Doc): boolean {
  if (a === b) return true;
  return (
    a.speedKn === b.speedKn &&
    a.departMs === b.departMs &&
    a.stops.length === b.stops.length &&
    a.stops.every((s, i) => {
      const t = b.stops[i]!;
      return samePoint(s, t) && s.stayMin === t.stayMin && s.quiet === t.quiet;
    }) &&
    a.legs.every((l, i) => l === b.legs[i] || (l.mode === "straight" && b.legs[i]!.mode === "straight"))
  );
}

// ── History ────────────────────────────────────────────────────────────────

export interface History {
  readonly now: Doc;
  readonly past: readonly Doc[];
  readonly future: readonly Doc[];
  /** What the last step was, for edits that belong to one step. */
  readonly tag: string | null;
  readonly at: number;
}

const DEPTH = 100;
const SAME_STEP_MS = 1200;
/** The tag of a slider being held: one step until `endStep`, however long. */
export const SLIDE = "slide";

export const startHistory = (now: Doc): History => ({ now, past: [], future: [], tag: null, at: 0 });

/** One undo step; with the `tag` of the step just made, a part of that. */
export function commit(h: History, doc: Doc, at: number, tag: string | null = null): History {
  if (doc === h.now) return h;
  if (tag !== null && tag === h.tag && (tag === SLIDE || at - h.at < SAME_STEP_MS)) return { ...h, now: doc, at };
  return { now: doc, past: [...h.past, h.now].slice(-DEPTH), future: [], tag, at };
}

export const endStep = (h: History): History => (h.tag === null ? h : { ...h, tag: null });

export function undo(h: History): History {
  const now = h.past[h.past.length - 1];
  return now ? { now, past: h.past.slice(0, -1), future: [h.now, ...h.future], tag: null, at: 0 } : h;
}

export function redo(h: History): History {
  const [now, ...future] = h.future;
  return now ? { now, past: [...h.past, h.now], future, tag: null, at: 0 } : h;
}

/** Something the user did not do: no step, and true of every state. */
export const mapHistory = (h: History, fn: (d: Doc) => Doc): History => ({
  ...h,
  now: fn(h.now),
  past: h.past.map(fn),
  future: h.future.map(fn),
});
