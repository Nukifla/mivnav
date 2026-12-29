import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import type { ForecastGrid } from "../../routing";
import type { PlanLeg, PlanStop } from "../types";
import { boxOf, contains, MISSING, normal, valueAt, widened, windTo } from "./forecast";
import { goodness, squareOf, squaresFrom, textOf, valueOf } from "./squares";
import { createWeather } from "./store";
import { graphOf, sumTrip } from "./sum";

const HOUR = 3_600_000;
/** Two by two degrees, two hours; one value everywhere unless given. */
const grid = (o: Partial<ForecastGrid> = {}): ForecastGrid => ({
  madeMs: 0, west: 10, south: 54, dlon: 1, dlat: 1, nx: 2, ny: 2, timesMs: [0, HOUR * 10],
  u: new Int16Array(8).fill(50), v: new Int16Array(8), gust: null, wave: new Int16Array(8).fill(12), temp: null, ...o,
});
const MID = { lng: 10.5, lat: 54.5 };

describe("the forecast at a place and time", () => {
  test("between its points and hours", () => {
    const f = grid({ u: new Int16Array([0, 100, 0, 100, 100, 200, 100, 200]) });
    expect(windTo(f, MID, 5 * HOUR)![0]).toBeCloseTo(10 * 1.943844, 2);
    expect(valueAt(grid(), "wave", MID, 0)).toBeCloseTo(1.2, 5);
  });
  test("nothing is made up: no gusts, outside, too late, a gap on land", () => {
    expect(valueAt(grid(), "gust", MID, 0)).toBeNull();
    expect(windTo(grid(), { lng: 20, lat: 54.5 }, 0)).toBeNull();
    expect(windTo(grid(), MID, 11 * HOUR)).toBeNull();
    expect(valueAt(grid({ wave: new Int16Array(8).fill(MISSING) }), "wave", MID, 0)).toBeNull();
  });
  test("the box to ask for", () => {
    const b = boxOf([{ lng: 10, lat: 54 }, { lng: 12, lat: 55 }])!;
    expect(b).toEqual({ west: 10, south: 54, east: 12, north: 55 });
    expect(contains(widened(b, 0.1), b)).toBe(true);
    expect(contains(b, widened(b, 0.1))).toBe(false);
    expect(widened({ west: 10, south: -85, east: 11, north: 85 }, 1).south).toBe(-89);
    expect(normal({ west: -200, south: 0, east: -170, north: 10 })).toMatchObject({ west: 160, east: -170 });
  });
});

const stop = (lng: number, stayMin = 0): PlanStop => ({ id: `${lng}`, name: "", lng, lat: 54.5, boat: false, quiet: false, stayMin });
const sailed = (engine: boolean[], tacks = 0) => ({ secs: engine.map(() => 3600), engine, wind: engine.map(() => null), tacks, engineSecs: 0, tooWindy: false });
const leg = (from: number, to: number, engine?: boolean[]): PlanLeg => {
  const n = engine?.length ?? 1;
  const points = Array.from({ length: n + 1 }, (_, i) => ({ lng: from + ((to - from) * i) / n, lat: 54.5 }));
  return { points, ways: [], state: "ok", nm: 10, ...(engine ? { sailed: sailed(engine, 2) } : {}) } as unknown as PlanLeg;
};

describe("a whole trip in figures", () => {
  test("engine time and its starts, on through a mere bend but not a stay", () => {
    const legs = [leg(10.1, 10.4, [true, false, true]), leg(10.4, 10.8, [true, false])];
    const on = sumTrip([stop(10.1), stop(10.4), stop(10.8)], legs, 5, 0, grid());
    expect([on.engineSecs, on.engineStarts, on.tacks, on.secs]).toEqual([3 * 3600, 2, 4, 5 * 3600]);
    const stay = sumTrip([stop(10.1), stop(10.4, 60), stop(10.8)], legs, 5, 0, grid());
    expect([stay.engineStarts, stay.secs]).toEqual([3, 6 * 3600]);
    // The stay is no part of the average speed.
    expect(stay.avgKn).toBeCloseTo(4, 5);
  });
  test("at a set speed there is no engine to tell, but the weather is", () => {
    const s = sumTrip([stop(10.1), stop(10.4)], [leg(10.1, 10.4)], 5, 0, grid());
    expect([s.engineSecs, s.tacks, s.mostGust, s.coldest]).toEqual([null, null, null, null]);
    expect(s.avgWind).toBeCloseTo(5 * 1.943844, 2);
    expect(s.mostWave).toBeCloseTo(1.2, 5);
    expect(sumTrip([stop(10.1), stop(10.4)], [leg(10.1, 10.4)], 5, 0, null).avgWind).toBeNull();
  });
  test("a graph has a hole where nothing is known, and starts at zero", () => {
    const g = graphOf([10, 20, null, 20, 20], 40)!;
    expect(g.d.match(/M/g)).toHaveLength(2);
    expect([g.low, g.high]).toEqual([10, 20]);
    expect(graphOf([null, 3, null], 40)).toBeNull();
  });
});

describe("the squares", () => {
  const now = new Date(2026, 5, 10, 13, 42).getTime();
  const rows = squaresFrom(now);
  test("four days of clock hours; gone ones cannot be picked", () => {
    expect(rows.map((r) => r.length)).toEqual([8, 8, 8, 8]);
    expect(rows[0]!.map((s) => s.departMs === null)).toEqual([true, true, true, true, false, false, false, false]);
    expect(new Date(rows[1]![2]!.departMs!).getHours()).toBe(6);
  });
  test("now, and any time in between, has its square", () => {
    expect(squareOf(rows, null)).toBe(rows[0]![4]!);
    expect(rows[0]![4]!.departMs!).toBeGreaterThanOrEqual(now);
    expect(squareOf(rows, new Date(2026, 5, 11, 7, 20).getTime())).toBe(rows[1]![2]!);
    expect(squareOf(rows, new Date(2026, 5, 20).getTime())).toBeUndefined();
  });
  test("one very long trip does not make the others look alike", () => {
    const good = goodness([...Array.from({ length: 31 }, (_, i) => 10 + i / 10), 90]);
    expect(good(10)).toBe(1);
    expect(good(90)).toBe(0);
    expect(good(11.5)).toBeLessThan(0.6);
    expect(goodness([5, 5])(5)).toBeCloseTo(0.6);
  });
  test("as text", () => {
    expect([textOf(2.74, "time"), textOf(43.5, "time"), textOf(0.01, "engine"), textOf(7, "tacks")]).toEqual(["2.7", "44", "0", "7"]);
  });
});

test("the forecast is asked for once round the trip, and again when it leaves it", async () => {
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  await createRoot(async (dispose) => {
    const [legs, setLegs] = createSignal<PlanLeg[]>([leg(10.1, 10.4)]);
    const [busy, setBusy] = createSignal(true);
    const asked: string[] = [];
    const w = createWeather({ open: () => true, legs, busy, dragging: () => false } as never, (async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify({ forecast: null, no_wind: "no forecast yet" }), { headers: { "Content-Type": "application/json" } });
    }) as never);
    await wait(500);
    expect(asked).toHaveLength(0);
    setBusy(false);
    await wait(500);
    expect(asked).toHaveLength(1);
    expect(w.none()).toBe("no forecast yet");
    setLegs([leg(10.1, 14)]);
    await wait(500);
    expect(asked).toHaveLength(2);
    dispose();
  });
});

test("rough water is added up over the legs, and compared by the hour", () => {
  const by = (roughSecs?: number) => ({ secs: 7200, engineSecs: 0, tacks: 0, mostWindKn: 10, tooWindy: false, rough: false, ...(roughSecs === undefined ? {} : { roughSecs }) });
  expect(valueOf(by(5400), "rough")).toBe(1.5);
  expect(valueOf(by(0), "rough")).toBe(0);
  expect(valueOf(by(), "rough")).toBeNull();
});
