import { describe, expect, test } from "bun:test";
import { buildFrames, makeCurve, type TrackStyle } from "./frames";
import { sampleSpring, SPRING, springDuration } from "./spring";

const curve = (from: number, to: number, v0 = 0, canEase = true) =>
  makeCurve(
    sampleSpring(from, to, v0, SPRING.sheet, springDuration(from, to, v0, SPRING.sheet, 0.2)),
    canEase,
  );
const count = (fn: (v: number) => TrackStyle, c = curve(0, 800)) =>
  (buildFrames(fn, c)?.offset as number[] | undefined)?.length ?? 0;

describe("buildFrames", () => {
  test("anything that follows the value straight takes two keyframes", () => {
    expect(count((v) => ({ transform: `translateY(${v}px)` }))).toBe(2);
    expect(
      count((v) => ({
        transform: `translate3d(${v / 3}px, calc(${-v}px + 10%), 0) scale(${1 - v / 4000})`,
        opacity: 1 - v / 1000,
        clipPath: `inset(${v / 4}px 0px 0px 0px)`,
      })),
    ).toBe(2);
  });

  test("bends get what they need, within a limit", () => {
    const kink = count((v) => ({ opacity: Math.min(1, v / 100) }));
    expect(kink).toBeGreaterThan(3);
    expect(kink).toBeLessThan(16);
    expect(count((v) => ({ transform: `translateY(${900 * Math.sin(v)}px)` }))).toBeLessThanOrEqual(64);
  });

  test("runs from start to end, also backwards and past the ends", () => {
    for (const [from, to, v0] of [[0, 800, 0], [800, 0, 0], [0, 100, 9000], [50, 50, 3000]] as const) {
      const c = curve(from, to, v0);
      const stops = c.easing!.slice(7, -1).split(", ").map((s) => parseFloat(s));
      const back = (p: number) => c.lo + p * (c.hi - c.lo);
      expect(back(stops[0]!)).toBeCloseTo(from, 2);
      expect(back(stops.at(-1)!)).toBeCloseTo(to, 2);
      expect(Math.min(...stops)).toBe(0);
      expect(Math.max(...stops)).toBe(1);
    }
  });

  test("no change, no animation; tiny numbers survive", () => {
    expect(buildFrames(() => ({ opacity: 1 }), curve(0, 1))).toBeNull();
    const f = buildFrames((v) => ({ transform: `translateX(${v * 1e-9}px)` }), curve(0, 1))!;
    expect(f.transform).toEqual(["translateX(0px)", "translateX(1e-9px)"]);
  });

  test("without easing the keyframes carry the spring", () => {
    const f = buildFrames((v) => ({ opacity: v }), curve(0, 1, 0, false))!;
    expect((f.offset as number[]).length).toBeGreaterThan(20);
    expect((f.opacity as string[]).at(-1)).toBe("1");
  });
});
