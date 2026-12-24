import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import type { AlarmFace } from "../alarm/types";
import type { AlarmRow, Alarms } from "../alarm/useAlarms";
import { createMotion } from "../motion";
import type { MotionEnv } from "../motion/motion";
import { TAB } from "../nav/layout";
import type { AnchorNav, NavSource } from "../nav/types";
import { createBars, NAV, splitUnit } from "./bars";
import { NECK, sceneOf, wraps, type AlarmText, type BarIn, type Pose, type Room } from "./layout";
import { heldBack, pullPath, posesAt, samePoses, wayTo } from "./path";

const PHONE: Room = { left: 0, width: 390, height: 680, over: 0, pc: false, phone: true };
const ROOMS: [string, Room][] = [
  ["phone", PHONE],
  ["narrow phone", { ...PHONE, width: 320 }],
  ["tablet", { left: 0, width: 992, height: 720, over: 0, pc: false, phone: false }],
  ["tablet beside a panel", { left: 40, width: 600, height: 720, over: 0, pc: false, phone: false }],
  ["pc", { left: 0, width: 1440, height: 820, over: 0, pc: true, phone: false }],
  ["phone on its side", { left: 0, width: 780, height: 330, over: 0, pc: false, phone: true }],
];
const ship = (more: Partial<AlarmText> = {}): AlarmText => ({ kind: "alarm", title: "Torvik", big: { v: "3:57", u: "" }, value: { v: "0.15", u: "nm CPA" }, detail: "", asks: true, more: true, ...more });
const NAVBAR: BarIn = { key: NAV, text: { kind: "route", rows: 4, value: "2.42", unit: "nm", pre: false } };
const bars = (n: number): BarIn[] => [NAVBAR, ...["a", "b", "c", "d", "e"].slice(0, n - 1).map((key) => ({ key, text: ship() }))];
/** What of the top edge a bar takes. */
const strip = (p: Pose): [number, number] => [p.x + p.nl, p.x + p.w - p.nr];

describe.each(ROOMS)("on a %s", (_n, r) => {
  test("nothing lies over anything, all stay on the screen and in order", () => {
    for (let n = 1; n <= 6; n++)
      for (const open of [null, ...bars(n).map((b) => b.key)]) {
        const s = sceneOf(bars(n), open, open ? 1 : 0, r);
        const at = bars(n).map((b) => strip(s.pose[b.key]!));
        expect(at[0]![0]).toBeGreaterThanOrEqual(r.left);
        expect(at.at(-1)![1]).toBeLessThanOrEqual(r.left + r.width);
        for (let i = 1; i < at.length; i++) expect(at[i]![0] - at[i - 1]![1]).toBeGreaterThanOrEqual(5.9);
        for (const [a, b] of at) expect(b - a).toBeGreaterThanOrEqual(26);
        if (open && wraps(r)) expect(s.pose[open]!.w).toBe(sceneOf(bars(1), NAV, 1, r).pose[NAV]!.w); // the full width, tabs or not
        else if (open) expect([s.pose[open]!.nl, s.pose[open]!.nr]).toEqual([0, 0]);
      }
  });
  test("each size is lower than the one before, and fits", () => {
    for (const key of [NAV, "a"]) {
      const h = ([0, 1, 2] as const).map((n) => sceneOf(bars(2), key, n, r).pose[key]!.h);
      expect(h[0]).toBe(TAB);
      expect(h[1]).toBeGreaterThan(h[0]!);
      expect(h[2]).toBeGreaterThan(h[1]!);
      if (key === NAV && r.height > 400) expect(h[2]!).toBeLessThan(r.height);
    }
  });
});

test("a tab says less the less room it has", () => {
  const level = (n: number, open: string | null) => sceneOf(bars(n), open, open ? 1 : 0, PHONE).fixed.a!.level;
  expect([level(2, null), level(3, null), level(4, null)]).toEqual([3, 2, 2]);
  expect([level(2, NAV), level(3, NAV), level(4, NAV)]).toEqual([3, 2, 1]);
});

test("a long title goes down among the words, and they make the bar taller", () => {
  const at = (title: string, detail: string) => sceneOf([NAVBAR, { key: "a", text: ship({ title, big: null, value: null, detail }) }], "a", 1, PHONE);
  expect(at("GNSS LOST", "short").fixed.a!.name).toBeGreaterThan(100);
  expect(at("No position from any receiver on board", "short").fixed.a!.name).toBe(0);
  expect(at("GNSS LOST", "word ".repeat(40)).pose.a!.h).toBeGreaterThan(at("GNSS LOST", "short").pose.a!.h + 40);
});

describe("a pull", () => {
  const sizes = ([0, 1, 2] as const).map((n) => sceneOf(bars(2), n ? NAV : null, n, PHONE).pose);
  const full = pullPath(sizes[1]!, sizes, NAV);
  test("takes hold without a jump, and follows the finger 1:1 from small on", () => {
    expect(samePoses(posesAt(full.path, full.at), sizes[1]!)).toBe(true);
    for (let dy = 0; dy < 100; dy += 9) expect(posesAt(full.path, full.at + dy)[NAV]!.h).toBeCloseTo(sizes[1]![NAV]!.h + dy, 5);
  });
  test("caught in flight it starts exactly where everything was, and ends in place", () => {
    const now = posesAt(wayTo(sizes[0]!, sceneOf(bars(2), "a", 1, PHONE).pose, "a").path, 30);
    const p = pullPath(now, sizes, NAV);
    expect(samePoses(posesAt(p.path, p.at), now, 0.05)).toBe(true);
    expect(samePoses(posesAt(p.path, p.path.stops[2]!), sizes[2]!)).toBe(true);
  });
  test("no size of step on the way is a jump", () => {
    const top = full.path.stops.at(-1)!;
    for (let v = 0; v < top; v++) {
      const [a, b] = [posesAt(full.path, v), posesAt(full.path, v + 1)];
      for (const k of [NAV, "a"]) for (const f of ["x", "w", "h", "nl", "nr", "nx", "ix"] as const) expect(Math.abs(b[k]![f] - a[k]![f])).toBeLessThan(6);
    }
  });
  test("past the ends it resists; a tab moves up, it does not shrink", () => {
    const top = full.path.stops.at(-1)!;
    expect(heldBack(full.path, top + 100) - top).toBeLessThan(41);
    const up = posesAt(full.path, heldBack(full.path, -40))[NAV]!;
    expect([up.h, up.y]).toEqual([TAB, -10]);
  });
});

test("the way there: the number rises as the edge goes down, whichever way", () => {
  const [a, b] = [sceneOf(bars(2), NAV, 1, PHONE).pose, sceneOf(bars(2), "a", 1, PHONE).pose];
  for (const lead of [NAV, "a"]) {
    const w = wayTo(a, b, lead);
    expect(samePoses(posesAt(w.path, w.at), a) && samePoses(posesAt(w.path, w.end), b)).toBe(true);
    expect(Math.sign(w.end - w.at)).toBe(Math.sign(b[lead]!.h - a[lead]!.h));
  }
});

test("units are set smaller, times stay whole", () => {
  expect([splitUnit("2.4 m"), splitUnit("3:57"), splitUnit("0.16 nm")]).toEqual([{ v: "2.4", u: "m" }, { v: "3:57", u: "" }, { v: "0.16", u: "nm" }]);
});

/* ---- the rules ---- */
const env: MotionEnv = {
  now: () => 0, still: () => true, animate: () => ({ startTime: 0, onfinish: null, cancel: () => {} }),
  after: () => () => {}, nextFrame: () => () => {}, hold: () => () => {}, canEase: true,
};
const settle = () => new Promise((r) => setTimeout(r, 0));

function boat() {
  const [list, setList] = createSignal<AlarmRow[]>([]);
  const face: AlarmFace = { icon: { kind: "warn" }, title: "x", value: null, big: { v: "1:00", label: "" } };
  const row = (key: string, order: number): AlarmRow => {
    const [ok, setOk] = createSignal(false);
    return {
      key, order, title: () => key, detail: () => "", face: () => face, more: () => null, deep: () => true, accepted: ok,
      worse: () => "", actions: () => [], muteMin: () => null, quiet: () => false, accept: () => void setOk(true), mute: () => {},
    };
  };
  const alarms: Alarms = { rows: list, unaccepted: () => list().some((r) => !r.accepted()), spoken: () => "" };
  const [active, setActive] = createSignal(true);
  const [most, setMost] = createSignal<0 | 2>(2);
  const [height, setHeight] = createSignal(680);
  const no = () => null;
  const nav = {
    kind: "anchor", active, stale: no, now: () => 0, dropping: () => false, dragging: () => false, outM: () => 20, limitM: () => 40, furthestM: () => 30,
    bearingDeg: no, wantedM: no, droppedMs: no,
  } as unknown as AnchorNav as NavSource;
  return createRoot((dispose) => {
    const b = createBars({ sources: () => [nav], alarms, rect: () => ({ left: 0, top: 0, width: 390, height: height() }), coarse: () => true, phone: () => true, most, ready: () => true, motion: createMotion(0, undefined, env) });
    const open = () => [b.scene().open, b.scene().size];
    const order = () => Object.entries(b.scene().pose).sort((x, y) => x[1].x + x[1].nl - y[1].x - y[1].nl).map(([k]) => k);
    return { b, dispose, row, setList, setActive, setMost, setHeight, open, order };
  });
}

describe("who is open", () => {
  test("an alarm takes over, and the route comes back as it was", async () => {
    const t = boat();
    t.b.set(NAV, 2);
    expect(t.open()).toEqual([NAV, 2]);
    const cpa = t.row("cpa", 1);
    t.setList([cpa]);
    expect(t.open()).toEqual(["cpa", 1]);
    t.b.set(NAV, 1); // not before it is answered
    t.b.step(NAV);
    t.b.set("cpa", 0); // nor can it be pushed away
    expect(t.open()).toEqual(["cpa", 1]);
    cpa.accept();
    expect(t.open()).toEqual([NAV, 2]);
    t.setList([]);
    await settle();
    expect([t.open(), t.b.alarms().length]).toEqual([[NAV, 2], 0]);
    t.dispose();
  });
  test("a route put away stays away", () => {
    const t = boat();
    t.b.set(NAV, 0);
    const cpa = t.row("cpa", 1);
    t.setList([cpa]);
    cpa.accept();
    expect(t.open()).toEqual([null, 0]);
    t.b.set(NAV, 1);
    expect(t.open()).toEqual([NAV, 1]);
    t.dispose();
  });
  test("two at once: the worst first, the other after it, or by hand", () => {
    const t = boat();
    t.b.set(NAV, 1);
    const [mob, cpa, depth] = [t.row("mob", 9), t.row("cpa", 1), t.row("depth", 2)];
    t.setList([cpa, depth]);
    expect(t.order()).toEqual([NAV, "cpa", "depth"]);
    t.b.step("depth");
    expect(t.open()).toEqual(["depth", 1]);
    t.setList([mob, cpa, depth]); // more dangerous than what is being read
    expect(t.open()).toEqual(["mob", 1]);
    expect(t.order()).toEqual([NAV, "cpa", "depth", "mob"]); // but it stands last
    mob.accept();
    expect(t.open()).toEqual(["cpa", 1]);
    cpa.accept();
    depth.accept();
    expect(t.open()).toEqual([NAV, 1]);
    t.dispose();
  });
  test("an accepted one opens by hand, folds the route, and hides again", () => {
    const t = boat();
    t.b.set(NAV, 1);
    const cpa = t.row("cpa", 1);
    t.setList([cpa]);
    cpa.accept();
    t.b.step("cpa");
    expect([t.open(), t.b.size(NAV)]).toEqual([["cpa", 1], 0]);
    t.b.step("cpa");
    expect(t.open()).toEqual(["cpa", 2]);
    t.b.set("cpa", 0);
    expect(t.open()).toEqual([null, 0]);
    t.setList([]); // the danger is over: as it was before
    expect(t.open()).toEqual([NAV, 1]);
    t.dispose();
  });
  test("a route started while the bar is big begins as a tab", () => {
    const t = boat();
    t.b.set(NAV, 2);
    t.b.fold();
    expect(t.open()).toEqual([null, 0]);
    t.setActive(false);
    t.b.set(NAV, 1); // nothing there to open
    t.b.fold();
    t.setActive(true);
    expect(t.open()).toEqual([null, 0]);
    t.dispose();
  });
  test("a tab's plate follows a room of another height, though the tab stays put", () => {
    const t = boat();
    t.b.set(NAV, 0);
    const el = { style: {} as Record<string, string> } as unknown as HTMLElement;
    createRoot(() => t.b.track(NAV, el, (p) => ({ transform: `translateY(${p.h - t.b.room().height}px)` })));
    expect(el.style.transform).toBe(`translateY(${TAB - 680}px)`);
    t.setHeight(758);
    expect(el.style.transform).toBe(`translateY(${TAB - 758}px)`);
    t.dispose();
  });
  test("under an open dashboard the route is a tab, an alarm still opens", () => {
    const t = boat();
    t.b.set(NAV, 1);
    t.setMost(0);
    expect(t.open()).toEqual([null, 0]);
    t.setList([t.row("cpa", 1)]);
    expect(t.open()).toEqual(["cpa", 1]);
    t.dispose();
  });
  test("one that is over leaves upwards and is then gone", async () => {
    const t = boat();
    const cpa = t.row("cpa", 1);
    t.setList([cpa]);
    t.setList([]);
    expect([t.b.leaving(cpa), t.b.low() < 200]).toEqual([true, true]);
    const p = t.b.now("cpa")!;
    expect(p.y + p.h).toBeLessThan(-20);
    await settle();
    expect(t.b.alarms()).toEqual([]);
    t.dispose();
  });
  test("the wide part starts below the tabs", () => expect(NECK).toBeGreaterThan(TAB));
});
