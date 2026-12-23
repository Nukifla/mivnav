import { describe, expect, test } from "bun:test";
import type { PlanLeg, PlanStop } from "../types";
import { hitPlan, onBoat, outside } from "./hit";
import { fromScreen, nearest, pathOf, splitAt, toGeo, toScreen, toWorld, type View } from "./world";

const stop = (id: string, lng: number, lat: number, more: Partial<PlanStop> = {}): PlanStop => ({
  id, lng, lat, name: id, boat: false, quiet: false, stayMin: 0, ...more,
});
const leg = (points: { lng: number; lat: number }[], more: Partial<PlanLeg> = {}): PlanLeg => ({
  mode: "auto", state: "ok", ways: [{ points, nm: 1, approximate: [], checkManually: [] }], chosen: 0, points, nm: 1, approximate: [], checkManually: [], ...more,
});
const c = toWorld({ lng: 11, lat: 54 });
const k = 512 * 2 ** 10;
const v: View = { k, ox: 400 - c.x * k, oy: 300 - c.y * k, cx: c.x };
/** The place at a screen point. */
const g = (x: number, y: number) => toGeo(fromScreen(v, { x, y }));
const at = (id: string, x: number, y: number, more?: Partial<PlanStop>) => stop(id, g(x, y).lng, g(x, y).lat, more);

describe("what is under the finger", () => {
  const points = [g(100, 300), g(400, 300), g(700, 300)];
  const other = [g(100, 300), g(400, 100), g(700, 300)];
  const plan = {
    stops: [at("a", 100, 300, { boat: true }), at("b", 700, 300)],
    legs: [leg(points, { ways: [{ points, nm: 1, approximate: [], checkManually: [] }, { points: other, nm: 2, approximate: [], checkManually: [] }] })],
    boatAt: g(120, 300),
  };
  test("stop before line before other way before water", () => {
    expect(hitPlan(v, { x: 690, y: 310 }, true, plan)).toEqual({ kind: "stop", id: "b", index: 1 });
    expect(hitPlan(v, { x: 400, y: 310 }, true, plan)).toMatchObject({ kind: "leg", leg: 0 });
    expect(hitPlan(v, { x: 400, y: 108 }, true, plan)).toEqual({ kind: "way", leg: 0, way: 1 });
    expect(hitPlan(v, { x: 400, y: 200 }, true, plan)).toBeNull();
  });
  test("the hit on a line is the point of the line", () => {
    const h = hitPlan(v, { x: 433, y: 312 }, true, plan);
    if (h?.kind !== "leg") throw new Error("no leg");
    const p = toScreen(v, toWorld(h.at));
    expect(p.x).toBeCloseTo(433, 3);
    expect(p.y).toBeCloseTo(300, 3);
  });
  test("a mouse reaches less far than a finger", () => {
    expect(hitPlan(v, { x: 400, y: 315 }, false, plan)).toBeNull();
    expect(hitPlan(v, { x: 400, y: 315 }, true, plan)).not.toBeNull();
  });
  test("the start on the boat is where the boat is now", () => {
    expect(hitPlan(v, { x: 138, y: 300 }, false, plan)).toMatchObject({ kind: "leg" });
    expect(hitPlan(v, { x: 125, y: 300 }, false, plan)).toMatchObject({ kind: "stop", id: "a" });
    expect(onBoat(v, { x: 125, y: 300 }, false, plan.boatAt)).toBe(true);
    expect(onBoat(v, { x: 160, y: 300 }, true, plan.boatAt)).toBe(false);
  });
  test("outside the free part", () => {
    const free = { left: 0, top: 0, right: 650, bottom: 600 };
    expect(outside(v, points, free)).toBe(true);
    expect(outside(v, points.slice(0, 2), free)).toBe(false);
  });
});

describe("the flat sheet", () => {
  test("there and back", () => {
    const p = toGeo(toWorld({ lng: -73.5, lat: -41.25 }));
    expect(p.lng).toBeCloseTo(-73.5, 9);
    expect(p.lat).toBeCloseTo(-41.25, 9);
  });
  test("a line over the date line runs on", () => {
    const p = pathOf([{ lng: 179, lat: 0 }, { lng: -179, lat: 0 }]);
    expect((p[2]! - p[0]!) * 360).toBeCloseTo(2, 9);
    // And is found from either side.
    expect(nearest(p, toWorld({ lng: -179.5, lat: 0 }))!.d).toBeCloseTo(0, 9);
  });
  test("split: both parts end at the point, nothing lost", () => {
    const [a, b] = splitAt(Float64Array.from([0, 0, 0.1, 0, 0.2, 0]), { x: 0.125, y: 0.04 });
    expect([...a]).toEqual([0, 0, 0.1, 0, 0.125, 0]);
    expect([...b]).toEqual([0.125, 0, 0.2, 0]);
  });
});
