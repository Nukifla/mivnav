import { expect, test } from "bun:test";
import { quietFrames } from "./quietFrames";

function setup() {
  let frames = 0;
  let busy = false;
  let moving = false;
  const waiting: (() => void)[] = [];
  const map = { triggerRepaint: () => void frames++, isMoving: () => moving };
  quietFrames(map, { busy: () => busy, whenCalm: (cb) => (waiting.push(cb), () => {}) });
  return {
    map,
    frames: () => frames,
    busy: (b: boolean) => void (busy = b),
    moving: (b: boolean) => void (moving = b),
    calm: () => waiting.splice(0).forEach((cb) => cb()),
    waiting,
  };
}

test("draws at once while nothing moves", () => {
  const t = setup();
  t.map.triggerRepaint();
  expect(t.frames()).toBe(1);
});

test("many wishes during a movement become one frame after it", () => {
  const t = setup();
  t.busy(true);
  for (let i = 0; i < 5; i++) t.map.triggerRepaint();
  expect([t.frames(), t.waiting.length]).toEqual([0, 1]);
  t.calm();
  expect(t.frames()).toBe(1);
  t.map.triggerRepaint(); // still moving: held again
  expect([t.frames(), t.waiting.length]).toEqual([1, 1]);
});

test("a chart that moves itself is never held, also when a hold was running", () => {
  const t = setup();
  t.busy(true);
  t.map.triggerRepaint();
  t.moving(true);
  t.map.triggerRepaint();
  expect(t.frames()).toBe(1);
});
