import { expect, test } from "bun:test";
import { orderFor, pack, sizeFor, type PackItem } from "./pack";
import type { Size } from "../config";

const items = (s: string): PackItem[] =>
  s.split(" ").map((x) => ({ id: x[0]!, size: (x[1] ?? "S") as Size }));
const ids = (l: PackItem[]) => l.map((i) => i.id).join("");

test("a small card fills the hole a wide one left", () => {
  const p = pack(items("a bM c"), 2);
  expect(p.cells.map((c) => [c.col, c.row])).toEqual([[0, 0], [0, 1], [1, 0]]);
  expect(p.rows).toBe(2);
});

test("never overlaps, whatever the sizes and columns", () => {
  const sizes: Size[] = ["S", "M", "L"];
  for (let seed = 1; seed < 200; seed++) {
    let x = seed;
    const list = Array.from({ length: 12 }, (_, i) => {
      x = (x * 16807) % 2147483647;
      return { id: String(i), size: sizes[x % 3]! };
    });
    for (const cols of [1, 2, 3, 5]) {
      const seen = new Set<string>();
      for (const c of pack(list, cols).cells)
        for (let r = c.row; r < c.row + c.h; r++)
          for (let k = c.col; k < c.col + c.w; k++) {
            expect(k).toBeLessThan(cols);
            expect(seen.has(`${r},${k}`)).toBe(false);
            seen.add(`${r},${k}`);
          }
    }
  }
});

test("a borderline pull keeps the size it has", () => {
  const mid = 100 + 110 / 2;
  expect(sizeFor(mid, 100, 100, 100, 10, "S")).toBe("S");
  expect(sizeFor(mid, 100, 100, 100, 10, "M")).toBe("M");
  expect(sizeFor(210, 210, 100, 100, 10, "S")).toBe("L");
  expect(sizeFor(100, 100, 100, 100, 10, "L")).toBe("S");
});

test("dropping lands nearest the finger; a nudge moves nothing", () => {
  const l = items("a b c d");
  expect(ids(orderFor(l, "a", 0.6, 0.6, 2))).toBe("abcd");
  expect(ids(orderFor(l, "a", 1.5, 1.5, 2))).toBe("bcda");
  expect(ids(orderFor(l, "d", 0.4, 0.4, 2))).toBe("dabc");
  expect(ids(orderFor(l, "zz", 0, 0, 2))).toBe("abcd");
});
