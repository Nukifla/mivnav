// Sizes and places on the PC, all pure: the row, the panel, the cards on a
// page, the cards that open over the row. Whole pixels, so text stays sharp.

import { orderFor, pack, type PackItem } from "../board/pack";
import type { Size } from "../config";

export const STRIP_H = 40;
/** The panel's own row: tabs, Add, Edit. */
export const NAV_H = 44;
export const GAP = 8;
/** Panel edge to cards, left and right. */
export const PAD = 12;
/** Above and below the cards. */
const PAD_TOP = 8;
const PAD_BOTTOM = 10;

export const WIDTH_DEFAULT = 480;
const WIDTH_MIN = 340;
const WIDTH_MAX = 760;
/** The chart keeps at least this much beside the panel, when there is room. */
const CHART_MIN = 480;
const COL_MIN = 138;
const ROW_MIN = 84;
const ROW_MAX = 112;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Pane {
  w: number;
  h: number;
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** How wide the panel may be in a window this wide. */
export function widthRange(paneW: number): { min: number; max: number } {
  const most = Math.max(WIDTH_MAX, Math.round(paneW * 0.4));
  return { min: WIDTH_MIN, max: clamp(paneW - CHART_MIN, WIDTH_MIN, most) };
}

export function clampWidth(width: number, paneW: number): number {
  const { min, max } = widthRange(paneW);
  return Math.round(clamp(Number.isFinite(width) ? width : WIDTH_DEFAULT, min, max));
}

export interface PcLayout {
  strip: Rect;
  /** Where the panel is when it is open. */
  panel: Rect;
}

/** Where the row and the open panel sit in the pane; `panelWidth` is what the
 * user chose (`pcPanelWidth()`), and is fitted to the window here. */
export function pcLayout(size: Pane, panelWidth: number): PcLayout {
  const w = Math.min(size.w, clampWidth(panelWidth, size.w));
  const h = Math.max(0, size.h - STRIP_H);
  return { strip: { x: 0, y: h, w: size.w, h: STRIP_H }, panel: { x: size.w - w, y: 0, w, h } };
}

export const columnsFor = (panelW: number): number =>
  clamp(Math.floor((panelW - 2 * PAD + GAP) / (COL_MIN + GAP)), 2, 8);

export interface CardRect extends Rect {
  id: string;
  /** The size it is drawn at: a small card that got a wide gap is drawn medium. */
  size: Size;
}
export interface Grid {
  cols: number;
  colW: number;
  rowH: number;
  cards: CardRect[];
  /** Of everything, padding included. */
  height: number;
}

export interface GridInput {
  items: readonly PackItem[];
  panelW: number;
  /** Room for cards, px. */
  viewH: number;
  /** Let cards grow into the gaps. Off while editing: then a card shows the
   * size it really has. */
  fill: boolean;
  /** Keep this row height rather than share out the room anew. */
  rowH?: number;
}

export function gridOf({ items, panelW, viewH, fill, rowH: held }: GridInput): Grid {
  const cols = columnsFor(panelW);
  const inner = panelW - 2 * PAD;
  const colW = (inner - GAP * (cols - 1)) / cols;
  const { cells, rows } = pack(items, cols);
  const span = cells.map((c) => ({ ...c }));
  if (fill) grow(span, cols, rows);
  const share = Math.floor((viewH - PAD_TOP - PAD_BOTTOM - GAP * (rows - 1)) / Math.max(1, rows));
  const rowH = held ?? clamp(share, ROW_MIN, ROW_MAX);
  const left = (c: number): number => PAD + Math.round(c * (colW + GAP));
  const cards = span.map((c, i): CardRect => {
    const x = left(c.col);
    const { id, size } = items[i]!;
    return {
      id,
      x,
      y: PAD_TOP + c.row * (rowH + GAP),
      w: left(c.col + c.w) - GAP - x,
      h: c.h * (rowH + GAP) - GAP,
      size: size === "S" && c.w > 1 ? (c.h > 1 ? "L" : "M") : size,
    };
  });
  return { cols, colW, rowH, cards, height: rows ? PAD_TOP + rows * (rowH + GAP) - GAP + PAD_BOTTOM : 0 };
}

/** Gaps go to the neighbour on the left, else to the one above, but only where
 * its whole side is free. */
function grow(cells: { col: number; row: number; w: number; h: number }[], cols: number, rows: number): void {
  const at = new Map<number, (typeof cells)[number]>();
  const key = (r: number, c: number): number => r * cols + c;
  const fill = (cell: (typeof cells)[number]): void => {
    for (let r = cell.row; r < cell.row + cell.h; r++)
      for (let c = cell.col; c < cell.col + cell.w; c++) at.set(key(r, c), cell);
  };
  cells.forEach(fill);
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      if (at.has(key(r, c))) continue;
      const l = c > 0 ? at.get(key(r, c - 1)) : undefined;
      const u = r > 0 ? at.get(key(r - 1, c)) : undefined;
      const free = (n: number, f: (k: number) => number): boolean =>
        Array.from({ length: n }, (_, k) => k).every((k) => !at.has(f(k)));
      if (l && l.row === r && r + l.h <= rows && free(l.h, (k) => key(r + k, c))) {
        l.w++;
        fill(l);
      } else if (u && u.col === c && c + u.w <= cols && free(u.w, (k) => key(r, c + k))) {
        u.h++;
        fill(u);
      }
    }
}

/** How much nearer another place must be before the others make room, in
 * cells: a hand resting on a border must not make them hop to and fro. */
const STICKY = 0.18;

/** `orderFor`, holding on to the present order while the gain is small. The
 * point is the card's centre in page px. */
export function nextOrder(items: readonly PackItem[], id: string, cx: number, cy: number, g: Grid): readonly PackItem[] {
  const col = (cx - PAD + GAP / 2) / (g.colW + GAP);
  const row = (cy - PAD_TOP + GAP / 2) / (g.rowH + GAP);
  const next = orderFor(items, id, col, row, g.cols);
  if (next.every((x, i) => x.id === items[i]!.id)) return items;
  const off = (list: readonly PackItem[]): number => {
    const c = pack(list, g.cols).cells[list.findIndex((x) => x.id === id)]!;
    return Math.hypot(c.col + c.w / 2 - col, c.row + c.h / 2 - row);
  };
  return off(next) + STICKY < off(items) ? next : items;
}

/** What a moved item lands in front of; null = last. */
export function beforeOf(ids: readonly string[], id: string): string | null {
  return ids[ids.indexOf(id) + 1] ?? null;
}

/** The same for "one earlier" (-1) and "one later" (1); undefined at the end. */
export function stepBefore(ids: readonly string[], id: string, dir: -1 | 1): string | null | undefined {
  const i = ids.indexOf(id);
  const to = i + dir;
  if (i < 0 || to < 0 || to >= ids.length) return undefined;
  return dir < 0 ? ids[to]! : (ids[to + 1] ?? null);
}

/** An index in a row for something dragged so its centre is at `cx`. `boxes`
 * are the places at the start, `from` its own. */
export function rowIndex(boxes: readonly { x: number; w: number }[], from: number, cx: number): number {
  let to = from;
  // Past the middle of a neighbour: that neighbour makes room.
  for (let i = from + 1; i < boxes.length && cx > boxes[i]!.x + boxes[i]!.w / 2; i++) to = i;
  for (let i = from - 1; i >= 0 && cx < boxes[i]!.x + boxes[i]!.w / 2; i--) to = i;
  return to;
}

/* ---- the row ---- */

/** Spare room is shared out up to this much a value; more would only pull the
 * numbers apart on a wide screen. */
const SPARE_MAX = 36;

/** How many values fit, dropping from the end of the user's order, and how much
 * each may be wider than it needs. `moreW` is the "3 more" button. */
export function fitStrip(widths: readonly number[], room: number, moreW: number): { shown: number; spare: number } {
  const sum = (n: number): number => widths.slice(0, n).reduce((a, b) => a + b, 0);
  let shown = widths.length;
  if (sum(shown) > room) while (shown > 1 && sum(shown) > room - moreW) shown--;
  const left = room - sum(shown) - (shown < widths.length ? moreW : 0);
  return { shown, spare: shown ? clamp(Math.floor(left / shown), 0, SPARE_MAX) : 0 };
}

/* ---- cards over the row ---- */

export const TIP_W = 300;
export const TIP_H = 176;

export const tipsThatFit = (freeW: number): number => Math.max(1, Math.floor((freeW - 8) / (TIP_W + GAP)));

/** Left edges for cards that each want to be centred on `wants`, side by side
 * in `freeW` without covering each other. Same order as `wants`. */
export function placeTips(wants: readonly number[], freeW: number): number[] {
  const order = wants.map((_, i) => i).sort((a, b) => wants[a]! - wants[b]! || a - b);
  const xs = order.map((i) => Math.max(GAP, wants[i]! - TIP_W / 2));
  for (let i = 1; i < xs.length; i++) xs[i] = Math.max(xs[i]!, xs[i - 1]! + TIP_W + GAP);
  let limit = freeW - GAP;
  for (let i = xs.length - 1; i >= 0; i--) {
    xs[i] = Math.max(GAP, Math.min(xs[i]!, limit - TIP_W));
    limit = xs[i]! - GAP;
  }
  const out: number[] = [];
  order.forEach((i, k) => (out[i] = Math.round(xs[k]!)));
  return out;
}

export type Dir = "left" | "right" | "up" | "down";

/** Where an arrow key puts a card: along the order, or to the row above or
 * below. Undefined when it is already at that end. */
export function arrowOrder(items: readonly PackItem[], id: string, dir: Dir, g: Grid): readonly PackItem[] | undefined {
  const i = items.findIndex((x) => x.id === id);
  if (i < 0) return undefined;
  if (dir === "up" || dir === "down") {
    const c = pack(items, g.cols).cells[i]!;
    const rows = dir === "up" ? [-1, -2] : [1, 2];
    // One row away may still be nearest to where it is, for a tall card.
    for (const by of rows) {
      const next = orderFor(items, id, c.col + c.w / 2, c.row + c.h / 2 + by, g.cols);
      if (next.some((x, k) => x.id !== items[k]!.id)) return next;
    }
    return undefined;
  }
  const to = i + (dir === "left" ? -1 : 1);
  if (to < 0 || to >= items.length) return undefined;
  const next = items.filter((x) => x.id !== id);
  next.splice(to, 0, items[i]!);
  return next;
}
