import { describe, expect, test } from "bun:test";
import type { Route, Waypoint } from "../../../../../frontend/src/core/routes";
import type { PlanLeg, PlanStop } from "../types";
import { emptyDoc } from "./doc";
import { buildLeg } from "./legs";
import { wayOf } from "./line";
import { coerceLast, fromRoute, isoSeconds, keepable, toWaypoints } from "./store";

const at = (lng: number, lat = 0) => ({ lng, lat });
let n = 0;
const mint = (): string => `m${n++}`;
const stop = (id: string, lng: number, extra: Partial<PlanStop> = {}): PlanStop => ({
  id, ...at(lng), name: id, boat: false, quiet: false, stayMin: 0, ...extra,
});
const leg = (from: PlanStop, to: PlanStop, bends: number[], flags: boolean[]): PlanLeg =>
  buildLeg({
    leg: { mode: "auto", chosen: 0 }, from, to, failed: false, rough: undefined, before: undefined, needM: 3,
    answer: { state: "ok", ways: [wayOf([from, ...bends.map((b) => at(b, 0.1)), to], flags)] },
  });
const straight = (from: PlanStop, to: PlanStop): PlanLeg =>
  buildLeg({ leg: { mode: "straight", chosen: 0 }, from, to, answer: undefined, failed: false, rough: undefined, before: undefined, needM: 3 });
const route = (waypoints: Waypoint[], extra: Partial<Route> = {}): Route => ({
  id: "r", name: "R", waypoints, plan_speed_kn: 6, depart_at: null, rev: 1, updated: 0, ...extra,
});

describe("a plan as a route", () => {
  const [a, b, c] = [stop("Boat", 0, { boat: true }), stop("bend", 1, { quiet: true }), stop("Orth", 2, { stayMin: 60 })];
  const wps = toWaypoints([a, b, c], [leg(a, b, [0.3, 0.6], [false, true, false]), straight(b, c)], (s) => s.name, mint);

  test("every point the router gave is saved, unchecked parts marked", () => {
    expect(wps.map((w) => w.lon)).toEqual([0, 0.3, 0.6, 1, 2]);
    expect(wps.map((w) => w.approximate)).toEqual([false, false, true, false, false]);
    expect(wps.map((w) => w.stop)).toEqual([true, false, false, true, true]);
    expect(wps.map((w) => w.name)).toEqual(["Boat", "Waypoint", "Waypoint", "", "Orth"]);
  });

  test("straight on purpose is not `approximate`: the boat may be steered there", () => {
    expect(wps[4]).toMatchObject({ straight: true, approximate: false, stay_min: 60 });
    expect("straight" in wps[3]!).toBe(false);
  });

  test("and back: the same stops, lines and stays, nothing to ask", () => {
    const { doc, at: places } = fromRoute(route(wps), at(0), 0, mint);
    expect(places).toEqual([0, 3, 4]);
    expect(doc.stops.map((s) => [s.name, s.boat, s.quiet, s.stayMin])).toEqual([
      ["Boat", true, false, 0], ["", false, true, 0], ["Orth", false, false, 60],
    ]);
    expect(doc.legs[0]!.given!.approximate).toEqual([false, true, false]);
    expect(doc.legs[1]).toEqual({ mode: "straight", chosen: 0 });
    expect(doc.from).toBe("r");
    // Elsewhere, "Boat" is not where the boat is.
    expect(fromRoute(route(wps), at(5), 0, mint).doc.stops[0]).toMatchObject({ boat: false, name: "" });
  });

  test("a route drawn by hand: its points are stops, its lines straight", () => {
    const hand = [0, 1, 2].map((x) => ({ id: `${x}`, name: "", lat: 0, lon: x }) as Waypoint);
    expect(fromRoute(route(hand), null, 0, mint).doc.legs.map((l) => l.mode)).toEqual(["straight", "straight"]);
    const long = Array.from({ length: 200 }, (_, x) => ({ id: `${x}`, name: "", lat: 0, lon: x / 100 }) as Waypoint);
    const { doc } = fromRoute(route(long), null, 0, mint);
    expect(doc.stops).toHaveLength(2);
    expect(doc.legs[0]!.given!.points).toHaveLength(200);
  });

  test("a departure gone by is now", () => {
    const r = route(wps, { depart_at: isoSeconds(5000) });
    expect(r.depart_at).toBe("1970-01-01T00:00:05Z");
    expect(fromRoute(r, null, 4000, mint).doc.departMs).toBe(5000);
    expect(fromRoute(r, null, 6000, mint).doc.departMs).toBeNull();
  });
});

describe("the plan kept on this device", () => {
  const [a, b] = [stop("a", 0), stop("b", 1)];
  const doc = { ...emptyDoc(5), stops: [a, b], legs: [{ mode: "auto" as const, chosen: 0 }] };

  test("comes back with its line", () => {
    const kept = keepable(doc, [leg(a, b, [0.5], [false, true])]);
    const back = coerceLast(JSON.parse(JSON.stringify({ title: "a to b", nm: 60, doc: kept })))!;
    expect(back.doc.legs[0]!.given!.points).toHaveLength(3);
    expect(back.doc.legs[0]!.given!.approximate).toEqual([false, true]);
  });
  test("rubbish is nothing", () => {
    for (const raw of [undefined, null, 3, {}, { title: "x", nm: 1, doc: { ...doc, legs: [] } }, { title: "x", nm: 1, doc: { ...doc, stops: [a, {}] } }]) {
      expect(coerceLast(raw)).toBeNull();
    }
  });
});
