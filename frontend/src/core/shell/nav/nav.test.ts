import { describe, expect, test } from "bun:test";
import { clockText, depthText, lasting, notches, offTrackText, range, shiftText, staleText, steerText, turnText } from "./facts";
import { furthestShare, headView, isNear, lineShare, tabNote } from "./head";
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
