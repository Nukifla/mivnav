// Where each card of a page goes. Shared by the touch and the PC dashboard so
// one saved order looks the same on both. Pure.

import type { Size } from "../config";

export interface PackItem {
  id: string;
  size: Size;
}
export interface Cell {
  col: number;
  row: number;
  /** Columns and rows it spans. */
  w: number;
  h: number;
}
export interface Packed {
  cells: Cell[];
  rows: number;
}

/** S is one cell, M two wide, L two by two. */
export const spanOf = (size: Size, cols: number): { w: number; h: number } => ({
  w: Math.min(cols, size === "S" ? 1 : 2),
  h: size === "L" ? 2 : 1,
});

/** First free place for each card in order: a small card fills a hole a wide
 * one left, so its place depends only on the order and the sizes. */
export function pack(items: readonly PackItem[], cols: number): Packed {
  const taken: boolean[][] = [];
  const cells: Cell[] = [];
  let rows = 0;
  const free = (c: number, r: number, w: number, h: number): boolean => {
    if (c + w > cols) return false;
    for (let y = r; y < r + h; y++) for (let x = c; x < c + w; x++) if (taken[y]?.[x]) return false;
    return true;
  };
  for (const { size } of items) {
    const { w, h } = spanOf(size, cols);
    let col = 0;
    let row = 0;
    while (!free(col, row, w, h))
      if (++col >= cols) {
        col = 0;
        row++;
      }
    for (let y = row; y < row + h; y++) {
      taken[y] ??= [];
      for (let x = col; x < col + w; x++) taken[y]![x] = true;
    }
    rows = Math.max(rows, row + h);
    cells.push({ col, row, w, h });
  }
  return { cells, rows };
}

/** The size a dragged corner lands on, from the box it was pulled to. `sticky`
 * is the present size, which a borderline pull keeps. */
export function sizeFor(w: number, h: number, cw: number, ch: number, gap: number, sticky: Size): Size {
  const edge = (one: number, big: boolean): number => one + (one + gap) * (big ? 0.42 : 0.58);
  const wide = w > edge(cw, sticky !== "S");
  const tall = h > edge(ch, sticky === "L");
  return tall ? "L" : wide ? "M" : "S";
}

/** The order after dropping `id` with its centre at (col, row) in cells, may be
 * fractional: the one that puts the card nearest that point. Ties keep the
 * order it has, so a small nudge moves nothing. */
export function orderFor(items: readonly PackItem[], id: string, cx: number, cy: number, cols: number): PackItem[] {
  const from = items.findIndex((i) => i.id === id);
  if (from < 0) return [...items];
  const me = items[from]!;
  const rest = items.filter((i) => i.id !== id);
  let best = [...items];
  let bestD = Infinity;
  const at = [...Array(rest.length + 1).keys()].sort((a, b) => Math.abs(a - from) - Math.abs(b - from));
  for (const i of at) {
    const next = [...rest.slice(0, i), me, ...rest.slice(i)];
    const c = pack(next, cols).cells[i]!;
    const d = Math.hypot(c.col + c.w / 2 - cx, c.row + c.h / 2 - cy);
    if (d < bestD - 1e-6) {
      bestD = d;
      best = next;
    }
  }
  return best;
}
