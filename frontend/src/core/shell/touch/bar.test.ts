import { describe, expect, test } from "bun:test";
import { barWidth, layout, ROUND, TAB, TAB_FS, TAB_W, TAB_X, UNIT_EM } from "../nav/layout";
import { sceneOf } from "../bars/layout";
import { barEdge, barGrown, barHeight, barInset, barLands, barPulled, barSlots, calm, HOME, stands, tabOf, type BarText } from "./bar";
import { NO_INSETS, touchCover, touchLayout } from "./layout";

const SIZES = [[320, 568], [360, 640], [375, 667], [390, 844], [430, 932]] as const;
const v = (id: string, value: string, unit = "", o: Partial<BarText> = {}): BarText => ({ id, kind: "n", value, unit, name: "Speed", age: "", old: false, tint: false, ...o });
const USUAL = [v("a", "6.8", "kn"), v("b", "32", "m", { name: "Depth" }), v("c", "18.4", "kn", { name: "Wind", code: "AWS" }), v("d", "218°", "", { name: "Autopilot", code: "AP" }), v("e", "0.94", "nm", { name: "Closest", code: "CPA" })];
/** Everything as long as it gets. */
const HARD = [
  v("a", "12345.6", "km/h", { name: "Temperature in the engine room" }),
  v("b", "Skarvsundet North Channel", "", { kind: "t", name: "Next waypoint", code: "WPT" }),
  v("c", "59°12.345'N\n010°34.567'E", "", { kind: "l", name: "Position", code: "POS" }),
  v("d", "—", "", { name: "A widget somebody named themselves" }),
  v("e", "1013.25", "hPa", { name: "Pressure", code: "BARO", age: "14 min", old: true }),
];

describe("twins", () => {
  test("card and tab have the route bar's width and corners, the tab its height", () => {
    for (const [w, h] of SIZES) {
      const l = touchLayout({ w, h }, 5);
      const g = layout({ avail: w, height: h, pc: false, phone: true, content: { kind: "route", rows: 3 } });
      expect(l.panel.w).toBe(g.w);
      expect(l.panel.w).toBe(barWidth(w, false, true));
      expect(l.tab - HOME).toBe(TAB);
      expect(barInset(l.panel.w, TAB_W, 0)).toBe((g.w - TAB_W) / 2);
    }
    expect(ROUND).toBe(18);
  });
  test("numbers in both tabs: one size, one unit, the same two columns", () => {
    const l = touchLayout({ w: 390, h: 844 }, 5);
    const room = { left: 0, width: 390, height: 844, over: 0, pc: false, phone: true };
    const top = sceneOf([{ key: "nav", text: { kind: "route", rows: 3, value: "2.42", unit: "nm", pre: false } }], null, 0, room).pose.nav!;
    const all = stands(USUAL, l.panel.w, 0);
    const t = tabOf(USUAL, all, l.panel.w, 0);
    expect([...t.at.keys()]).toEqual(["a", "b"]);
    for (const o of t.at.values()) {
      expect(o.fs).toBe(TAB_FS);
      expect(o.fs).toBe(top.ns);
    }
    expect([...t.at.values()].map((o) => o.x)).toEqual([...TAB_X]);
    expect([top.nx, top.tx]).toEqual([...TAB_X]);
    expect(all[0]!.unit).toBe(UNIT_EM);
    expect(t.w).toBe(TAB_W);
  });
});

describe("the card", () => {
  test("one to five values: inside it, none over another, nothing cut but words and names", () => {
    for (const [w] of SIZES)
      for (const list of [USUAL, HARD])
        for (let n = 1; n <= 5; n++)
          for (const chip of [0, 70]) {
            const cw = barWidth(w, false, true);
            const s = stands(list.slice(0, n), cw, chip);
            expect(s.length).toBe(n);
            s.forEach((o, i) => {
              const at = `${w} ${n} ${chip} ${list[i]!.id}`;
              expect([at, o.x >= 13.9, o.x + o.w <= cw - 13.5, o.fs >= 7]).toEqual([at, true, true, true]);
              expect(o.y).toBeGreaterThanOrEqual(8);
              if (list === USUAL) expect([at, o.nw >= 20]).toEqual([at, true]);
              if (n > 2) expect([at, o.y + o.fs <= 78]).toEqual([at, true]);
              if (list[i]!.kind !== "t") expect(o.text).toBe(list[i]!.value);
              for (const q of s.slice(i + 1)) expect(q.x).toBeGreaterThan(o.x + o.w + 5);
              // The mark stands in the upper right corner, beside the numbers.
              if (chip && n < 3 && i === n - 1) expect(o.x + o.v).toBeLessThanOrEqual(cw - 14 - chip - 5.9);
              if (n > 2) expect(o.ny).toBeGreaterThanOrEqual(25);
            });
          }
  });
  test("five usual ones: one size, whole names or short ones", () => {
    const s = stands(USUAL, barWidth(390, false, true), 0);
    expect(new Set(s.map((o) => o.fs)).size).toBe(1);
    expect(s[0]!.fs).toBeGreaterThanOrEqual(20);
    expect(s.slice(0, 2).map((o) => o.name)).toEqual(["Speed", "Depth"]);
  });
  test("a number that was longer a moment ago leaves its name where it was", () => {
    const long = stands([v("a", "10.0", "kn"), USUAL[1]!], 374, 0)[0]!;
    const held = stands([v("a", "9.9", "kn", { widest: "10.0" }), USUAL[1]!], 374, 0)[0]!;
    expect(held.nx).toBe(long.nx);
  });
  test("slots fill the card and are big enough for a finger", () => {
    for (let n = 1; n <= 5; n++) {
      const l = barSlots(n, 304);
      expect(l.length).toBe(n);
      for (const s of l) expect(Math.min(s.w, s.h)).toBeGreaterThanOrEqual(44);
      expect(Math.max(...l.map((s) => s.y + s.h))).toBeLessThanOrEqual(barHeight(n));
    }
  });
});

describe("the tab", () => {
  const tab = (list: BarText[], w = 374, chip = 0) => tabOf(list, stands(list, w, chip), w, chip);
  const inside = (t: ReturnType<typeof tab>): void => {
    let end = t.chip - 1;
    for (const o of t.at.values()) {
      expect(o.x).toBeGreaterThan(end);
      end = o.x + o.v;
    }
    expect(end).toBeLessThan(t.w);
  };
  test("an alarm, a warning or an old value joins, and it widens", () => {
    for (const o of [{ tint: true }, { old: true, age: "14 s" }]) {
      const list = USUAL.map((p) => (p.id === "e" ? { ...p, ...o } : p));
      const t = tab(list);
      expect([...t.at.keys()]).toEqual(["a", "b", "e"]);
      expect(t.w).toBeGreaterThanOrEqual(TAB_W);
      inside(t);
    }
    expect(tab(USUAL, 374, 70).at.get("a")!.x).toBeGreaterThan(70);
  });
  test("never wider than the card; old ones give way, alarms do not", () => {
    for (const [w] of SIZES)
      for (const chip of [0, 70]) {
        const cw = barWidth(w, false, true);
        const red = HARD.map((p, i) => ({ ...p, tint: i > 1, old: true }));
        const t = tab(red, cw, chip);
        expect(t.w).toBeLessThanOrEqual(cw);
        for (const id of ["c", "d", "e"]) expect(t.at.has(id)).toBe(true);
        inside(t);
        inside(tab(HARD, cw, chip));
        const all = USUAL.map((p) => ({ ...p, tint: true }));
        expect(tab(all, cw, chip).at.size).toBe(5);
        inside(tab(all, cw, chip));
      }
  });
  test("one value alone stands in the middle", () => {
    const t = tab([USUAL[0]!]);
    const o = t.at.get("a")!;
    expect(o.x + o.v / 2).toBeCloseTo(t.w / 2, 5);
  });
});

describe("one pull through all three", () => {
  const l = touchLayout({ w: 390, h: 844 }, 5, { ...NO_INSETS, bottom: 34 });
  test("the edge never jumps, and meets every resting place", () => {
    expect(barEdge(l, 1)).toBe(l.panel.h);
    expect(barEdge(l, 0)).toBe(l.shelf);
    expect(barEdge(l, l.low)).toBeCloseTo(l.tab, 5);
    for (let p = l.low * l.span - 20; p < l.span; p++) {
      const d = barEdge(l, (p + 1) / l.span) - barEdge(l, p / l.span);
      expect(d).toBeGreaterThan(0);
      expect(d).toBeLessThanOrEqual(1.0001);
    }
    expect(touchCover(l, false, true)).toEqual({ bottom: l.tab });
    expect([barGrown(l, 2 * l.low), barGrown(l, l.low), barGrown(l, 0), barGrown(l, 1)]).toEqual([0, 0, 1, 1]);
  });
  test("past the ends it resists", () => {
    expect(barPulled(l, 0.4)).toBe(0.4);
    expect(barPulled(l, l.low / 2)).toBe(l.low / 2);
    expect(barPulled(l, 1.5)).toBeCloseTo(1.1);
    expect(barPulled(l, l.low - 0.1)).toBeCloseTo(l.low - 0.025);
  });
  const lands = (px: number, vy: number, from: 0 | 1 | 2, home: 0 | 1 = 1) => barLands(l, px / l.span, vy / l.span, from, home);
  const down = l.low * l.span;
  test("slow: the nearest place", () => {
    expect(lands(down + 5, 0, 0)).toBe(0);
    expect(lands(-10, 0, 0)).toBe(1);
    expect(lands(down + 10, 0, 1)).toBe(0);
    expect(lands(60, 0, 1)).toBe(1);
    expect(lands(300, 0, 1)).toBe(2);
    expect(lands(300, 0, 0)).toBe(2);
  });
  test("a flick goes one stage, a long pull on to the dashboard", () => {
    expect(lands(down + 15, 500, 0)).toBe(1);
    expect(lands(down + 30, 6000, 0)).toBe(1);
    expect(lands(90, 3000, 0)).toBe(2);
    expect(lands(20, 400, 1)).toBe(2);
    expect(lands(-12, -500, 1)).toBe(0);
  });
  test("closing goes back to where it was opened from, unless the finger goes past", () => {
    const up = l.span;
    expect(lands(up - 60, -3000, 2, 1)).toBe(1);
    expect(lands(up - 60, -3000, 2, 0)).toBe(0);
    expect(lands(up - 60, 0, 2)).toBe(2);
    expect(lands(up - 20, -400, 2)).toBe(1);
    expect(lands(down, 0, 2, 1)).toBe(0);
  });
  test("a hard flick is held back near a stop", () => {
    expect(calm(l, l.low, 0, 50) * l.span).toBeLessThan(2000);
    expect(calm(l, 0, 0, 0.1)).toBe(0.1);
  });
  test("a tablet and an empty shelf have no tab", () => {
    for (const t of [touchLayout({ w: 1024, h: 768 }, 5), touchLayout({ w: 844, h: 390 }, 5), touchLayout({ w: 390, h: 844 }, 0)]) {
      expect(t.low).toBe(0);
      expect(t.tab).toBe(t.shelf);
      expect(barGrown(t, 0)).toBe(1);
    }
  });
});
