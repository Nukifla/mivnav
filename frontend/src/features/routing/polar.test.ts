import { expect, test } from "bun:test";
import { curve, fastest, nameOf, windsToDraw, type Polar } from "./polar";

const polar: Polar = { name: "x", winds_kn: [6, 10], angles: [0, 45, 90, 180], speeds_kn: [[0, 3, 5, 2], [0, 4, 7, 3]] };

test("a file's name without its ending", () => {
  expect(nameOf("my-boat.pol")).toBe("my-boat");
  expect(nameOf("Boat 3.5 m.csv")).toBe("Boat 3.5 m");
  expect(nameOf(".pol")).toBe("Polar");
});

test("only winds the polar has are drawn, each once", () => {
  expect(windsToDraw([4, 6, 8, 10, 12, 14, 16, 20, 24])).toEqual([6, 10, 14, 20]);
  expect(windsToDraw([6, 10])).toEqual([6, 10]);
});

test("the curve: bow up, beam to the right, nothing into the wind", () => {
  const c = curve(polar, 10, 10);
  expect(c).toHaveLength(3);
  expect(c[1]!.x).toBeCloseTo(70, 5);
  expect(c[1]!.y).toBeCloseTo(0, 5);
  expect(c[2]!.y).toBeCloseTo(30, 5);
  expect(fastest(polar)).toBe(7);
});
