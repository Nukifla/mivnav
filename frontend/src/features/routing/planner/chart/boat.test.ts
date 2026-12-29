import { expect, test } from "bun:test";
import { catchUp, turnTo } from "./boat";

test("the boat catches up without running past, whatever the frame rate", () => {
  for (const fps of [30, 60, 120]) {
    let [at, speed] = [0, 0];
    for (let i = 0; i < fps * 0.6; i++) {
      [at, speed] = catchUp(at, speed, 100, 1 / fps);
      expect(at).toBeLessThanOrEqual(100);
    }
    expect(at).toBeGreaterThan(99.5);
  }
});

test("a goal that moves in steps is followed evenly", () => {
  let [at, speed, was] = [0, 0, 0];
  const steps: number[] = [];
  for (let i = 0; i < 120; i++) {
    // Moved every second frame only, as while playing.
    [at, speed] = catchUp(at, speed, Math.floor(i / 2) * 2, 1 / 60);
    if (i > 60) steps.push(at - was);
    was = at;
  }
  expect(Math.max(...steps) - Math.min(...steps)).toBeLessThan(0.5);
});

test("it turns the short way", () => {
  expect(turnTo(350, 10)).toBe(20);
  expect(turnTo(10, 350)).toBe(-20);
  expect(turnTo(725, 0)).toBe(-5);
});
