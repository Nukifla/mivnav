import { describe, expect, test } from "bun:test";
import { clockText, depthText, lasting, notches, offTrackText, range, shiftText, staleText, steerText, turnText } from "./facts";
import { furthestShare, headView, isNear, lineShare, tabNote } from "./head";
import { edgeAt, grown, landing, layout, pose, pulled, stopOf, TAB, type Geo } from "./layout";
import { plotPaths } from "./plot";
import { createStale } from "./stale";
import type { AnchorNav, NavMark, NavStale, RouteLive, RouteNav } from "./types";

const c = <T>(v: T) => () => v;
const NOW = new Date(2026, 5, 10, 14, 0).getTime();

describe("wording", () => {
  test("unknown is a dash, never a zero", () => {
    expect(range(null)).toEqual({ v: "—", u: "" });
    expect(range(Number.NaN).v).toBe("—");
    expect(lasting(Number.POSITIVE_INFINITY)).toBe("—");
    expect(depthText(null)).toBe("—");
    expect(shiftText(null)).toBe("—");
    expect(offTrackText(null)).toBe("—");
  });
  test("durations", () => {
    expect([40, 59.6, 900, 3599, 5820, 187200].map(lasting)).toEqual(["40 s", "1 min", "15 min", "1 h 00", "1 h 37", "2 d 4 h"]);
  });
  test("a time on another day says which", () => {
    expect(clockText(NOW + 36e5, NOW)).toBe("15:00");
    expect(clockText(NOW + 864e5, NOW)).toBe("Thu 14:00");
    expect(clockText(NOW + 10 * 864e5, NOW)).toBe("20 Jun 14:00");
  });
  test("right of the track means steer left", () => {
    expect(steerText({ nm: 2, side: "R" }, false)).toBe("Steer left, 2.00 nm");
    expect(steerText({ nm: 2, side: "L" }, true)).toBe("Right 2.00 nm");
    expect(offTrackText({ nm: 2, side: "R" })).toBe("2.00 nm S");
  });
  test("turns", () => {
    expect([null, -28.4, 12, 0.3].map(turnText)).toEqual(["Last", "28° P", "12° S", "0°"]);
  });
});

describe("notches", () => {
  const at = (...xs: number[]) => xs.map((x, index) => ({ at: x, index }));
  test("the start has none, crowded ones are left out, the target never is", () => {
    expect(notches(at(0, 0.5, 1), 1000, 1).map((m) => m.index)).toEqual([1, 2]);
    expect(notches(at(0, 0.5, 0.502, 0.504, 1), 1000, 1).map((m) => m.index)).toEqual([1, 4]);
    expect(notches(at(0, 0.5, 0.502, 0.504, 1), 1000, 3).map((m) => m.index)).toEqual([3, 4]);
  });
});

const geos: [string, Geo][] = [
  ["tablet", layout({ avail: 992, height: 720, pc: false, phone: false, content: { kind: "route", rows: 4 } })],
  ["phone", layout({ avail: 360, height: 640, pc: false, phone: true, content: { kind: "route", rows: 30 } })],
  ["pc", layout({ avail: 1440, height: 820, pc: true, phone: false, content: { kind: "anchor" } })],
];
describe.each(geos)("stages on a %s", (_n, g) => {
  test("stops rise and full fits the screen", () => {
    expect(stopOf(g, 0)).toBe(TAB);
    expect(stopOf(g, 1)).toBeGreaterThan(stopOf(g, 0));
    expect(stopOf(g, 2)).toBeGreaterThan(stopOf(g, 1));
    expect(edgeAt(g, stopOf(g, 2))).toBeLessThan(720);
    expect(grown(g, TAB)).toBe(0);
    expect(grown(g, g.small)).toBe(1);
  });
  test("the edge never jumps, and follows 1:1 above small", () => {
    for (let v = -36; v < stopOf(g, 2); v++) {
      const d = edgeAt(g, v + 1) - edgeAt(g, v);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(1.0001);
      if (v >= g.small) expect(d).toBeCloseTo(1, 5);
    }
  });
  test("each piece keeps one form of transform all the way, as WAAPI needs", () => {
    for (const [name, f] of Object.entries(pose)) {
      const shapes = new Set<string>();
      for (let v = -36; v <= stopOf(g, 2) + 40; v += 7)
        shapes.add(((f as (g: Geo, v: number, x: number) => { transform?: string })(g, v, 40).transform ?? "").replace(/-?[\d.]+(e-?\d+)?/g, "#"));
      expect([name, shapes.size]).toEqual([name, 1]);
    }
  });
  test("where it lands", () => {
    const [a, b, z] = [stopOf(g, 0), stopOf(g, 1), stopOf(g, 2)];
    expect(landing(g, b + 10, 0, b + 10, 2)).toBe(1);
    expect(landing(g, b + 10, 400, b + 58, 2)).toBe(2); // a short quick flick
    expect(landing(g, z - 10, -400, z - 58, 2)).toBe(1);
    expect(landing(g, z - 10, -9000, a - 900, 2)).toBe(0); // a hard one goes all the way
    expect(landing(g, a, 5000, z + 300, 2)).toBe(2);
    expect(landing(g, b + 10, 5000, z + 300, 1)).toBe(1); // an alarm keeps it small
    expect(landing(g, z + 20, 900, z + 100, 2)).toBe(2);
    expect(landing(g, a - 5, -900, a - 100, 2)).toBe(0);
  });
  test("past the ends it resists", () => {
    const z = stopOf(g, 2);
    expect(pulled(g, z + 100, 2) - z).toBeLessThan(40);
    expect(TAB - pulled(g, TAB - 40, 2)).toBeLessThan(20);
    expect(pulled(g, z - 5, 2)).toBe(z - 5);
  });
});

test("an alarm strip below takes its room from the open bar", () => {
  const o = { avail: 360, height: 600, pc: false, phone: true, content: { kind: "route" as const, rows: 30 } };
  expect(layout({ ...o, reserve: 200 }).full).toBeLessThan(layout(o).full);
});

describe("the last hour's distance", () => {
  const box = { w: 100, h: 80, n: 5, limitM: 40 };
  const count = (s: string, x: string) => s.split(x).length - 1;
  test("a gap is a gap", () => {
    const p = plotPaths([10, 12, null, 14, 15], box);
    expect(count(p.line, "M")).toBe(2);
    expect(count(p.line, "L")).toBe(2);
    expect(count(p.area, "Z")).toBe(2);
  });
  test("one sample alone is a dot", () => {
    const p = plotPaths([null, 12, null], box);
    expect(p.line).toMatch(/^M[\d. ]+h0\.01$/);
    expect(p.area).toBe("");
  });
  test("a short history sits at the right", () => {
    expect(plotPaths([10, 12], box).line.startsWith("M75.0 ")).toBe(true);
  });
  test("nothing yet, and no limit", () => {
    const p = plotPaths([null, null], { ...box, limitM: null });
    expect(p).toEqual({ line: "", area: "", limitY: null, empty: true });
  });
  test("the limit is above every sample below it, and always inside", () => {
    const p = plotPaths([39, 90], box);
    expect(p.limitY!).toBeGreaterThan(0);
    expect(p.limitY!).toBeLessThan(80);
  });
});

const mark = (index: number, name: string, at: number, courseDeg: number | null): NavMark => ({ id: `${index}`, index, name, at, courseDeg, legNm: 1 });
const live = (o: Partial<RouteLive> = {}): RouteLive => ({ dtwNm: 1.72, dtgNm: 11, brgDeg: 218, ttwSec: 900, ttdSec: 5820, sogKn: 6.8, xte: { nm: 0.01, side: "R" }, done: 0.2, ...o });
const route = (o: { live?: RouteLive | null; target?: number; stale?: NavStale | null; off?: boolean; turn?: number | null } = {}) =>
  ({
    kind: "route", active: c(true), stale: c(o.stale ?? null), now: c(NOW),
    marks: c([mark(0, "A", 0, null), mark(1, "Stangskjær", 0.3, 218), mark(2, "Havn", 1, 246)]),
    target: c(o.target ?? 1), turnDeg: c(o.turn === undefined ? 28 : o.turn),
    live: c(o.live === undefined ? live() : o.live), offTrack: c(o.off ?? false),
  }) as unknown as RouteNav;
const anchor = (o: { out?: number | null; limit?: number | null; most?: number | null; drop?: boolean; stale?: NavStale | null; dropped?: number | null } = {}) =>
  ({
    kind: "anchor", active: c(true), stale: c(o.stale ?? null), now: c(NOW), dropping: c(o.drop ?? false),
    outM: c(o.out === undefined ? 31 : o.out), limitM: c(o.limit === undefined ? 45 : o.limit), furthestM: c(o.most ?? null),
    bearingDeg: c(315), wantedM: c(null), droppedMs: c(o.dropped ?? null),
  }) as unknown as AnchorNav;
const wide = { short: false, narrow: false };

describe("the top row", () => {
  test("a route", () => {
    const h = headView(route(), wide);
    expect([h.value, h.unit, h.title, h.sub + h.subBold, h.time, h.end, h.angle, h.warn]).toEqual(["1.72", "nm", "Stangskjær", "new course 246°", "1 h 37", "15:37", "28° S", false]);
  });
  test("at the last mark, lying still", () => {
    const h = headView(route({ target: 2, turn: null, live: live({ ttdSec: Infinity }) }), wide);
    expect([h.sub, h.angle, h.icon.kind, h.time, h.end]).toEqual(["last mark", "Last", "flag", "—", "—"]);
  });
  test("no position at all", () => {
    const h = headView(route({ live: null }), wide);
    expect([h.value, h.time, h.end]).toEqual(["—", "—", "—"]);
  });
  test("old data says so before anything else, also in the tab", () => {
    const old = { why: "gps", age: 14 } as const;
    expect(headView(route({ stale: old, off: true }), wide)).toMatchObject({ sub: "No GPS for 14 s", warn: true, old: true });
    expect(tabNote(route({ stale: old, off: true }))).toMatchObject({ note: "GPS 14 s", old: true });
    expect(headView(anchor({ stale: old, drop: true }), wide).sub).toBe(staleText(old));
    expect(isNear(route({ live: live({ dtwNm: 0.1 }), stale: old }))).toBe(false);
  });
  test("off track", () => {
    const s = route({ off: true, live: live({ xte: { nm: 2, side: "L" } }) });
    expect(headView(s, wide)).toMatchObject({ sub: "Steer right, 2.00 nm", warn: true });
    expect(tabNote(s)).toMatchObject({ icon: { kind: "right" }, note: "off track", old: false });
  });
  test("at anchor", () => {
    const h = headView(anchor({ most: 36, dropped: NOW - 6.2 * 36e5 }), wide);
    expect([h.value, h.pre + h.time, h.end, h.sub + h.subBold]).toEqual(["31", "of 45 m", "36 m", "for 6 h 12"]);
    expect(lineShare(anchor())).toBeCloseTo(31 / 45, 5);
    expect(furthestShare(anchor({ most: 60 }))).toBe(1);
  });
  test("while the chain goes out nothing pretends to watch", () => {
    const s = anchor({ drop: true, limit: null });
    expect(headView(s, wide)).toMatchObject({ sub: "no alarm yet", warn: true, time: "Off" });
    expect(tabNote(s)?.note).toBe("No alarm");
    expect(lineShare(s)).toBeNull();
  });
  test("an unknown distance is a dash, and fills nothing", () => {
    expect(headView(anchor({ out: null }), wide)).toMatchObject({ value: "—", unit: "" });
    expect(lineShare(anchor({ out: null }))).toBeNull();
  });
});

describe("why numbers are old", () => {
  const sk = (age: number | null, lost: boolean) => ({ fixAge: c(age), fixLost: c(lost), gnssSettings: c({ delay_s: 15 }) }) as never;
  test("link before GPS, and fresh is null", () => {
    expect(createStale(sk(null, false), { linkAge: c(null), fixAge: c(null) })()).toBeNull();
    expect(createStale(sk(30, true), { linkAge: c(12), fixAge: c(30) })()).toEqual({ why: "link", age: 12 });
    expect(createStale(sk(null, true), { linkAge: c(null), fixAge: c(null) })()).toEqual({ why: "gps", age: 15 });
    expect(createStale(sk(9, false), { linkAge: c(null), fixAge: c(11) })()).toEqual({ why: "gps", age: 11 });
  });
});

test("a bar under a camera covers it while shown and clears it when gone", () => {
  const g = layout({ avail: 360, height: 640, pc: false, phone: true, content: { kind: "route", rows: 4 }, over: 40 });
  const y = (v: number) => Number(/,(-?[\d.]+)px,0\)/.exec(pose.L(g, v).transform)![1]);
  expect(y(pulled(g, 9999, 2))).toBeLessThanOrEqual(-40);
  expect(y(TAB) + g.plate).toBe(TAB);
  expect(y(0) + g.plate).toBeLessThanOrEqual(-40);
});
