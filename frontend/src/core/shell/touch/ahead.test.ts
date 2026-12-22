import { expect, test } from "bun:test";
import { createAhead } from "./ahead";

function rig(busy = () => false) {
  const idles: ((left: () => number) => void)[] = [];
  const frames: (() => void)[] = [];
  const done: string[] = [];
  const a = createAhead((cb) => void idles.push(cb), (cb) => void frames.push(cb), busy);
  return { a, idles, frames, done, job: (n: string, rank: number) => a.add(() => void done.push(n), () => rank) };
}

test("builds the page in view first, one job per idle moment without time to spare", () => {
  const r = rig();
  r.job("far", 2);
  r.job("near", 0);
  expect(r.done).toEqual([]);
  r.idles.shift()!(() => 0);
  expect(r.done).toEqual(["near"]);
  r.idles.shift()!(() => 0);
  expect(r.done).toEqual(["near", "far"]);
  expect(r.a.left()).toBe(0);
});
test("builds nothing during a movement, and goes on after", () => {
  let busy = true;
  const r = rig(() => busy);
  r.job("a", 0);
  r.idles.shift()!(() => 50);
  expect(r.done).toEqual([]);
  busy = false;
  r.idles.shift()!(() => 50);
  expect(r.done).toEqual(["a"]);
});
test("in a hurry it does not wait, but leaves the rest for later", () => {
  const r = rig(() => true);
  r.job("next page", 1);
  r.job("in view", 0);
  r.a.hurry(0);
  while (r.frames.length) r.frames.shift()!();
  expect(r.done).toEqual(["in view"]);
});
test("a cancelled job is never built", () => {
  const r = rig();
  r.job("a", 0)();
  r.idles.shift()!(() => 50);
  expect(r.done).toEqual([]);
});
