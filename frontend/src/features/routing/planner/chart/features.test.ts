import { describe, expect, test } from "bun:test";
import type { PlanLeg, PlanStop, Timeline } from "../types";
import { isNewTarget } from "./camera";
import { createIds, HOUR, hourMarks, hourStep, labelSpots, legKey, planFeatures, stopKey, strokesOf } from "./features";
import { strokeOf } from "./look";

const stop = (id: string, lng: number, more: Partial<PlanStop> = {}): PlanStop => ({
  id, lng, lat: 54, name: id.toUpperCase(), boat: false, quiet: false, stayMin: 0, ...more,
});
const leg = (from: number, to: number, more: Partial<PlanLeg> = {}): PlanLeg => {
  const points = [{ lng: from, lat: 54 }, { lng: (from + to) / 2, lat: 54.1 }, { lng: to, lat: 54 }];
  return { mode: "auto", state: "ok", ways: [{ points, nm: 1, approximate: [], checkManually: [] }], chosen: 0, points, nm: 1, approximate: [false, false], checkManually: [], ...more };
};
const kinds = (fc: ReturnType<typeof planFeatures>) =>
  fc.features.map((f) => [f.properties!.kind, f.properties!.stroke ?? f.properties!.shape].filter(Boolean).join(":"));

describe("the plan as features", () => {
  test("the boat draws itself; the last stop is shown in full even when quiet", () => {
    const fc = planFeatures([stop("a", 10, { boat: true }), stop("b", 11, { quiet: true }), stop("c", 12, { quiet: true })], [leg(10, 11), leg(11, 12)], createIds());
    expect(kinds(fc)).toEqual(["leg:line", "leg:line", "stop:quiet", "stop:last"]);
    expect(fc.features[2]!.properties!.name).toBe("");
  });
  test("an unchecked piece of a leg is its own stroke, with the leg's number", () => {
    const id = createIds();
    const fc = planFeatures([stop("a", 10), stop("b", 11)], [leg(10, 11, { approximate: [false, true] })], id);
    const legs = fc.features.filter((f) => f.properties!.kind === "leg");
    expect(legs.map((f) => f.properties!.stroke)).toEqual(["line", "guess"]);
    expect(legs.map((f) => f.id)).toEqual([id(legKey("b")), id(legKey("b"))]);
  });
  test("perhaps too shallow is a stroke of its own; not checked at all goes before it", () => {
    const points = [10, 11, 12, 13, 14].map((lng) => ({ lng, lat: 54 }));
    const l = leg(10, 14, { points, approximate: [false, false, false, true], checkManually: [false, true, true, true] });
    expect(strokesOf(l).map((s) => [s.stroke, s.points.map((p) => p.lng)])).toEqual([
      ["line", [10, 11]], ["check", [11, 12, 13]], ["guess", [13, 14]],
    ]);
    // Kept while the leg is planned anew.
    expect(strokesOf({ ...l, state: "planning" }).map((s) => s.stroke)).toEqual(["line", "check"]);
  });
  test("numbers stay with their stop when another comes in between", () => {
    const id = createIds();
    const [a, b, c] = [stop("a", 10), stop("b", 12), stop("c", 11)];
    planFeatures([a, b], [leg(10, 12)], id);
    const was = [id(stopKey("b")), id(legKey("b"))];
    planFeatures([a, c, b], [leg(10, 11), leg(11, 12)], id);
    expect([id(stopKey("b")), id(legKey("b"))]).toEqual(was);
  });
  test("strokes", () => {
    const of = (more: Partial<PlanLeg>, approximate: boolean) => strokeOf(leg(10, 11, more), approximate);
    expect(of({ mode: "straight" }, true)).toBe("dash");
    expect(of({ mode: "straight", state: "offline" }, true)).toBe("guess");
    expect(of({ state: "none" }, false)).toBe("none");
    expect(of({}, true)).toBe("guess");
    // A rough line, and none yet: straight across.
    expect(of({ state: "planning" }, true)).toBe("line");
    expect(of({ state: "planning", points: [{ lng: 10, lat: 54 }, { lng: 11, lat: 54 }] }, true)).toBe("dash");
  });
});

describe("written on the chart", () => {
  const t0 = new Date(2026, 5, 1, 9, 40).getTime();
  /** One degree of longitude an hour, eastwards. */
  const line: Timeline = {
    t0,
    t1: t0 + 5 * HOUR,
    where: (ms) => ({ lng: 10 + (ms - t0) / HOUR, lat: 54, courseDeg: 90 }),
    when: () => t0,
  };
  test("whole hours of the clock, every so many, clear of stops", () => {
    const hours = (step: number, stops: { lng: number; lat: number }[] = []) =>
      hourMarks(line, step, stops, 1).map((h) => new Date(h.ms).getHours());
    expect(hours(1)).toEqual([10, 11, 12, 13, 14]);
    expect(hours(2)).toEqual([10, 12, 14]);
    const eleven = line.where(new Date(2026, 5, 1, 11).getTime());
    expect(hours(1, [eleven])).toEqual([10, 12, 13, 14]);
  });
  test("fewer hours the smaller the scale", () => {
    expect([100, 40, 25, 12, 6, 1].map(hourStep)).toEqual([1, 2, 3, 6, 12, 24]);
  });
  test("the other way's length stands where it is furthest from the chosen way", () => {
    const way = (lat: number) => ({ points: [{ lng: 10, lat: 54 }, { lng: 11, lat }, { lng: 12, lat: 54 }], nm: 1, approximate: [], checkManually: [] });
    const best = labelSpots(way(55), way(54))[0]!;
    expect(best.at.lng).toBeCloseTo(11, 1);
    expect(best.at.lat).toBeCloseTo(55, 1);
  });
  test("a new target is other stops altogether", () => {
    const [a, b, c] = [stop("a", 1), stop("b", 2), stop("c", 3)];
    expect(isNewTarget([], [a, b])).toBe(true);
    expect(isNewTarget([a, b], [a, c, b])).toBe(false);
    expect(isNewTarget([a, b], [c])).toBe(false);
  });
});
