import { describe, expect, test } from "bun:test";
import { createGlider, even, N, runsOf } from "./glide";
import type { Path, XY } from "./world";

const path = (...p: [number, number][]): Path => Float64Array.from(p.flat());
const at = (p: Path, i: number): XY => ({ x: p[i * 2]!, y: p[i * 2 + 1]! });
const DT = 1 / 60;

/** Do two pieces of the line cross? */
function crossings(p: Path): number {
  const side = (a: XY, b: XY, c: XY) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  let n = 0;
  for (let i = 0; i < N - 1; i++)
    for (let j = i + 2; j < N - 1; j++) {
      const [a, b, c, d] = [at(p, i), at(p, i + 1), at(p, j), at(p, j + 1)];
      const [s1, s2, s3, s4] = [side(a, b, c), side(a, b, d), side(c, d, a), side(c, d, b)];
      // A straight line "crosses" itself by rounding alone.
      if (Math.min(...[s1, s2, s3, s4].map(Math.abs)) > 1e-6 && s1 * s2 < 0 && s3 * s4 < 0) n++;
    }
  return n;
}
/** Total turning, radians: a wiggle or a hook adds to it. */
function turning(p: Path): number {
  let sum = 0;
  for (let i = 1; i < N - 1; i++) {
    const [a, b, c] = [at(p, i - 1), at(p, i), at(p, i + 1)];
    let d = Math.atan2(c.y - b.y, c.x - b.x) - Math.atan2(b.y - a.y, b.x - a.x);
    if (d > Math.PI) d -= 2 * Math.PI;
    if (d < -Math.PI) d += 2 * Math.PI;
    sum += Math.abs(d);
  }
  return sum;
}

describe("even", () => {
  test("keeps both ends and equal steps", () => {
    const e = even(path([0, 0], [10, 0], [10, 30]));
    expect(at(e, 0)).toEqual({ x: 0, y: 0 });
    expect(at(e, N - 1)).toEqual({ x: 10, y: 30 });
    expect(Math.hypot(e[2]! - e[0]!, e[3]! - e[1]!)).toBeCloseTo(40 / (N - 1), 6);
  });
  test("a line without length does not break", () => {
    expect([...even(path([5, 5], [5, 5]))].every((v) => v === 5)).toBe(true);
  });
});

describe("the gliding line", () => {
  test("the held end is exactly at the finger, the other never leaves its stop", () => {
    for (const end of ["first", "last"] as const) {
      const g = createGlider(path([0, 0], [200, 0], [300, 100]), end);
      const [held, fixed] = end === "last" ? [N - 1, 0] : [0, N - 1];
      const was = at(g.pts, fixed);
      for (let f = 0; f < 120; f++) {
        const q = { x: 300 + 5 * f, y: 100 - 3 * f };
        g.step(q, DT);
        expect(at(g.pts, held)).toEqual(q);
        expect(at(g.pts, fixed).x).toBeCloseTo(was.x, 9);
        expect(at(g.pts, fixed).y).toBeCloseTo(was.y, 9);
      }
    }
  });

  test("a finger at rest: every point only ever comes nearer", () => {
    const g = createGlider(path([0, 0], [400, 0]), "last");
    const goal = path([0, 0], [150, 220], [400, 90]);
    const e = even(goal);
    g.aim(goal);
    const q = { x: 400, y: 90 };
    g.step(q, DT);
    let last = Array.from({ length: N }, (_, i) => Math.hypot(g.pts[i * 2]! - e[i * 2]!, g.pts[i * 2 + 1]! - e[i * 2 + 1]!));
    let gap = g.left();
    for (let f = 0; f < 90; f++) {
      g.step(q, DT);
      const now = last.map((_, i) => Math.hypot(g.pts[i * 2]! - e[i * 2]!, g.pts[i * 2 + 1]! - e[i * 2 + 1]!));
      // Points near the end move with the bend as it relaxes: a hair of slack.
      now.forEach((d, i) => expect(d).toBeLessThanOrEqual(last[i]! + 0.75));
      expect(g.left()).toBeLessThanOrEqual(gap + 1e-9);
      last = now;
      gap = g.left();
    }
    expect(g.left()).toBeLessThan(0.01);
  });

  test("steady pull away from the start, answers late: a smooth line, no loop", () => {
    const g = createGlider(path([0, 0], [300, 0]), "last");
    let worst = 0;
    for (let f = 0; f < 240; f++) {
      const q = { x: 300 + f * 2, y: f * 3 };
      if (f % 6 === 0 && f > 8) g.aim(path([0, 0], [300 + (f - 8) * 2, (f - 8) * 3]));
      g.step(q, DT);
      expect(crossings(g.pts)).toBe(0);
      worst = Math.max(worst, turning(g.pts));
    }
    expect(worst).toBeLessThan(1);
  });

  test("quickly back and forth over a short line: never folds over itself", () => {
    const g = createGlider(path([0, 0], [120, 0]), "last");
    const pos = (f: number) => ({ x: 120 + 100 * Math.sin(f / 9), y: 40 * Math.sin(f / 23) });
    for (let f = 0; f < 400; f++) {
      if (f % 7 === 0 && f > 10) {
        const p = pos(f - 9);
        g.aim(path([0, 0], [p.x, p.y]));
      }
      g.step(pos(f), DT);
      expect(crossings(g.pts)).toBe(0);
      expect(turning(g.pts)).toBeLessThan(Math.PI);
    }
  });

  test("rough answers between checked ones do not move the line", () => {
    const g = createGlider(path([0, 0], [200, 30], [400, 0]), "last");
    const mid = g.pts[N + 1]!;
    for (let f = 0; f < 200; f++) {
      if (f % 8 === 0) g.aim(path([0, 0], [400, 0]), false);
      if (f % 8 === 1) g.aim(path([0, 0], [200, 30], [400, 0]));
      g.step({ x: 400, y: 0 }, DT);
      if (f > 45) expect(g.pts[N + 1]!).toBeCloseTo(mid, 1);
    }
  });

  test("with no checked answer for a while the rough one is followed", () => {
    const g = createGlider(path([0, 0], [400, 0]), "last");
    for (let f = 0; f < 90; f++) {
      g.aim(path([0, 0], [200, 60], [400, 0]), false);
      g.step({ x: 400, y: 0 }, DT);
    }
    expect(g.pts[N + 1]!).toBeGreaterThan(55);
  });
});

test("the pieces nobody checked keep their place on the even line", () => {
  const path = Float64Array.from([0, 0, 0, 3, 0, 4]);
  expect(runsOf(path, [false, true])).toEqual([[Math.round(0.75 * (N - 1)), N - 1]]);
  expect(runsOf(path, [true, false])).toEqual([[0, Math.round(0.75 * (N - 1))]]);
  expect(runsOf(path, [true, true])).toEqual([[0, N - 1]]);
  expect(runsOf(path, [])).toEqual([]);
});
