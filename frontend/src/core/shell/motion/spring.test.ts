import { describe, expect, test } from "bun:test";
import {
  MAX_SECONDS,
  sampleSpring,
  SPRING,
  springAt,
  springDuration,
  springTravel,
  type SpringSpec,
} from "./spring";

/** The slow, obviously right way: RK4 in tiny steps. */
function integrate(from: number, to: number, v0: number, s: SpringSpec, until: number) {
  const h = 1e-4;
  const acc = (x: number, v: number) => -s.stiffness * (x - to) - s.damping * v;
  let x = from;
  let v = v0;
  for (let i = 0, n = Math.round(until / h); i < n; i++) {
    const a1 = acc(x, v);
    const v2 = v + (h / 2) * a1;
    const a2 = acc(x + (h / 2) * v, v2);
    const v3 = v + (h / 2) * a2;
    const a3 = acc(x + (h / 2) * v2, v3);
    const v4 = v + h * a3;
    const a4 = acc(x + h * v3, v4);
    x += (h / 6) * (v + 2 * v2 + 2 * v3 + v4);
    v += (h / 6) * (a1 + 2 * a2 + 2 * a3 + a4);
  }
  return { x, v };
}

const SPECS: Record<string, SpringSpec> = {
  ...SPRING,
  wobbly: { stiffness: 300, damping: 6 },
  critical: { stiffness: 400, damping: 40 },
  justUnder: { stiffness: 400, damping: 39.9999 },
  justOver: { stiffness: 400, damping: 40.0001 },
  thick: { stiffness: 200, damping: 90 },
};
const STARTS = [
  { from: 0, to: 800, v0: 0 },
  { from: 500, to: 0, v0: 2400 },
  { from: 0, to: 1, v0: -9 },
  { from: 3, to: 3, v0: 40 },
];

describe("springAt", () => {
  for (const [name, spec] of Object.entries(SPECS)) {
    test(`${name} matches numeric integration`, () => {
      for (const { from, to, v0 } of STARTS) {
        const scale = springTravel(from, to, v0, spec);
        for (const t of [0.004, 0.05, 0.2, 0.7]) {
          const want = integrate(from, to, v0, spec, t);
          const got = springAt(from, to, v0, spec, t);
          expect(Math.abs(got.x - want.x) / scale).toBeLessThan(1e-6);
          expect(Math.abs(got.v - want.v) / scale).toBeLessThan(1e-4);
        }
      }
    });
  }

  test("stays finite far out, even with an extreme damper", () => {
    const p = springAt(0, 1, 0, { stiffness: 100, damping: 5000 }, 1000);
    expect(p.x).toBeCloseTo(1, 6);
    expect(p.v).toBeCloseTo(0, 6);
  });
});

describe("springDuration", () => {
  for (const [name, spec] of Object.entries(SPECS)) {
    test(`${name} is settled after it, and it is not much too long`, () => {
      for (const { from, to, v0 } of STARTS) {
        const eps = springTravel(from, to, v0, spec) / 2000;
        const d = springDuration(from, to, v0, spec, eps);
        let last = 0;
        for (let t = 0; t < d + 1; t += 0.001) {
          if (Math.abs(springAt(from, to, v0, spec, t).x - to) > eps) last = t;
        }
        expect(last).toBeLessThanOrEqual(d);
        // A wobble may cross just before its own envelope: half a period.
        expect(d - last).toBeLessThan(0.25);
      }
    });
  }

  test("nothing to do takes no time; no damping is capped", () => {
    expect(springDuration(5, 5, 0, SPRING.sheet, 0.01)).toBe(0);
    expect(springDuration(0, 1, 0, { stiffness: 100, damping: 0 }, 0.01)).toBe(MAX_SECONDS);
  });

  test("the house springs are over quickly", () => {
    for (const s of [SPRING.sheet, SPRING.card, SPRING.snap]) {
      expect(springDuration(0, 800, 0, s, 0.4)).toBeLessThan(0.65);
    }
  });
});

describe("sampleSpring", () => {
  for (const [name, spec] of Object.entries(SPECS)) {
    test(`${name}: straight lines stay on the curve`, () => {
      for (const { from, to, v0 } of STARTS) {
        const travel = springTravel(from, to, v0, spec);
        const d = springDuration(from, to, v0, spec, travel / 2000);
        const { t, x } = sampleSpring(from, to, v0, spec, d);
        expect(t[0]).toBe(0);
        expect(t.at(-1)).toBe(d);
        expect(x[0]).toBe(from);
        expect(x.at(-1)).toBe(to);
        expect(t.length).toBeLessThanOrEqual(200 + 1);
        let worst = 0;
        for (let i = 1; i < t.length; i++) {
          expect(t[i]!).toBeGreaterThan(t[i - 1]!);
          for (const f of [0.25, 0.5, 0.75]) {
            const at = t[i - 1]! + f * (t[i]! - t[i - 1]!);
            const line = x[i - 1]! + f * (x[i]! - x[i - 1]!);
            worst = Math.max(worst, Math.abs(line - springAt(from, to, v0, spec, at).x));
          }
        }
        // A long wobble is sampled a little coarser to fit.
        expect(worst / travel).toBeLessThan(name === "wobbly" ? 1 / 300 : 1 / 1500);
      }
    });
  }

  test("a normal release needs fewer points than 120 Hz frames would", () => {
    const d = springDuration(0, 800, 0, SPRING.sheet, 0.4);
    expect(sampleSpring(0, 800, 0, SPRING.sheet, d).t.length).toBeLessThan(80);
  });
});
