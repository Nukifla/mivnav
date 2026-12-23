// Where everything of the touch dashboard goes, and what a let-go finger
// means. Pure: px in, px out, no DOM.

import { SHELF_MAX, type Size } from "../config";
import { barWidth, TAB } from "../nav/layout";
import type { SpringSpec } from "../motion/spring";
import { barHeight, barSlots, HOME, lowOf } from "./bar";

export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}
export const NO_INSETS: Insets = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TouchLayout {
  /** The shelf lies along the bottom; otherwise along the right edge. */
  phone: boolean;
  /** Room between cards. */
  gap: number;
  /** How much of the pane the closed shelf takes from its edge. */
  shelf: number;
  /** The same tucked away to a tab (phone), and `open` there: see ./bar.ts. */
  tab: number;
  low: number;
  /** The whole panel, where it is when open. */
  panel: Box;
  /** How far the panel travels from closed to open. */
  span: number;
  /** One value on the shelf, and where each sits inside the panel. */
  slot: { w: number; h: number };
  slots: { x: number; y: number; w?: number; h?: number }[];
  /** The grid of a page. */
  cols: number;
  cw: number;
  ch: number;
  padX: number;
  padTop: number;
  padBottom: number;
  head: { top: number; h: number };
}

const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v));

/** The least a value on the shelf needs to stay readable and easy to hit. */
const SLOT_MIN = 60;
const GAP = 10;

/** A phone held sideways has no height to give, so it gets the side shelf. */
export const isPhoneShape = (w: number, h: number): boolean => w <= 767 && !(w > h && h < 500);

/** A phone's shelf is a single row: this many still read at a glance. */
export const PHONE_SHELF_MAX = 5;
export const shelfMax = (w: number, h: number): number => (isPhoneShape(w, h) ? PHONE_SHELF_MAX : SHELF_MAX);

export function touchLayout(size: { w: number; h: number }, shelfCount: number, safe: Insets = NO_INSETS): TouchLayout {
  const { w: W, h: H } = size;
  const n = Math.min(shelfMax(W, H), Math.max(0, Math.floor(shelfCount)));
  if (isPhoneShape(W, H)) {
    // The route bar's width and place (nav/layout.ts), so the two are twins.
    const w = Math.min(barWidth(W - safe.left - safe.right, false, true), W);
    const home = Math.max(HOME, safe.bottom);
    const shelf = barHeight(n) + home;
    const top = Math.min(74 + safe.top, Math.max(0, H - shelf - 1));
    const span = H - top - shelf;
    const slots = barSlots(n, w);
    const cols = 2;
    const padX = 12;
    return {
      phone: true,
      gap: GAP,
      shelf,
      tab: n ? TAB + home : shelf,
      low: n ? lowOf(shelf, TAB + home, span) : 0,
      panel: { x: safe.left + Math.round((W - safe.left - safe.right - w) / 2), y: top, w, h: H - top },
      span,
      slot: { w: Math.min(w, ...slots.map((s) => s.w)), h: 44 },
      slots,
      cols,
      cw: (w - padX * 2 - GAP * (cols - 1)) / cols,
      ch: 114,
      padX,
      padTop: 70,
      padBottom: 12 + safe.bottom,
      head: { top: 13, h: 52 },
    };
  }
  const y0 = 44 + safe.top;
  const room = Math.max(SLOT_MIN, H - y0 - 62 - safe.bottom);
  // On a very low screen seven values do not fit under each other.
  const cols = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(room / SLOT_MIN))));
  const rows = Math.max(1, Math.ceil(n / cols));
  const slot = { w: cols === 1 ? 88 : 80, h: Math.min(124, room / rows) };
  const shelf = cols * slot.w + safe.right;
  const dw = Math.max(shelf + 200, Math.min(536, W - 320) + safe.right);
  const padX = 16;
  const inner = dw - padX * 2 - safe.right;
  const gridCols = inner > 388 ? 3 : 2;
  const padTop = 72 + safe.top;
  return {
    phone: false,
    gap: GAP,
    shelf,
    tab: shelf,
    low: 0,
    panel: { x: W - dw, y: 0, w: dw, h: H },
    span: dw - shelf,
    slot,
    slots: Array.from({ length: n }, (_, i) => ({ x: Math.floor(i / rows) * slot.w, y: y0 + (i % rows) * slot.h })),
    cols: gridCols,
    cw: (inner - GAP * (gridCols - 1)) / gridCols,
    ch: clamp((H - padTop - 16 - GAP * 4) / 5, 112, 134),
    padX,
    padTop,
    padBottom: 16 + safe.bottom,
    head: { top: safe.top, h: 64 },
  };
}

/** What the dashboard hides of the chart at rest, for `setCover`. */
export function touchCover(l: TouchLayout, open: boolean, tucked = false): { right: number } | { bottom: number } {
  return l.phone ? { bottom: open ? l.panel.h : tucked ? l.tab : l.shelf } : { right: open ? l.panel.w : l.shelf };
}

/** A card's size in px. */
export function sizePx(l: Pick<TouchLayout, "cw" | "ch" | "gap">, size: Size): { w: number; h: number } {
  const wide = l.cw * 2 + l.gap;
  return { w: size === "S" ? l.cw : wide, h: size === "L" ? l.ch * 2 + l.gap : l.ch };
}

/** A pulled-out card's height; the ones with controls need more. */
export const pullH = (controls: boolean): number => (controls ? 246 : 218);
/** Its most width beside a side shelf. */
export const PULL_W = 330;

/** The same card opened from a page: over the card it came from (`from`, px in
 * the panel), as far as the page's edges allow. */
export function bigBox(l: TouchLayout, from: Box, controls: boolean): Box {
  const h = pullH(controls);
  const right = l.phone ? l.panel.w - 10 : l.padX + l.cols * (l.cw + l.gap) - l.gap;
  const left = l.phone ? 10 : l.padX;
  const w = l.phone ? right - left : Math.min(PULL_W, right - left);
  return {
    x: clamp(from.x + (from.w - w) / 2, left, right - w),
    y: clamp(from.y + (from.h - h) / 2, l.padTop, Math.max(l.padTop, l.panel.h - l.padBottom - h)),
    w,
    h,
  };
}

/** Where a cell of the grid lies, px inside the page. */
export const cellXY = (l: TouchLayout, c: { col: number; row: number }): { x: number; y: number } => ({
  x: l.padX + c.col * (l.cw + l.gap),
  y: l.padTop + c.row * (l.ch + l.gap),
});

/** The middle of a box, counted in cells the way `orderFor` wants it. */
export const inCells = (l: TouchLayout, b: Box): { cx: number; cy: number } => ({
  cx: (b.x + b.w / 2 + l.gap / 2 - l.padX) / (l.cw + l.gap),
  cy: (b.y + b.h / 2 + l.gap / 2 - l.padTop) / (l.ch + l.gap),
});

/* ---- what a let-go finger means ---- */

/** Pulled past an end the thing still follows, but reluctantly. */
export const rubber = (t: number): number => (t > 1 ? 1 + (t - 1) * 0.2 : t < 0 ? t * 0.12 : t);

/** Dashboard let go at `p` with speed `v` (per second), having started at
 * `from`: does it end open? */
export const landsOpen = (p: number, v: number, from: number): boolean => p + v * 0.16 > (from > 0.5 ? 0.7 : 0.33);

/** The same for a card pulled off the shelf. */
export const pullLandsOpen = (t: number, v: number, wasOut: boolean): boolean => t + v * 0.15 > (wasOut ? 0.7 : 0.36);

/** A finger this fast when it lets go is a flick, px/s, however short its way. */
const FLICK_SPEED = 250;
/** But a touch that hardly moved is not, px. */
const FLICK_TRAVEL = 8;
/** Let go slowly, the page turns from this share of its width. */
const PAGE_SHARE = 0.4;

export interface PageSwipe {
  /** Where the pages are, in pages. */
  x: number;
  /** The page shown, or on its way in, when the finger came down. */
  from: number;
  /** The finger's own way and speed towards the next page, px and px/s. */
  travel: number;
  speed: number;
  /** The last page. */
  max: number;
}

/** The page a swipe ends on: a neighbour of `from` at most. A flick counts from
 * where the pages were heading, so quick ones in a row each turn a page. */
export function landsOnPage(s: PageSwipe): number {
  const off = s.x - s.from;
  let by = Math.abs(off) > PAGE_SHARE ? Math.sign(off) : 0;
  if (Math.abs(s.speed) > FLICK_SPEED && Math.abs(s.travel) > FLICK_TRAVEL)
    // Flicked back the way it came: the turn is called off.
    by = Math.sign(s.speed) === Math.sign(s.travel) ? Math.sign(s.speed) : 0;
  return clamp(s.from + by, 0, s.max);
}

/** The spring that takes the pages over from the finger without a change of
 * speed: the harder the throw the stiffer, so it never shoots past the page.
 * `way` in pages, `v` in pages per second. */
export function pageSpring(way: number, v: number): { velocity: number; spring: SpringSpec } {
  const need = way !== 0 && v / way > 0 ? v / way : 0;
  const w = clamp(need, 16, 34);
  return { velocity: need > w ? w * way : v, spring: { stiffness: w * w, damping: 2 * w } };
}

/** Pulled past the first or last page they follow less and less, in pages. */
const PULL = 0.55;
export function pageRubber(v: number, max: number): number {
  const give = (d: number): number => (PULL * d) / (1 + PULL * d);
  return v < 0 ? -give(-v) : v > max ? max + give(v - max) : v;
}
/** Where the finger would have to be for that, to take hold without a jump. */
export function pageUnrubber(x: number, max: number): number {
  const back = (g: number): number => g / (PULL * (1 - Math.min(g, 0.95)));
  return x < 0 ? -back(-x) : x > max ? max + back(x - max) : x;
}

/** The place on the shelf nearest to a value held with its middle at (x, y).
 * A phone's rows are low and wide, so there a step up counts double. */
export function slotAt(l: Pick<TouchLayout, "slot" | "slots"> & { phone?: boolean }, x: number, y: number): number {
  let best = 0;
  let d = Infinity;
  l.slots.forEach((s, i) => {
    const e = Math.hypot(s.x + (s.w ?? l.slot.w) / 2 - x, (s.y + (s.h ?? l.slot.h) / 2 - y) * (l.phone ? 2 : 1));
    if (e < d) {
      d = e;
      best = i;
    }
  });
  return best;
}

/** `list` with `id` taken out and put back at `at`. */
export function placed(list: readonly string[], id: string, at: number): string[] {
  const rest = list.filter((x) => x !== id);
  rest.splice(clamp(at, 0, rest.length), 0, id);
  return rest;
}

/** What `id` stands in front of, for the config writers. */
export const before = (list: readonly string[], id: string): string | null => list[list.indexOf(id) + 1] ?? null;

/** Scroll speed (px/s) for a card held near the top or bottom of its page. */
export function edgeScroll(y: number, top: number, bottom: number): number {
  const zone = 56;
  if (y < top + zone) return -Math.min(1, (top + zone - y) / zone) * 620;
  if (y > bottom - zone) return Math.min(1, (y - bottom + zone) / zone) * 620;
  return 0;
}

/**
 * Cards pulled off a side shelf: one column in shelf order, each as near its
 * own value (`mid`) as the others allow, between `top` and `bottom`.
 */
export function stackBeside(cards: readonly { mid: number; h: number }[], top: number, bottom: number, gap = 8): number[] {
  const y = cards.map((c) => clamp(c.mid - c.h / 2, top, Math.max(top, bottom - c.h)));
  for (let i = 1; i < y.length; i++) y[i] = Math.max(y[i]!, y[i - 1]! + cards[i - 1]!.h + gap);
  let limit = bottom;
  for (let i = y.length - 1; i >= 0; i--) {
    y[i] = Math.min(y[i]!, limit - cards[i]!.h);
    limit = y[i]! - gap;
  }
  return y;
}

/** The same above a bottom shelf: the last one lowest. */
export function stackAbove(heights: readonly number[], bottom: number, gap = 8): number[] {
  const out: number[] = [];
  let y = bottom;
  for (let i = heights.length - 1; i >= 0; i--) {
    y -= heights[i]!;
    out[i] = y;
    y -= gap;
  }
  return out;
}

/** Where cards and the menu may begin: below the bar at the top. The bar opened
 * to its full height goes over them instead. */
export const clearTop = (topUsed: number): number => 10 + Math.min(150, Math.max(0, topUsed));

/** How many pulled-out cards there is room for in a height of `H`. */
export const pullLimit = (l: TouchLayout, H: number): number => (l.phone ? 2 : Math.max(1, Math.floor((H - 12) / 228)));
