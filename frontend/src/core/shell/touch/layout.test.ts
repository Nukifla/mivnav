import { describe, expect, test } from "bun:test";
import { before, bigBox, cellXY, edgeScroll, inCells, isPhoneShape, landsOnPage, landsOpen, pageRubber, pageSpring, pageUnrubber, placed, pullLandsOpen, pullLimit, rubber, sizePx, slotAt, stackAbove, stackBeside, touchCover, touchLayout } from "./layout";
import { springAt } from "../motion/spring";

const SIZES = [[1180, 820], [820, 1180], [768, 1024], [390, 844], [360, 740], [320, 568], [844, 390], [667, 375]] as const;

describe("bigBox", () => {
  test("covers the card it came from and stays on the page", () => {
    for (const [w, h] of SIZES)
      for (const safe of [undefined, { top: 47, right: 0, bottom: 34, left: 0 }]) {
        const l = touchLayout({ w, h }, 5, safe);
        for (let col = 0; col < l.cols; col++)
          for (let row = 0; row < 5; row++)
            for (const controls of [false, true]) {
              const from = { ...cellXY(l, { col, row }), ...sizePx(l, "S") };
              const b = bigBox(l, from, controls);
              expect(b.w).toBeGreaterThan(from.w);
              expect(b.x).toBeGreaterThanOrEqual(0);
              expect(b.x + b.w).toBeLessThanOrEqual(l.panel.w);
              expect(b.y).toBeGreaterThanOrEqual(l.padTop);
              expect(b.x).toBeLessThanOrEqual(from.x);
              expect(b.x + b.w).toBeGreaterThanOrEqual(from.x + from.w - 0.01);
              if (l.panel.h - l.padTop - l.padBottom >= b.h) expect(b.y + b.h).toBeLessThanOrEqual(l.panel.h - l.padBottom + 0.01);
            }
      }
  });
});

describe("touchLayout", () => {
  test("every value on the shelf is inside it, big enough and clear of the others", () => {
    for (const [w, h] of SIZES)
      for (let n = 0; n <= 7; n++)
        for (const safe of [undefined, { top: 47, right: 0, bottom: 34, left: 0 }]) {
          const l = touchLayout({ w, h }, n, safe);
          expect(l.slots.length).toBe(Math.min(n, l.phone ? 5 : 7));
          expect(l.slot.w).toBeGreaterThanOrEqual(44);
          if (n) expect(l.slot.h).toBeGreaterThanOrEqual(44);
          const roomW = l.phone ? w : l.shelf;
          const roomH = l.phone ? l.shelf - (safe?.bottom ?? 0) : h - (safe?.bottom ?? 0);
          l.slots.forEach((s, i) => {
            expect(s.x + l.slot.w).toBeLessThanOrEqual(roomW + 0.01);
            expect(s.y + l.slot.h).toBeLessThanOrEqual(roomH + 0.01);
            for (const o of l.slots.slice(i + 1))
              expect(Math.abs(o.x - s.x) >= l.slot.w - 0.01 || Math.abs(o.y - s.y) >= l.slot.h - 0.01).toBe(true);
          });
        }
  });
  test("closed it shows exactly the shelf, open the whole panel", () => {
    for (const [w, h] of SIZES) {
      const l = touchLayout({ w, h }, 5);
      if (l.phone) {
        expect(l.panel.y + l.panel.h).toBe(h);
        expect(l.panel.y + l.span + l.shelf).toBe(h);
        expect(touchCover(l, false)).toEqual({ bottom: l.shelf });
        expect(touchCover(l, true)).toEqual({ bottom: l.panel.h });
      } else {
        expect(l.panel.x + l.span + l.shelf).toBe(w);
        expect(touchCover(l, true)).toEqual({ right: l.panel.w });
      }
    }
  });
  test("the grid fills the page's width", () => {
    for (const [w, h] of SIZES) {
      const l = touchLayout({ w, h }, 3);
      const last = cellXY(l, { col: l.cols - 1, row: 0 }).x + l.cw;
      expect(last).toBeCloseTo(l.panel.w - l.padX, 5);
      expect(sizePx(l, "M").w).toBeLessThanOrEqual(l.panel.w - 2 * l.padX + 0.01);
    }
  });
  test("a phone: always one row, up to five", () => {
    const five = touchLayout({ w: 390, h: 844 }, 5);
    const seven = touchLayout({ w: 390, h: 844 }, 7);
    expect(seven).toEqual(five);
    for (let n = 1; n <= 5; n++) expect(new Set(touchLayout({ w: 390, h: 844 }, n).slots.map((s) => s.y)).size).toBe(1);
    expect(seven.shelf).toBe(94);
    expect(touchLayout({ w: 390, h: 844 }, 2).shelf).toBe(78);
    expect(touchLayout({ w: 390, h: 844 }, 5, { top: 47, right: 0, bottom: 34, left: 0 }).shelf).toBe(112);
    expect(touchLayout({ w: 1180, h: 820 }, 7).slots.length).toBe(7);
  });
  test("a phone on its side has its shelf at the side", () => {
    expect(isPhoneShape(390, 844)).toBe(true);
    expect(isPhoneShape(667, 375)).toBe(false);
    expect(isPhoneShape(820, 1180)).toBe(false);
  });
});

test("a card in its cell is in the middle of it", () => {
  const l = touchLayout({ w: 1180, h: 820 }, 5);
  const at = cellXY(l, { col: 2, row: 3 });
  const c = inCells(l, { ...at, ...sizePx(l, "S") });
  expect(c.cx).toBeCloseTo(2.5, 5);
  expect(c.cy).toBeCloseTo(3.5, 5);
});

describe("letting go", () => {
  test("slow: past a third opens, back under .7 closes", () => {
    expect(landsOpen(0.3, 0, 0)).toBe(false);
    expect(landsOpen(0.4, 0, 0)).toBe(true);
    expect(landsOpen(0.8, 0, 1)).toBe(true);
    expect(landsOpen(0.6, 0, 1)).toBe(false);
  });
  test("a throw decides over the place", () => {
    expect(landsOpen(0.1, 3, 0)).toBe(true);
    expect(landsOpen(0.9, -3, 1)).toBe(false);
    expect(pullLandsOpen(0.1, 3, false)).toBe(true);
    expect(pullLandsOpen(0.9, -3, true)).toBe(false);
  });
  const swipe = (o: Partial<Parameters<typeof landsOnPage>[0]>) => landsOnPage({ x: 0, from: 0, travel: 0, speed: 0, max: 3, ...o });
  test("pages: a flick turns one, however short", () => {
    expect(swipe({ x: 0.08, travel: 30, speed: 500 })).toBe(1);
    expect(swipe({ x: 0.9, travel: 350, speed: 8000 })).toBe(1);
    expect(swipe({ x: 0.01, travel: 4, speed: 900 })).toBe(0);
  });
  test("pages: let go slowly, the distance decides", () => {
    expect(swipe({ x: 0.3, travel: 117 })).toBe(0);
    expect(swipe({ x: 0.45, travel: 175 })).toBe(1);
    expect(swipe({ x: 1.55, from: 2, travel: -175 })).toBe(1);
  });
  test("pages: flicked back, the turn is called off", () => {
    expect(swipe({ x: 0.45, travel: 175, speed: -600 })).toBe(0);
  });
  test("pages: the next flick counts from where they were heading", () => {
    expect(swipe({ x: 0.7, from: 1, travel: 60, speed: 900 })).toBe(2);
    expect(swipe({ x: 0.5, from: 1, travel: -60, speed: -900 })).toBe(0);
  });
  test("pages: never past the ends", () => {
    expect(swipe({ x: -0.1, travel: -80, speed: -900 })).toBe(0);
    expect(swipe({ x: 3.1, from: 3, travel: 80, speed: 900 })).toBe(3);
  });
  test("pages: a throw keeps its speed and does not overshoot", () => {
    for (const [way, v] of [[0.6, 8], [0.9, 20], [0.1, 9], [-0.6, -12], [0.5, 1]] as const) {
      const { velocity, spring } = pageSpring(way, v);
      for (let t = 0; t < 1; t += 0.01) expect(springAt(0, way, velocity, spring, t).x / way).toBeLessThan(1.0001);
    }
    expect(pageSpring(0.6, 8).velocity).toBe(8);
    expect(pageSpring(0.6, -2).velocity).toBe(-2);
  });
  test("pages: past an end they give less and less, and are caught where they are", () => {
    expect(pageRubber(1.5, 3)).toBe(1.5);
    expect(pageRubber(-0.4, 3)).toBeGreaterThan(-0.2);
    for (const v of [-0.6, 0, 2, 3.7]) expect(pageUnrubber(pageRubber(v, 3), 3)).toBeCloseTo(v);
  });
  test("past an end it follows reluctantly, and without a jump", () => {
    expect(rubber(0.5)).toBe(0.5);
    expect(rubber(1)).toBe(1);
    expect(rubber(1.5)).toBeCloseTo(1.1);
    expect(rubber(-0.5)).toBeCloseTo(-0.06);
  });
});

test("reordering", () => {
  expect(placed(["a", "b", "c"], "a", 2)).toEqual(["b", "c", "a"]);
  expect(placed(["a", "b", "c"], "c", -1)).toEqual(["c", "a", "b"]);
  expect(before(["b", "c", "a"], "c")).toBe("a");
  expect(before(["b", "c", "a"], "a")).toBe(null);
  const l = touchLayout({ w: 390, h: 844 }, 7);
  l.slots.forEach((s, i) => expect(slotAt(l, s.x + s.w! / 2 + 9, s.y + s.h! / 2 - 9)).toBe(i));
});

test("the page scrolls only near its edges, faster the nearer", () => {
  expect(edgeScroll(400, 100, 800)).toBe(0);
  expect(edgeScroll(790, 100, 800)).toBeGreaterThan(edgeScroll(760, 100, 800));
  expect(edgeScroll(110, 100, 800)).toBeLessThan(0);
});

describe("pulled-out cards", () => {
  test("beside: in order, apart and on the screen", () => {
    const cards = [{ mid: 60, h: 218 }, { mid: 90, h: 246 }, { mid: 800, h: 218 }];
    const y = stackBeside(cards, 10, 810);
    y.forEach((v, i) => {
      expect(v).toBeGreaterThanOrEqual(10);
      expect(v + cards[i]!.h).toBeLessThanOrEqual(810);
      if (i) expect(v).toBeGreaterThanOrEqual(y[i - 1]! + cards[i - 1]!.h + 8);
    });
  });
  test("above: the last one lowest", () => {
    expect(stackAbove([218, 246], 734)).toEqual([262, 488]);
  });
  test("as many as there is room for", () => {
    expect(pullLimit(touchLayout({ w: 390, h: 844 }, 5), 844)).toBe(2);
    expect(pullLimit(touchLayout({ w: 1180, h: 820 }, 5), 820)).toBe(3);
    expect(pullLimit(touchLayout({ w: 844, h: 390 }, 5), 390)).toBe(1);
  });
});
