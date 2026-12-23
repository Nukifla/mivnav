// Where everything in the bar sits, and where it goes when the bar is pulled.
// One number drives it all: `v`, the finger's own scale in px. No DOM.
//
//   GONE … TAB … small … small + full
//
// Between tab and small the bar grows mostly sideways and only a little down
// (24 px on a tablet). Following the edge there would make a finger's twitch
// throw it open, so that stretch takes at least MORPH px of finger. From small
// on, the lower edge follows the finger exactly.

import type { Stage } from "./types";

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
/** Above the top edge, its shadow too. */
export const GONE = -36;
/** Spare plate above the screen, for pulling further than there is content. */
const SPARE = 160;
/** Kept free of the bar under it, so the chart is never shut out. */
const KEEP_CLEAR = 96;

export interface Geo {
  w: number;
  pc: boolean;
  /** Two rows (phone). */
  two: boolean;
  narrow: boolean;
  /** Height of the small bar. */
  head: number;
  /** `v` at small. */
  small: number;
  /** Height of the full part under it. */
  full: number;
  /** Height of the plate that slides. */
  plate: number;
  /** Screen above the bar's own top: the camera or the clock. */
  over: number;
  row: number;
  button: number;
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
  /** Left edge of the tab inside the bar. */
  k0: number;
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

export function layout(o: { avail: number; height: number; pc: boolean; phone: boolean; content: Content; reserve?: number; over?: number }): Geo {
  const { pc, over = 0 } = o;
  const w = barWidth(o.avail, pc, o.phone);
  const two = w < 540;
  const narrow = w < 335;
  const head = two ? (pc ? 86 : ROWS_H) : pc ? 48 : ROW_H;
  const small = Math.max(TAB + MORPH, head);
  const row = pc ? 27 : 44;
  const button = pc ? 32 : 56;
  const body = o.content.kind === "anchor" ? (two ? 132 : 128) : Math.max(1, o.content.rows) * row;
  const need = (two ? 90 + body : Math.max(pc ? 116 : 128, body) + 14) + button + (pc ? 20 : 34);
  const room = o.height - head - KEEP_CLEAR - (o.reserve ?? 0);
  const full = Math.max(button + 90, Math.min(need, Math.floor(room)));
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
    w, pc, two, narrow, head, small, full, row, button, cy, px, pw, ph, dx, fs, nx, ex, tx,
    plate: head + full + SPARE + over,
    over,
    nw: two ? w - nx - 8 : tx - 20 - nx,
    ty: two ? (pc ? 57 : 69) : cy - (pc ? 18 : 20),
    vf: pc ? 18 : 21,
    k0: (w - TAB_W) / 2,
  };
}

export const stopOf = (g: Geo, s: Stage): number => (s === 0 ? TAB : s === 1 ? g.small : g.small + g.full);

/** 0 tab … 1 small. */
export const grown = (g: Geo, v: number): number => clamp((v - TAB) / (g.small - TAB), 0, 1);

/** The bar's lower edge, px from the top. */
export function edgeAt(g: Geo, v: number): number {
  if (v <= TAB) return v;
  return v <= g.small ? lerp(TAB, g.head, grown(g, v)) : g.head + v - g.small;
}

/** A finger past either end meets resistance. */
export function pulled(g: Geo, v: number, most: Stage): number {
  const end = stopOf(g, most);
  if (v > end) return end + Math.min((v - end) * 0.2, SPARE - 40);
  return v < TAB ? TAB + (v - TAB) * 0.25 : v;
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
export const landing = (g: Geo, v: number, vy: number, heading: number, most: Stage): Stage =>
  landAt(([0, 1, 2] as const).filter((s) => s <= most).map((s) => stopOf(g, s)), v, vy, heading) as Stage;

/* How the parts come and go, over 0 tab … 1 small. */
/** What only the bigger bar has. */
export const showMore = (a: number): number => smooth(0.4, 0.95, a);
/** What only the tab has. */
export const showLess = (a: number): number => 1 - smooth(0.2, 0.7, a);
export const showGrip = (a: number): number => smooth(0.6, 1, a);

/** Where the plate's lower edge is. On its way out it also clears the camera area. */
const plateEdge = (g: Geo, v: number): number => edgeAt(g, v) - g.over * clamp((TAB - v) / TAB, 0, 1);

const n = (x: number) => String(Math.round(x * 1000) / 1000);
const move = (x: number, y: number, more = "") => `translate3d(${n(x)}px,${n(y)}px,0)${more}`;

/** Style for each moving piece. `L`, `R` and `body` are nested: L cuts the left
 * side, R inside it the right, and the body moves back so nothing in it seems
 * to move. */
export const pose = {
  L: (g: Geo, v: number) => ({ transform: move(g.k0 * (1 - grown(g, v)), plateEdge(g, v) - g.plate) }),
  R: (g: Geo, v: number) => ({ transform: move(-2 * g.k0 * (1 - grown(g, v)), 0) }),
  body: (g: Geo, v: number) => ({
    transform: move(g.k0 * (1 - grown(g, v)), g.plate - edgeAt(g, v) + Math.min(0, v - TAB)),
  }),
  shadeL: (g: Geo, v: number) => ({ transform: move(g.k0 * (1 - grown(g, v)), plateEdge(g, v) - g.plate) }),
  shadeR: (g: Geo, v: number) => ({ transform: move(-g.k0 * (1 - grown(g, v)), plateEdge(g, v) - g.plate) }),
  edge: (g: Geo, v: number) => ({ transform: move(0, edgeAt(g, v)) }),
  /** The arrow's box, 24 × 20 in the tab. `box` moves, `cut` shortens it. */
  box: (g: Geo, v: number) => {
    const a = grown(g, v);
    return { transform: move(lerp(g.k0 + 8, g.px, a), lerp(12, g.cy - g.ph / 2, a), ` scale(${n(lerp(20 / g.ph, 1, a))})`) };
  },
  cut: (g: Geo, v: number) => ({ transform: move(-(g.pw - (24 * g.ph) / 20) * (1 - grown(g, v)), 0) }),
  icon: (g: Geo, v: number) => {
    const a = grown(g, v);
    const tab = (0.6 * g.ph) / 20;
    const s = lerp(tab, g.pc ? 0.8 : 1, a);
    const back = (g.pw - (24 * g.ph) / 20) * (1 - a);
    return { transform: move(back + lerp((2 * g.ph) / 20, 5, a), (g.ph - 32 * s) / 2, ` scale(${n(s)})`) };
  },
  distance: (g: Geo, v: number) => {
    const a = grown(g, v);
    return { transform: move(lerp(g.k0 + TAB_X[0], g.dx, a), lerp(13, g.cy - g.fs / 2, a), ` scale(${n(lerp(TAB_FS / g.fs, 1, a))})`) };
  },
  /** `shift`: room for a word before it in the tab. */
  time: (g: Geo, v: number, shift: number) => {
    const a = grown(g, v);
    return { transform: move(lerp(g.k0 + TAB_X[1] + shift, g.tx, a), lerp(13, g.ty, a), ` scale(${n(lerp(15.5 / g.vf, 1, a))})`) };
  },
  more: (g: Geo, v: number) => ({ opacity: showMore(grown(g, v)) }),
  less: (g: Geo, v: number) => ({ opacity: showLess(grown(g, v)) }),
  /** Rides on the button at the edge. */
  grip: (g: Geo, v: number) => ({ opacity: showGrip(grown(g, v)) }),
  line: (_g: Geo, v: number) => ({ opacity: clamp((v - GONE) / (TAB - GONE), 0, 1) }),
};
