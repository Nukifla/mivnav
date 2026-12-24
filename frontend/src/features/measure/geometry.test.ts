import { describe, expect, test } from "bun:test";
import { along, endAt, firstEnd, labelAnchor, pxPerNm, ticksOf, tickStep } from "./geometry";

const ROOM = { left: 0, top: 100, right: 390, bottom: 660 };

describe("a new line", () => {
  test("points the way asked, a short way off", () => {
    const p = firstEnd({ x: 195, y: 380 }, ROOM, 180);
    expect(p.x).toBeCloseTo(195);
    expect(p.y).toBeCloseTo(510);
  });
  test("turns away from an edge, and never leaves the visible chart", () => {
    for (const from of [{ x: 10, y: 110 }, { x: 385, y: 380 }, { x: 195, y: 655 }])
      for (let deg = 0; deg < 360; deg += 15) {
        const p = firstEnd(from, ROOM, deg);
        expect(p.x >= 56 && p.x <= 334 && p.y >= 156 && p.y <= 604).toBe(true);
      }
  });
  test("from a boat out of sight it goes to the middle", () => {
    expect(firstEnd({ x: 900, y: 0 }, ROOM)).toEqual({ x: 195, y: 380 });
  });
});

describe("which end is under a press", () => {
  const ends = { from: { x: 0, y: 0 }, to: { x: 40, y: 0 } };
  test("the nearer one, within reach", () => {
    expect(endAt({ x: 5, y: 5 }, ends, 30)).toBe("from");
    expect(endAt({ x: 25, y: 0 }, ends, 30)).toBe("to");
    expect(endAt({ x: 0, y: 40 }, ends, 30)).toBeNull();
    expect(endAt({ x: 0, y: 0 }, { from: null, to: null }, 30)).toBeNull();
  });
});

describe("ruler marks", () => {
  test("a round step that leaves room between them", () => {
    expect(tickStep(6, 20)).toBe(1);
    expect(tickStep(6, 200)).toBeCloseTo(500 / 1852); // 54 px; 100 m would be 10.8
    expect(tickStep(0.5, 11)).toBeNull(); // shorter than one step
  });
  test("a long line zoomed in at one end does not get thousands", () => {
    const step = tickStep(200, pxPerNm(17, 56))!;
    expect(200 / step).toBeLessThanOrEqual(300);
  });
  test("none on the ends, every fifth long", () => {
    const t = ticksOf({ lng: 10, lat: 56 }, { lng: 10, lat: 56.1 }, 6, 1);
    expect(t.map((x) => x.long)).toEqual([false, false, false, false, true]);
    expect(t[0]!.lat).toBeCloseTo(56 + 1 / 60, 3);
  });
  test("over the antimeridian the short way", () => {
    const m = along({ lng: 179, lat: 0 }, { lng: -179, lat: 0 }, 0.5);
    expect(m.lng).toBeCloseTo(180);
  });
});

test("the reading stands on the upper side of the line", () => {
  expect([0, 45, 90, 135, 180, 225, 270, 315].map(labelAnchor)).toEqual([
    "left", "bottom-right", "bottom", "bottom-left", "left", "bottom-right", "bottom", "bottom-left",
  ]);
});
