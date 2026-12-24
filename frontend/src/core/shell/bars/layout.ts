// Where the bars at the top stand, all of them together: at most one is open,
// the others are tabs. On a phone the open one has the full width and goes
// around the tabs; with more room the tabs stand beside it. No DOM.
//
// A `Pose` is one bar as plain numbers, so any two can be mixed (./path.ts).

import { barWidth, clamp, layout, ROWS_H, TAB, TAB_FS, TAB_W, TAB_X, UNIT_EM, UNIT_GAP, type Geo } from "../nav/layout";
import type { Stage } from "../nav/types";
import { emWidth, fitNumber, TIGHT, wrap } from "../values/fit";

/** What a bar says, as far as places depend on it. */
export interface NavText {
  kind: "route" | "anchor";
  rows: number;
  value: string;
  unit: string;
  /** "of " stands before the second number in the tab. */
  pre: boolean;
}
export interface AlarmText {
  kind: "alarm";
  title: string;
  /** Null: no numbers of its own, only words. */
  big: { v: string; u: string } | null;
  value: { v: string; u: string } | null;
  detail: string;
  /** It waits for an answer. */
  asks: boolean;
  /** It has buttons of its own, once answered. */
  acts?: boolean;
  /** There is more to see than one glance. */
  more: boolean;
}
export interface BarIn {
  key: string;
  text: NavText | AlarmText;
}

export interface Pose {
  x: number;
  w: number;
  /** Cut from the top corners of an open bar, for the tabs it goes around. */
  nl: number;
  nr: number;
  /** Lower edge. */
  h: number;
  /** Moved as a whole: coming, leaving, pushed. */
  y: number;
  /** 0 tab … 1 open, 0 … 1 with everything. */
  g: number;
  full: number;
  /** Its wide lower part may show (phone). */
  wr: number;
  /** The route on a phone: the second row has the name too. */
  row: number;
  /** Sign: place, size. */
  ix: number;
  iy: number;
  iw: number;
  ih: number;
  /** The number that matters: place, size, there at all. */
  nx: number;
  ny: number;
  ns: number;
  no: number;
  /** The second one. */
  tx: number;
  ty: number;
  ts: number;
  to: number;
  /** Name, and the last number of the row. */
  ax: number;
  ay: number;
  ex: number;
  ey: number;
  /** Buttons that ride on the lower edge: top, there at all. */
  by: number;
  bo: number;
}

/** What only changes with the target, never on the way. */
export interface Fixed {
  level: 1 | 2 | 3 | 4;
  /** Width of the open bar, and of what its name may take. */
  w: number;
  name: number;
  /** Top of the detail, and its height. */
  dy: number;
  /** The words of an alarm without numbers: they start here. */
  words: number;
  geo: Geo | null;
}
export interface Scene {
  open: string | null;
  size: Stage;
  pose: Readonly<Record<string, Pose>>;
  fixed: Readonly<Record<string, Fixed>>;
}

export interface Room {
  left: number;
  width: number;
  height: number;
  /** Screen above the bars' own top: the camera or the clock. */
  over: number;
  pc: boolean;
  phone: boolean;
}

/** Between tabs, and between them and the screen's side. */
export const GAP = 6;
/** The open bar's lower part starts here, below the tabs. */
export const NECK = TAB + GAP;
const ALARM_W = 460;
const ICON_W = 44;
const LEAST_W = 26;
/** Alarm: number, second number, words. */
const BIG = 42;
const SECOND = 25;
const WORD = 15;
const LINE = 20;
/** Its detail. */
const MORE_H = { wrap: 170, beside: 112 };

/** Under this the open bar goes around the tabs. */
export const wraps = (r: Room): boolean => barWidth(r.width, r.pc, r.phone) < 540;
export const buttonH = (pc: boolean): number => (pc ? 34 : 56);

/** How much a tab says: 3 two numbers, 2 one, 1 only its sign. */
export function tabLevel(room: number): { level: 1 | 2 | 3; w: number } {
  const px = Math.floor(room);
  if (px >= 170) return { level: 3, w: Math.min(TAB_W, px) };
  if (px >= 88) return { level: 2, w: Math.min(104, px) };
  return { level: 1, w: clamp(px, LEAST_W, ICON_W) };
}

const numEm = (t: { v: string; u: string }): number => emWidth(t.v, 600, TIGHT) + (t.u ? (UNIT_GAP + emWidth(t.u, 500)) * UNIT_EM : 0);
const UNIT = { em: UNIT_EM, gapEm: UNIT_EM * UNIT_GAP };
/** Some systems' fonts run wider than the one the widths are from. */
const nameEm = (s: string): number => emWidth(s, 600, -0.015) * 1.06;
export const NAME_FS = { wrap: 16, beside: 19 };

function tab(b: BarIn, t: { level: 1 | 2 | 3; w: number }, x: number, many: boolean): Pose {
  const nav = b.text.kind !== "alarm";
  const { level, w } = t;
  const iw = nav ? 24 : 22;
  const tight = level === 2 && w < 96;
  const nx = tight ? 33 : TAB_X[0];
  const room = level === 3 ? TAB_X[1] - nx - 4 : w - nx - 6;
  const big = b.text.kind === "alarm" ? b.text.big : { v: b.text.value, u: b.text.unit };
  const ns = big ? fitNumber(big.v, big.u, room, tight ? 16.5 : TAB_FS, UNIT) : TAB_FS;
  const pre = b.text.kind !== "alarm" && b.text.pre ? 18 : 0;
  return {
    x, w, nl: 0, nr: 0, h: TAB, y: 0, g: 0, full: 0, wr: many ? 1 : 0, row: 0,
    ix: level === 1 ? (w - iw) / 2 : tight ? 6 : 8,
    iy: nav ? 9 : 8,
    iw, ih: nav ? 20 : 22,
    nx, ny: 13 + (TAB_FS - ns) * 0.6, ns, no: level > 1 && big ? 1 : 0,
    tx: TAB_X[1] + pre, ty: 13, ts: 15.5, to: level === 3 ? 1 : 0,
    ax: nx, ay: 10, ex: w, ey: 13, by: TAB + 8, bo: 0,
  };
}

interface Place {
  x: number;
  w: number;
  nl: number;
  nr: number;
  size: 1 | 2;
  round: boolean;
}

function openNav(t: NavText, p: Place, r: Room): { pose: Pose; fixed: Fixed } {
  const { round, w } = p;
  // `layout` takes its margins off again.
  const g = layout({ avail: w + (r.phone && !r.pc ? 16 : 24), height: r.height, pc: r.pc, phone: r.phone, content: t.kind === "anchor" ? { kind: "anchor" } : { kind: "route", rows: t.rows } });
  const beside = round && p.nl + p.nr > 0;
  const head = round ? ROWS_H : g.head;
  const base = { x: p.x, w, nl: p.nl, nr: p.nr, h: head + (p.size === 2 ? g.full : 0), y: 0, g: 1, full: p.size - 1, wr: round ? 1 : 0, no: 1, to: 1, by: 0, bo: 1 };
  const fixed: Fixed = { level: 4, w, name: g.nw, dy: head, words: 0, geo: { ...g, head } };
  if (beside) {
    const nx = p.nl + 98;
    const ns = fitNumber(t.value, t.unit, w - p.nr - nx - 8, 27, UNIT);
    const ex = w - 78;
    const tx = ex - clamp(w - 248, 84, 126);
    fixed.name = tx - 14 - 10;
    return { fixed, pose: { ...base, row: 1, ix: p.nl + 10, iy: 7, iw: 80, ih: 34, nx, ny: 11 + (27 - ns) * 0.6, ns, tx, ty: 53, ts: 20, ax: 14, ay: 54, ex, ey: 53 } };
  }
  const ns = fitNumber(t.value, t.unit, g.nx - g.dx - 8, g.fs, UNIT);
  const cy = g.cy;
  return {
    fixed,
    pose: {
      ...base, row: 0, ix: g.px, iy: cy - g.ph / 2, iw: g.pw, ih: g.ph,
      nx: g.dx, ny: cy - g.fs / 2 + (g.fs - ns) * 0.6, ns, tx: g.tx, ty: g.ty, ts: g.vf,
      ax: g.nx, ay: cy - (g.pc ? 17 : 19), ex: g.ex, ey: g.ty,
    },
  };
}

function openAlarm(t: AlarmText, p: Place, r: Room): { pose: Pose; fixed: Fixed } {
  const { round, w } = p;
  const bt = buttonH(r.pc);
  const pad = r.pc ? 12 : 16;
  const fs = round ? NAME_FS.wrap : NAME_FS.beside;
  const neck = round ? w - p.nl - p.nr - 45 - 12 : w - 86 - 18;
  let bigW = t.big ? numEm(t.big) * BIG : 0;
  const small = w < 330 ? 0.86 : 1;
  bigW *= small;
  let name = t.big && !round ? neck - bigW - 14 : neck;
  let dy: number;
  let words = 0;
  if (t.big) dy = round ? 110 : r.pc ? 82 : 86;
  else {
    // Only words. A title too long for its place at the top goes with them.
    const lines = (s: string, room: number, size: number): number => (s ? wrap(s, room / size / 1.04).length : 0);
    const long = round && nameEm(t.title) * fs > neck;
    if (long) name = 0;
    words = round ? NECK + 6 : 16;
    const room = round ? w - 32 : neck;
    const titles = round ? (long ? Math.min(3, lines(t.title, room, fs)) : 0) : Math.min(2, lines(t.title, room, fs));
    dy = words + titles * Math.round(fs * 1.25) + (t.detail ? 3 + lines(t.detail, room, WORD) * LINE : 0) + 12;
    if (!round) dy = Math.max(dy, r.pc ? 72 : 78);
  }
  const more = p.size === 2 ? (round ? MORE_H.wrap : MORE_H.beside) : 0;
  const buttons = t.asks || !!t.acts || p.size === 2;
  const h = dy + more + (buttons ? bt + pad : r.pc ? 0 : 10);
  return {
    fixed: { level: 4, w, name, dy, words, geo: null },
    pose: {
      x: p.x, w, nl: p.nl, nr: p.nr, h, y: 0, g: 1, full: p.size - 1, wr: round ? 1 : 0, row: 0,
      ix: round ? p.nl + 12 : 15, iy: round ? 9 : 15, iw: round ? 26 : 56, ih: round ? 26 : 56,
      nx: w - 18 - bigW, ny: round ? 47 : 15, ns: BIG * small, no: t.big ? 1 : 0,
      tx: round ? 16 : 86, ty: round ? 52 : 45, ts: SECOND, to: 1,
      ax: round ? p.nl + 45 : 86, ay: round ? 12 : 17,
      ex: w - 18, ey: round ? 89 : 60,
      by: h - bt - pad + 4, bo: buttons ? 1 : 0,
    },
  };
}

/** The tallest an alarm may be: a low screen keeps its chart. */
export function alarmMost(t: AlarmText, r: Room): 1 | 2 {
  const need = 110 + MORE_H.wrap + buttonH(r.pc) + 60;
  return t.more && t.big && r.height >= need ? 2 : 1;
}

/** Where all of them stand with `open` at `size`. Bars keep their order. */
export function sceneOf(bars: readonly BarIn[], open: string | null, size: Stage, r: Room): Scene {
  const round = wraps(r);
  const edge = r.phone || round ? 8 : 12;
  const W = r.width;
  const pose: Record<string, Pose> = {};
  const fixed: Record<string, Fixed> = {};
  const at = size === 0 ? -1 : bars.findIndex((b) => b.key === open);
  const many = round && bars.length > 1;
  const put = (b: BarIn, t: { level: 1 | 2 | 3; w: number }, x: number): void => {
    pose[b.key] = tab(b, t, r.left + x, many);
    // What it has when open stays laid out as it was, for the way back.
    const last = b.text.kind === "alarm" ? openAlarm(b.text, { x: 0, w: openW(b, 0), nl: 0, nr: 0, size: 1, round }, r) : openNav(b.text, { x: 0, w: openW(b, 0), nl: 0, nr: 0, size: 1, round }, r);
    fixed[b.key] = { ...last.fixed, level: t.level };
  };
  const openW = (b: BarIn, tabs: number): number => {
    if (round) return barWidth(W, r.pc, true);
    const most = b.text.kind === "alarm" ? ALARM_W : r.phone && !r.pc ? W : r.pc ? 680 : 640;
    return Math.floor(Math.min(most, W - 2 * edge - tabs * (ICON_W + GAP)) / 2) * 2;
  };
  if (at < 0) {
    const n = bars.length;
    const t = tabLevel((W - 2 * edge - GAP * (n - 1)) / Math.max(1, n));
    let x = Math.round((W - n * (t.w + GAP) + GAP) / 2);
    for (const b of bars) {
      put(b, t, x);
      x += t.w + GAP;
    }
    return { open: null, size: 0, pose, fixed };
  }
  const b = bars[at]!;
  const m = bars.length - 1;
  const w = openW(b, m);
  // What the strip between the tabs needs; the tabs share the rest.
  const own = b.text.kind === "alarm" ? 62 + nameEm(b.text.title) * NAME_FS.wrap : 106 + numEm({ v: b.text.value, u: b.text.unit }) * 27;
  const t = m > 0 ? tabLevel(((round ? w - own : W - 2 * edge - w) - GAP * m) / m) : { level: 1 as const, w: 0 };
  const nl = at * (t.w + GAP);
  const nr = (m - at) * (t.w + GAP);
  const x = round ? Math.round((W - w) / 2) : Math.round(clamp((W - w) / 2, edge + nl, Math.max(edge + nl, W - edge - nr - w)));
  const place: Place = { x: r.left + x, w, nl: round ? nl : 0, nr: round ? nr : 0, size: size === 2 ? 2 : 1, round };
  const l0 = round ? x : x - nl;
  const r0 = round ? x + w - nr + GAP : x + w + GAP;
  bars.forEach((o, i) => {
    if (i !== at) put(o, t, i < at ? l0 + i * (t.w + GAP) : r0 + (i - at - 1) * (t.w + GAP));
  });
  const it = b.text.kind === "alarm" ? openAlarm(b.text, place, r) : openNav(b.text, place, r);
  pose[b.key] = it.pose;
  fixed[b.key] = it.fixed;
  return { open: b.key, size, pose, fixed };
}
