import { expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import type { SignalKState } from "../../core/signalk";
import { createRouteNav, turnBetween } from "./navSource";

const NOW = 1_750_000_000_000;
const pt = (id: string, name: string, lat: number, lon: number) => ({ id, name, lat, lon });
const route = { id: "r", name: "", plan_speed_kn: 6, rev: 1, updated: 0, waypoints: [pt("a", "A", 58, 10), pt("b", "", 58.1, 10), pt("c", "C", 58.1, 10.2)] };

function make(index = 1, waypoints: (typeof route)["waypoints"][number][] = route.waypoints) {
  const [self, setSelf] = createSignal<Record<string, unknown> | null>({ lat: 58.05, lng: 10, sogMs: 5.14444 });
  const [age, setAge] = createSignal<number | null>(null);
  const calls: string[] = [];
  const nav = createRouteNav({
    signalk: { self, fixAge: () => null, fixLost: () => false, gnssSettings: () => ({ delay_s: 15 }) } as unknown as SignalKState,
    model: {
      followLeg: () => ({ route: { ...route, waypoints }, index, mode: "line" }),
      skipWaypoint: async (n: number) => (calls.push(`skip ${n}`), true),
      startAt: async (r: string, w: string) => (calls.push(`${r} ${w}`), true),
      stopFollowing: async () => (calls.push("stop"), true),
    } as never,
    env: { linkAge: () => null, fixAge: age },
    now: () => NOW,
  });
  return { nav, setSelf, setAge, calls };
}

test("turns the short way round", () => {
  expect([turnBetween(350, 10), turnBetween(10, 350), turnBetween(0, 180)]).toEqual([20, -20, -180]);
});

test("marks, turn, live numbers and times agree", () =>
  createRoot((done) => {
    const { nav } = make();
    expect(nav.marks().map((m) => m.name)).toEqual(["A", "Mark 2", "C"]);
    expect(nav.marks()[0]!.at).toBe(0);
    expect(nav.marks()[2]!.at).toBeCloseTo(1, 6);
    expect(nav.turnDeg()!).toBeCloseTo(90, 0);
    const l = nav.live()!;
    expect(l.dtwNm).toBeCloseTo(3, 1);
    expect(l.sogKn!).toBeCloseTo(10, 2);
    expect(nav.etaMs(0)).toBeNull();
    expect(nav.etaMs(1)! - NOW).toBeCloseTo(l.ttwSec * 1000, -4);
    expect(nav.etaMs(2)! - NOW).toBeCloseTo(l.ttdSec * 1000, -4);
    done();
  }));

test("lying still there is no time, and without a position no numbers", () =>
  createRoot((done) => {
    const { nav, setSelf } = make();
    setSelf({ lat: 58.05, lng: 10, sogMs: 0 });
    expect(nav.etaMs(2)).toBeNull();
    setSelf(null);
    expect(nav.live()).toBeNull();
    expect(nav.offTrack()).toBe(false);
    done();
  }));

test("off track gives way to old data", () =>
  createRoot((done) => {
    const { nav, setSelf, setAge } = make();
    setSelf({ lat: 58.05, lng: 10.02, sogMs: 5 });
    expect([nav.offTrack(), nav.live()!.xte!.side]).toEqual([true, "R"]);
    setAge(14);
    expect(nav.offTrack()).toBe(false);
    expect(nav.stale()).toEqual({ why: "gps", age: 14 });
    done();
  }));

test("at the last mark there is nothing to turn to", () =>
  createRoot((done) => {
    expect(make(2).nav.turnDeg()).toBeNull();
    done();
  }));

test("actions go to the route model", () =>
  createRoot((done) => {
    const { nav, calls } = make();
    void nav.next();
    void nav.previous();
    void nav.startAt("c");
    void nav.stop();
    expect(calls).toEqual(["skip 1", "skip -1", "r c", "stop"]);
    done();
  }));

test("an end on land is no mark, until something steers there", () => {
  const land = [...route.waypoints, { ...pt("d", "Land", 58.2, 10.2), approximate: true }];
  createRoot((done) => {
    const { nav } = make(2, land);
    expect(nav.marks().map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(nav.turnDeg()).toBeNull();
    expect(nav.live()!.dtgNm).toBeCloseTo(nav.live()!.dtwNm, 9);
    done();
  });
  createRoot((done) => {
    const { nav } = make(3, land);
    expect(nav.marks().length).toBe(4);
    expect(nav.live()).not.toBeNull();
    done();
  });
});
