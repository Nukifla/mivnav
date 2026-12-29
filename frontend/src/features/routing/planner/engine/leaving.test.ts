import { describe, expect, test } from "bun:test";
import { PlanError, type LeavingQuestion } from "../../routing";
import type { PlanWay } from "../types";
import { inOrderOf } from "./keep";
import { createLeaving, type LeavingTrip } from "./leaving";

const HOUR = 3_600_000;
const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));
const trip = (key: string): LeavingTrip => ({ key, legs: [{ course: { ends_s: 0, points: [], relaxed: false }, stayS: 0 }], speedKn: 5 });
const DEPARTS = Array.from({ length: 20 }, (_, i) => i * 3 * HOUR);

function world(answer?: (q: LeavingQuestion) => void) {
  const asked: { q: LeavingQuestion; signal: AbortSignal }[] = [];
  const store = createLeaving({
    now: () => 0,
    retryMs: 5,
    async ask(q, { signal }) {
      asked.push({ q, signal });
      await tick();
      answer?.(q);
      return { times: q.departsS.map((s) => (s > 50 * 3600 ? null : { secs: q.careful ? 100 : 120, engineSecs: 10, tacks: 99, mostWindKn: null, tooWindy: false })), noWind: null };
    },
  });
  return { store, asked };
}

describe("the other departures", () => {
  test("roughly all at once, then with care from the chosen one outwards", async () => {
    const { store, asked } = world();
    const t = trip("a");
    store.want(t, DEPARTS, 9 * HOUR);
    await tick(1);
    // Rough tack counts are far off: not known until counted with care.
    expect(store.get(t, 0)).toMatchObject({ secs: 120, tacks: null, rough: true });
    await tick(40);
    expect(asked.map((a) => [a.q.careful, a.q.departsS.length])).toEqual([[false, 20], [true, 8], [true, 8], [true, 1]]);
    expect(asked[1]!.q.departsS[0]).toBe(9 * 3600);
    expect(store.get(t, 0)).toMatchObject({ secs: 100, tacks: 99, rough: false });
    expect(store.get(t, 19 * 3 * HOUR)).toBeNull();
    expect(store.state()).toBe("ready");
  });
  test("another trip drops the question under way; back again nothing is asked anew", async () => {
    const { store, asked } = world();
    store.want(trip("a"), DEPARTS.slice(0, 2), 0);
    store.want(trip("b"), DEPARTS.slice(0, 2), 0);
    expect(asked[0]!.signal.aborted).toBe(true);
    await tick(20);
    const n = asked.length;
    store.want(trip("b"), DEPARTS.slice(0, 2), 0);
    await tick(5);
    expect(asked).toHaveLength(n);
  });
  test("a server without them is asked once, one that stumbled again", async () => {
    const old = world(() => { throw new PlanError(404, ""); });
    old.store.want(trip("a"), DEPARTS, 0);
    await tick(30);
    expect([old.asked.length, old.store.state()]).toEqual([1, "failed"]);
    let n = 0;
    const shaky = world(() => { if (n++ === 0) throw new Error("gone"); });
    shaky.store.want(trip("a"), DEPARTS.slice(0, 2), 0);
    await tick(40);
    expect(shaky.store.state()).toBe("ready");
  });
});

test("the ways keep their places when asked for another departure", () => {
  const way = (lat: number): PlanWay => ({ points: [{ lng: 10, lat: 54 }, { lng: 10.5, lat }, { lng: 11, lat: 54 }], nm: 1 }) as unknown as PlanWay;
  const [north, south] = [way(54.5), way(53.5)];
  const again = [way(53.52), way(54.51)];
  expect(inOrderOf([north, south], again)).toEqual([again[1]!, again[0]!]);
  expect(inOrderOf([south, north], again)).toBe(again);
  expect(inOrderOf([north], again)[0]).toBe(again[1]!);
});
