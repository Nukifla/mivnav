import { expect, test } from "bun:test";
import { DEFAULT_CHROME, removeWidget, type ChromeConfig } from "../../chrome/config";
import type { PackItem } from "../board/pack";
import type { Size } from "../config";
import { mintValue, removeFrom, wouldDelete } from "./edit";
import * as L from "./layout";
import { createBuildQueue, type QueueEnv } from "./queue";

const items = (s: string): PackItem[] => s.split(" ").map((x) => ({ id: x[0]!, size: (x[1] ?? "S") as Size }));
const ids = (l: readonly PackItem[]): string => l.map((i) => i.id).join("");
const over = (a: L.Rect, b: L.Rect): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

test("the panel leaves the chart room and stays inside the window", () => {
  for (const w of [600, 820, 1024, 1280, 1600, 2560, 3840])
    for (const want of [0, 340, 480, 5000, NaN]) {
      const l = L.pcLayout({ w, h: 800 }, want);
      expect(l.panel.x + l.panel.w).toBe(w);
      expect(l.panel.w).toBeGreaterThanOrEqual(340);
      if (w >= 820) expect(l.panel.x).toBeGreaterThanOrEqual(480);
      expect(l.panel.h + l.strip.h).toBe(800);
    }
});

test("cards never overlap or leave the panel, filled or not", () => {
  const sizes: Size[] = ["S", "M", "L"];
  for (let seed = 1; seed < 150; seed++) {
    let x = seed;
    const list = Array.from({ length: 1 + (seed % 14) }, (_, i) => ((x = (x * 16807) % 2147483647), { id: String(i), size: sizes[x % 3]! }));
    for (const fill of [true, false]) {
      const panelW = 340 + (seed * 7) % 420;
      const g = L.gridOf({ items: list, panelW, viewH: 700, fill });
      g.cards.forEach((a, i) => {
        expect(a.x).toBeGreaterThanOrEqual(L.PAD);
        expect(a.x + a.w).toBeLessThanOrEqual(panelW - L.PAD + 1);
        expect(a.y + a.h).toBeLessThanOrEqual(g.height);
        for (const b of g.cards.slice(i + 1)) expect(over(a, b)).toBe(false);
      });
    }
  }
});

test("a gap goes to a neighbour, but not while editing", () => {
  const g = { items: items("a b c d"), panelW: 480, viewH: 700 };
  expect(L.gridOf({ ...g, fill: true }).cards[3]).toMatchObject({ size: "M", w: 456 });
  expect(L.gridOf({ ...g, fill: false }).cards[3]!.size).toBe("S");
});

test("dragging: a small move changes nothing, a real one does, and it does not hop back", () => {
  const list = items("a b c d e f");
  const g = L.gridOf({ items: list, panelW: 480, viewH: 700, fill: false });
  const mid = (id: string, l = g): [number, number] => {
    const c = l.cards.find((r) => r.id === id)!;
    return [c.x + c.w / 2, c.y + c.h / 2];
  };
  const [x, y] = mid("a");
  expect(L.nextOrder(list, "a", x + 20, y + 15, g)).toBe(list);
  const moved = L.nextOrder(list, "a", ...mid("c"), g);
  expect(ids(moved)).toBe("bcadef");
  const [cx, cy] = mid("c");
  expect(L.nextOrder(moved, "a", cx - 60, cy, g)).toBe(moved);
});

test("arrow keys: along the order, and a row up or down", () => {
  const list = items("a b c d e f");
  const g = L.gridOf({ items: list, panelW: 480, viewH: 700, fill: false });
  expect(ids(L.arrowOrder(list, "b", "right", g)!)).toBe("acbdef");
  expect(L.arrowOrder(list, "a", "left", g)).toBeUndefined();
  expect(L.arrowOrder(list, "b", "up", g)).toBeUndefined();
  expect(ids(L.arrowOrder(list, "b", "down", g)!)).toBe("acdebf");
});

test("steps, places and row indexes", () => {
  expect(L.beforeOf(["a", "b"], "b")).toBeNull();
  expect(L.stepBefore(["a", "b", "c"], "a", -1)).toBeUndefined();
  expect(L.stepBefore(["a", "b", "c"], "a", 1)).toBe("c");
  expect(L.stepBefore(["a", "b", "c"], "b", 1)).toBeNull();
  const boxes = [0, 100, 200].map((x) => ({ x, w: 100 }));
  expect(L.rowIndex(boxes, 0, 140)).toBe(0);
  expect(L.rowIndex(boxes, 0, 160)).toBe(1);
  expect(L.rowIndex(boxes, 2, -50)).toBe(0);
});

test("the row shows what fits, and never nothing", () => {
  expect(L.fitStrip([100, 100, 100], 300, 60)).toEqual({ shown: 3, spare: 0 });
  expect(L.fitStrip([100, 100, 100], 299, 60).shown).toBe(2);
  expect(L.fitStrip([100, 100, 100], 50, 60).shown).toBe(1);
  expect(L.fitStrip([100], 5000, 60).spare).toBe(36);
  expect(L.fitStrip([], 500, 60)).toEqual({ shown: 0, spare: 0 });
});

test("cards over the row do not cover each other", () => {
  const xs = L.placeTips([900, 100, 120], 1000);
  expect(xs[1]!).toBeLessThan(xs[2]!);
  expect(xs[2]! - xs[1]!).toBeGreaterThanOrEqual(L.TIP_W + L.GAP);
  expect(xs[0]! + L.TIP_W).toBeLessThanOrEqual(1000);
});

const cfg: ChromeConfig = {
  ...DEFAULT_CHROME,
  dashboard: { tabs: [{ id: "t", label: "T", order: ["sk:1", "nav.sog"] }], widgets: { "sk:1": { kind: "sk", spec: { path: "a.b" } } } },
  shell: { on: true, shelf: [], strip: ["sk:1"], sizes: { t: { "sk:1": "L" } } },
};

test("a user's own value goes for good only from its last place, and leaves nothing", () => {
  expect(wouldDelete(cfg, "sk:1")).toBe(false);
  const once = removeFrom(cfg, { row: "strip" }, "sk:1");
  expect("sk:1" in once.dashboard.widgets).toBe(true);
  expect(wouldDelete(once, "sk:1")).toBe(true);
  expect("sk:1" in removeFrom(once, { tab: "t" }, "sk:1").dashboard.widgets).toBe(false);
  expect(JSON.stringify(removeWidget(cfg, "sk:1"))).not.toContain("sk:1");
  expect(wouldDelete(cfg, "nav.sog")).toBe(false);
});

test("a new value gets an id nobody has", () => {
  const m = mintValue(cfg, "sk", "sk:", { path: "c" });
  expect(m.id in cfg.dashboard.widgets).toBe(false);
  expect(m.cfg.dashboard.widgets[m.id]!.spec).toEqual({ path: "c" });
});

function fakeQueue() {
  let t = 0, busy = false;
  let frame: (() => void) | undefined, idle: ((left: () => number) => void) | undefined;
  const env: QueueEnv = {
    now: () => t,
    frame: (cb) => ((frame = cb), () => (frame = undefined)),
    idle: (cb) => ((idle = cb), () => (idle = undefined)),
    busy: () => busy,
  };
  const ran: string[] = [];
  const q = createBuildQueue(env);
  return {
    q, ran,
    add: (name: string, seen: () => boolean, cost = 2, key: object = {}) => (q.add(key, () => (ran.push(name), (t += cost)), seen), key),
    frame: () => { const f = frame; frame = undefined; f?.(); },
    idle: (left = 0) => { const f = idle; idle = undefined; f?.(() => left); },
    setBusy: (b: boolean) => (busy = b),
    waiting: () => [!!frame, !!idle],
  };
}

test("queue: what is seen goes first, a few a frame; the rest waits for idle", () => {
  const f = fakeQueue();
  f.add("hidden", () => false);
  for (const n of ["a", "b", "c"]) f.add(n, () => true);
  f.frame();
  expect(f.ran).toEqual(["a", "b"]);
  f.frame();
  expect(f.ran).toEqual(["a", "b", "c"]);
  expect(f.waiting()).toEqual([false, true]);
  f.idle();
  expect(f.ran).toEqual(["a", "b", "c", "hidden"]);
});

test("queue: newest job per card, dropped ones never run, one failing does not stop it", () => {
  const f = fakeQueue();
  const key = f.add("old", () => true);
  f.add("new", () => true, 0, key);
  f.q.drop(f.add("dropped", () => true));
  const log = console.error;
  console.error = () => {};
  f.q.add({}, () => { throw new Error("x"); }, () => true);
  f.add("after", () => true);
  f.frame();
  console.error = log;
  expect(f.ran).toEqual(["new", "after"]);
});
