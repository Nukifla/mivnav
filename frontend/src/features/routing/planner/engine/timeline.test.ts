import { describe, expect, test } from "bun:test";
import type { PlanStop } from "../types";
import { lineNm } from "./line";
import { buildTimeline, summarize } from "./timeline";

const HOUR = 3_600_000;
const T0 = 1_000 * HOUR;
const stop = (id: string, lat: number, stayMin = 0): PlanStop => ({
  id, lng: 0, lat, name: id, boat: false, quiet: false, stayMin,
});
// A sixth of a degree of latitude is 10 nm.
const d = 1 / 6;
const stops = [stop("a", 0), stop("b", d, 60), stop("c", 2 * d)];
const line = (...lats: number[]) => {
  const points = lats.map((lat) => ({ lng: 0, lat }));
  return { points, nm: lineNm(points) };
};
const legs = [line(0, d / 2, d), line(d, 2 * d)];

describe("times", () => {
  test("arrival at every stop counts the stays before it, not its own", () => {
    const s = summarize(stops, legs, 5, T0)!;
    expect(s.marks.map((m) => Math.round(m.nm))).toEqual([0, 10, 20]);
    expect(s.marks.map((m) => (m.etaMs - T0) / HOUR)).toEqual([0, expect.closeTo(2, 5), expect.closeTo(5, 5)]);
    expect(s.secs).toBeCloseTo(5 * 3600, 2);
    expect(s.problem).toBeNull();
    expect(summarize(stops.slice(0, 1), [], 5, T0)).toBeNull();
  });

  test("the first leg without a way is the problem", () => {
    const noWay = { title: "No way there" };
    expect(summarize(stops, [legs[0]!, { ...legs[1]!, noWay }], 5, T0)!.problem).toEqual({ leg: 1, noWay });
  });

  test("where the boat is: on its way, standing still during the stay, and on again", () => {
    const t = buildTimeline(stops, legs, 5, T0)!;
    expect(t.t1).toBeCloseTo(summarize(stops, legs, 5, T0)!.etaMs, 0);
    expect(t.where(T0 - HOUR).lat).toBe(0);
    expect(t.where(T0 + HOUR).lat).toBeCloseTo(d / 2, 6);
    expect(t.where(T0 + 2.2 * HOUR).lat).toBeCloseTo(d, 6);
    expect(t.where(T0 + 2.9 * HOUR).lat).toBeCloseTo(d, 6);
    expect(t.where(T0 + 2.5 * HOUR).courseDeg).toBeCloseTo(0, 6);
    expect(t.where(T0 + 4 * HOUR).lat).toBeCloseTo(1.5 * d, 6);
    expect(t.where(T0 + 99 * HOUR)).toMatchObject({ lat: 2 * d });
  });

  test("when it passes a point beside the line", () => {
    const t = buildTimeline(stops, legs, 5, T0)!;
    expect((t.when({ lng: 0.01, lat: d / 4 }) - T0) / HOUR).toBeCloseTo(0.5, 4);
    expect((t.when({ lng: 0, lat: 1.5 * d }) - T0) / HOUR).toBeCloseTo(4, 4);
  });
});

test("by the wind every piece takes its own time, and says how it goes", () => {
  const sailed = { secs: [3600, 7200], engine: [false, true], wind: [{ kn: 12, off: -50 }, null], tacks: 0, engineSecs: 7200, tooWindy: false };
  const by = [{ ...legs[0]!, sailed }, legs[1]!];
  expect(summarize(stops, by, 5, T0)!.marks.map((m) => (m.etaMs - T0) / HOUR)).toEqual([0, 3, expect.closeTo(6, 5)]);
  const t = buildTimeline(stops, by, 5, T0)!;
  expect(t.how(T0 + HOUR / 2)).toMatchObject({ kn: expect.closeTo(5, 3), engine: false, wind: { kn: 12, off: -50 }, byWind: true });
  expect(t.how(T0 + 2 * HOUR)).toMatchObject({ kn: expect.closeTo(2.5, 3), engine: true, wind: null });
  expect(t.how(T0 + 3.5 * HOUR)).toBeNull();
  expect(t.how(T0 + 5 * HOUR)).toMatchObject({ byWind: false });
});
