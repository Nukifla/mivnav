// Where everything in the route's bar sits when it is open, and what it shares
// with its twin at the bottom edge. How it gets there is bars/layout.ts. No DOM.

/* What the bar shares with its twin at the bottom edge, a phone's shelf
   (touch/bar.ts). Change it here and both follow. */
/** Height and width of the tab. */
export const TAB = 38;
export const TAB_W = 180;
/** Size of a number in the tab, px. */
export const TAB_FS = 18;
/** The unit after a big number, em of the number, and the gap before it, em of
 * the unit. The same in the tab, so it shrinks with its number. */
export const UNIT_EM = 0.48;
export const UNIT_GAP = 0.14;
/** Left edge of the tab's two numbers. */
export const TAB_X = [38, 110] as const;
/** The least finger travel between tab and small. */
export const MORPH = 56;
export const ROUND = 18;
/** The small bar on a phone: with one row and with two, and the line between. */
export const ROW_H = 62;
export const ROWS_H = 104;
export const RULE_Y = 60;
/** Kept free of the bar under it, so the chart is never shut out. */
const KEEP_CLEAR = 96;
/** Between two rows of buttons, as in nav.css. */
const BUTTON_GAP = 7;

export interface Geo {
  w: number;
  pc: boolean;
  /** Two rows (phone). */
  two: boolean;
  narrow: boolean;
  /** Height of the small bar. */
  head: number;
  /** Height of the full part under it. */
  full: number;
  row: number;
  button: number;
  /** Height of all the buttons, in one row or two. */
  buttons: number;
  cy: number;
  /** The arrow's box: left, width, height. */
  px: number;
  pw: number;
  ph: number;
  /** Distance: left, font size. */
  dx: number;
  fs: number;
  /** Name: left, width. */
  nx: number;
  nw: number;
  /** Time left and arrival: left, left, top, font size. */
  tx: number;
  ex: number;
  ty: number;
  vf: number;
}

export const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

export function barWidth(avail: number, pc: boolean, phone: boolean): number {
  const w = pc || !phone ? Math.min(pc ? 680 : 640, avail - 24) : avail - 16;
  return Math.max(280, Math.floor(w / 2) * 2);
}

export type Content = { kind: "route"; rows: number } | { kind: "anchor" };

export function layout(o: { avail: number; height: number; pc: boolean; phone: boolean; content: Content }): Geo {
  const { pc } = o;
  const w = barWidth(o.avail, pc, o.phone);
  const two = w < 540;
  const narrow = w < 335;
  const head = two ? (pc ? 86 : ROWS_H) : pc ? 48 : ROW_H;
  const row = pc ? 27 : 44;
  const button = pc ? 32 : 56;
  const buttons = two && o.content.kind === "anchor" ? 2 * button + BUTTON_GAP : button;
  const body = o.content.kind === "anchor" ? (two ? 132 : 128) : Math.max(1, o.content.rows) * row;
  const need = (two ? 90 + body : Math.max(pc ? 116 : 128, body) + 14) + buttons + (pc ? 20 : 34);
  const room = o.height - head - KEEP_CLEAR;
  const full = Math.max(buttons + 90, Math.min(need, Math.floor(room)));
  const cy = two ? (pc ? 27 : 33) : (head + 6) / 2;
  const px = pc ? 8 : 10;
  const pw = pc ? 78 : narrow ? 79 : two ? 84 : 92;
  const ph = pc ? 30 : 40;
  const dx = px + pw + (narrow ? 8 : 12);
  const fs = pc ? 25 : narrow ? 27 : two ? 32 : 31;
  const nx = Math.round(narrow ? dx + 88 : two ? Math.max(dx + 104, w * 0.6) : dx + (pc ? 100 : w < 560 ? 104 : 122));
  const ex = two ? nx : w - (pc ? 36 : 14) - (pc ? 54 : 62);
  const tx = two ? px + 4 : ex - (pc ? 78 : 90);
  return {
    w, pc, two, narrow, head, full, row, button, buttons, cy, px, pw, ph, dx, fs, nx, ex, tx,
    nw: two ? w - nx - 8 : tx - 20 - nx,
    ty: two ? (pc ? 57 : 69) : cy - (pc ? 18 : 20),
    vf: pc ? 18 : 21,
  };
}

/** Px per second. From here on a throw goes at least one stage its own way,
 * however short it was. */
export const FLICK = 350;
/** Where a pull let go at `v` with speed `vy` ends, of these rising `stops`:
 * the one nearest to `heading`, the place that speed carries it to. */
export function landAt(stops: readonly number[], v: number, vy: number, heading: number): number {
  const all = stops.map((_, i) => i);
  const near = all.reduce((a, b) => (Math.abs(stops[b]! - heading) < Math.abs(stops[a]! - heading) ? b : a));
  if (vy > FLICK) return all.find((i) => i >= near && stops[i]! > v) ?? all.length - 1;
  if (vy < -FLICK) return all.reverse().find((i) => i <= near && stops[i]! < v) ?? 0;
  return near;
}
/* How the parts come and go, over 0 tab … 1 small. */
/** What only the bigger bar has. */
export const showMore = (a: number): number => smooth(0.4, 0.95, a);
/** What only the tab has. */
export const showLess = (a: number): number => 1 - smooth(0.2, 0.7, a);
export const showGrip = (a: number): number => smooth(0.6, 1, a);
