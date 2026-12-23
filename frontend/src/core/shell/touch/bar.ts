// A phone's shelf: the route bar's twin on the bottom edge. Tucked away it is
// a tab, at rest a card with up to five values in one row, pulled up it is the dashboard.
// Where everything in it stands, and what a let-go finger means. No DOM.
//
// One number drives it all, the dashboard's own `open`: 1 dashboard, 0 card,
// `low` (a little under 0) tab. From the card up the edge follows the finger
// exactly; down to the tab it takes at least MORPH px, as on the route bar.

import { project } from "../motion/drag";
import { clamp, FLICK, landAt, lerp, MORPH, ROW_H, TAB_FS, TAB_W, TAB_X, UNIT_EM, UNIT_GAP } from "../nav/layout";
import { emWidth, fitText, SNUG, TIGHT } from "../values/fit";

/** The least kept under the values for the phone's own swipe up. */
export const HOME = 16;

export interface Slot {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Rise {
  /** Height of the card, and of the tab, with the strip under them. */
  shelf: number;
  tab: number;
  /** From the card to the open dashboard, px. */
  span: number;
  /** `open` at the tab; 0 = there is no tab. */
  low: number;
}

/** `open` at the tab, for a dashboard that rises `span` px. */
export const lowOf = (shelf: number, tab: number, span: number): number => -Math.max(MORPH, shelf - tab) / Math.max(1, span);

/** 0 tab … 1 card and up. */
export const barGrown = (l: Rise, v: number): number => (l.low < 0 ? clamp(1 - v / l.low, 0, 1) : 1);

/** How far the upper edge is above the bottom of the screen, px. */
export function barEdge(l: Rise, v: number): number {
  if (v >= 0 || l.low >= 0) return l.shelf + v * l.span;
  return v >= l.low ? lerp(l.tab, l.shelf, barGrown(l, v)) : l.tab + (v - l.low) * l.span;
}

/** A finger past either end meets resistance. */
export const barPulled = (l: Rise, v: number): number => (v > 1 ? 1 + (v - 1) * 0.2 : v < l.low ? l.low + (v - l.low) * 0.25 : v);

export type Stop = 0 | 1 | 2;

/** The finger itself must be this far past the card, px, before a pull that
 * began at the other end goes on: a flick alone stops there. */
const PAST = 40;
/** Where a pull ends, let go at `v` with `speed` (per second) and begun at
 * `from`. `home`: tab or card, where the dashboard was opened from. */
export function barLands(l: Rise, v: number, speed: number, from: Stop, home: 0 | 1): Stop {
  const px = v * l.span;
  const vy = speed * l.span;
  const heading = v + speed * 0.16;
  if (from === 2) {
    if (heading > 0.7 && vy > -FLICK) return 2;
    if (px > -10) return home;
  } else if (from === 1 ? heading > 0.33 || (px > 0 && vy > FLICK) : heading > 0.33 && px > PAST) return 2;
  if (l.low >= 0) return 1;
  return landAt([l.low * l.span, 0], px, vy, project(px, vy)) as 0 | 1;
}

/** A hard flick must not shoot far past a stop this near. */
export function calm(l: Rise, v: number, to: number, speed: number): number {
  const most = 19 * Math.abs(to - v) + 500 / l.span;
  return clamp(speed, -most, most);
}

/* ---- the places ---- */

/** Left edge of the values, and of the second one in a row of two. */
const PAD = 14;
const second = (w: number): number => Math.round(w * 0.52);
/** From three values on they stand in equal columns, this far apart. */
const COL_GAP = 10;
const COLS_H = 78;
const colW = (n: number, w: number): number => (w - PAD * 2 + COL_GAP) / n;
/** The part of the card each value has. Always one row. */
export function barSlots(n: number, w: number): Slot[] {
  if (n > 2) {
    const c = colW(n, w);
    const edge = (i: number): number => (i === 0 ? 0 : i === n ? w : PAD - COL_GAP / 2 + i * c);
    return Array.from({ length: n }, (_, i) => ({ x: edge(i), y: 18, w: edge(i + 1) - edge(i), h: COLS_H - 18 }));
  }
  const mid = n === 2 ? second(w) - 10 : w;
  return [{ x: 0, y: 8, w: mid, h: 48 }, { x: mid, y: 8, w: w - mid, h: 48 }].slice(0, n);
}
export const barHeight = (n: number): number => (n > 2 ? COLS_H : ROW_H);

/** What a value shows, as far as its place depends on it. */
export interface BarText {
  id: string;
  /** A number, words, or fixed lines (a position). */
  kind: "n" | "t" | "l";
  value: string;
  /** The widest it was a moment ago: 9.9 ↔ 10.0 must not push its name about. */
  widest?: string;
  unit: string;
  name: string;
  /** Its short name, if it has one. */
  code?: string;
  /** How old it is, unless the mark for GPS or link says so already. */
  age: string;
  old: boolean;
  /** On a coloured plate. */
  tint: boolean;
}

/** Its place in the card, px from the card's corner. */
export interface Stand {
  /** Middle of its number, and how far its plate reaches above and below. */
  mid: number;
  up: number;
  down: number;
  x: number;
  y: number;
  fs: number;
  /** The unit, em of the number. */
  unit: number;
  /** `value`, cut only if it is words. */
  text: string;
  /** Width of number and unit. */
  v: number;
  name: string;
  nx: number;
  ny: number;
  /** May be less than the name needs: it ends in "…". */
  nw: number;
  ax: number;
  /** All of it together. */
  w: number;
}

const NAME_FS = 14;
/** The age in the tab. */
export const TAB_AGE_FS = 12;
const WORDS_FS = 15;
const LINES_FS = 11.5;
/** Where a font has its baseline in a line of its own height. */
const BASE = 0.855;
export const LINE_H = { n: 1, t: 1.12, l: 1.4 } as const;
const MID = 33;
/** In a column: the name's top, the number's middle and its largest size. */
const COL = { name: 25, mid: 56, fs: 28, least: 20 };
export const TAB_MID = 19;

function valueWidth(p: BarText, text: string, fs: number, unit: number): number {
  if (p.kind !== "n") return Math.max(...text.split("\n").map((l) => emWidth(l, 600, SNUG))) * fs;
  const n = Math.max(emWidth(text, 600, TIGHT), p.widest ? emWidth(p.widest, 600, TIGHT) : 0);
  return (n + (p.unit ? (UNIT_GAP + emWidth(p.unit, 500)) * unit : 0)) * fs;
}
const nameWidth = (t: string): number => (t ? emWidth(t, 500) * NAME_FS + 1 : 0);

/** One value in `room` px; its number no wider than `most`. The name gets
 * shorter first, then the number smaller. Only words are ever cut. */
function stand(p: BarText, room: number, most = Infinity): Stand {
  const top = p.kind === "n" ? 32 : p.kind === "t" ? 24 : 15;
  const low = p.kind === "n" ? 22 : p.kind === "t" ? 15 : 11;
  const unit = UNIT_EM;
  const gap = 8;
  const age = p.age ? emWidth(p.age, 600) * NAME_FS + 5 : 0;
  const names = p.code ? [p.name, p.code] : [p.name];
  let text = p.value;
  let fs = top;
  const v = (): number => valueWidth(p, text, fs, unit);
  const fits = (tail: number): boolean => v() <= most && v() + gap + tail <= room;
  let name = names.find((n) => fits(nameWidth(n) + age));
  if (name === undefined) {
    name = names.at(-1)!;
    let least = Math.min(34, nameWidth(name)) + age;
    while (fs > low && !fits(least)) fs -= 0.5;
    // A place's name or a position says what it is, half its own name does not.
    // And a number that can be read comes before its name.
    if (p.kind !== "n" || !fits(least)) {
      least = age;
      fs = top;
      while (fs > low && !fits(least)) fs -= 0.5;
    }
    if (p.kind === "t") {
      while (!fits(least) && text.length > 2) text = `${text.replace(/…$/, "").slice(0, -1).trimEnd()}…`;
    } else while (fs > 8 && !fits(least)) fs -= 0.5;
    // There may be room for the long one now.
    name = names.find((n) => fits(nameWidth(n) + age)) ?? name;
  }
  const width = v();
  let nw = Math.min(nameWidth(name), room - width - gap - age);
  if (nw < (p.kind === "n" ? 20 : nameWidth(name) - 0.5)) nw = 0;
  const box = fs * LINE_H[p.kind] * text.split("\n").length;
  const y = MID - box / 2;
  const ny = p.kind === "l" ? MID - NAME_FS / 2 : y + ((LINE_H[p.kind] - 1) / 2 + BASE) * fs - BASE * NAME_FS;
  return { mid: MID, up: 20, down: 20, x: 0, y, fs, unit, text, v: width, name, nx: width + gap, ny, nw, ax: width + gap + nw + 5, w: width + gap + nw + age };
}

/** Moves it to `x`. */
const put = (s: Stand, x: number): Stand => ({ ...s, x, nx: s.nx + x, ax: s.ax + x });

/** Words in a column: up to two lines, never broken inside a word nor too
 * small to read; what does not fit ends in "…". */
function wordsIn(text: string, room: number): { size: number; lines: string[] } {
  const least = 12;
  const wide = (t: string): boolean => emWidth(t, 600, SNUG) * least > room * 0.985;
  if (!text.split(/\s+/).some(wide)) return fitText(text, room, 32, 17, least, 2);
  let t = text;
  while (t.length > 2 && wide(`${t}…`)) t = t.slice(0, -1).trimEnd();
  return { size: least, lines: [`${t}…`] };
}

/** Values in columns of `room` px: the name on top, the number under it, all
 * numbers of one size unless one is very long. */
function columns(list: readonly BarText[], room: number): Stand[] {
  const words = list.map((p) => (p.kind === "t" ? wordsIn(p.value, room) : undefined));
  const sizes = list.map((p, i) => {
    if (words[i]) return words[i]!.size;
    let fs = p.kind === "n" ? COL.fs : 12;
    while (fs > 7 && valueWidth(p, p.value, fs, UNIT_EM) > room) fs -= 0.5;
    return fs;
  });
  const one = Math.min(COL.fs, ...sizes.filter((fs, i) => list[i]!.kind === "n" && fs >= COL.least));
  return list.map((p, i) => {
    const fs = p.kind === "n" ? Math.min(one, sizes[i]!) : sizes[i]!;
    const text = words[i]?.lines.join("\n") ?? p.value;
    const v = valueWidth(p, text, fs, UNIT_EM);
    const age = p.age ? emWidth(p.age, 600) * NAME_FS + 5 : 0;
    const names = p.code ? [p.name, p.code] : [p.name];
    const name = names.find((n) => nameWidth(n) + age <= room) ?? names.at(-1)!;
    let nw = Math.min(nameWidth(name), room - age);
    if (nw < Math.min(20, nameWidth(name))) nw = 0;
    const y = COL.mid - (fs * LINE_H[p.kind] * text.split("\n").length) / 2;
    return { mid: COL.mid, up: COL.mid - 21, down: 19, x: 0, y, fs, unit: UNIT_EM, text, v, name, nx: 0, ny: COL.name, nw, ax: nw ? nw + 5 : 0, w: Math.max(v, nw ? nw + age : age - 5) };
  });
}

/** The values in the card. `chip`: width of the mark in its upper right corner
 * (GPS or link), 0 = none; columns stand below it. */
export function stands(list: readonly BarText[], w: number, chip: number): Stand[] {
  if (list.length > 2) {
    const c = colW(list.length, w);
    return columns(list, c - COL_GAP).map((s, i) => put(s, PAD + i * c));
  }
  const x2 = second(w);
  const end = w - PAD;
  /** Numbers end before the mark; names stand under it. */
  const mark = chip ? end - chip - 6 : Infinity;
  const [one, two] = list;
  if (!one) return [];
  if (!two) {
    const s = stand(one, w - PAD * 2, mark - PAD);
    return [put(s, Math.max(PAD, Math.min((w - s.w) / 2, mark - s.v)))];
  }
  return [put(stand(one, x2 - PAD * 2), PAD), put(stand(two, end - x2, mark - x2), x2)];
}

/** The tab: its width, the mark's place, and who is in it. */
export interface Tab {
  w: number;
  chip: number;
  at: ReadonlyMap<string, { x: number; fs: number; v: number }>;
}

/** The first two, and whoever else has something to say: an alarm, a warning,
 * a value that is old. px from the tab's own left edge. */
export function tabOf(list: readonly BarText[], all: readonly Stand[], w: number, chip: number): Tab {
  let gap = 16;
  let l = list
    .map((p, i) => {
      const fs = p.kind === "n" ? TAB_FS : Math.min(all[i]!.fs, p.kind === "t" ? WORDS_FS : LINES_FS);
      const v = valueWidth(p, all[i]!.text, fs, UNIT_EM);
      return { p, i, fs, v, w: v + (p.age ? 5 + emWidth(p.age, 600) * TAB_AGE_FS : 0), pad: p.tint ? 6 : 0 };
    })
    .filter((o) => o.i < 2 || o.p.tint || o.p.old);
  if (l.length === 2 && !chip && l.every((o) => o.w < 60 && !o.pad))
    return { w: TAB_W, chip: 0, at: new Map(l.map((o, i) => [o.p.id, { x: TAB_X[i]!, fs: o.fs, v: o.v }])) };
  const sum = (): number => l.reduce((a, o) => a + o.w + o.pad * 2, chip);
  const gaps = (): number => l.length + (chip ? 1 : 0) + 1;
  const over = (): boolean => sum() + gap * gaps() > w;
  if (over()) gap = 11;
  // Old and ordinary ones give way, last first. An alarm never does.
  while (over() && l.some((o) => !o.p.tint)) {
    const j = l.map((o) => !o.p.tint).lastIndexOf(true);
    l = l.filter((_, i) => i !== j);
  }
  let k = 1;
  if (over()) {
    gap = 8;
    k = Math.min(1, (w - gap * gaps() - chip) / (sum() - chip));
  }
  const used = chip + (sum() - chip) * k;
  const width = Math.min(w, Math.max(TAB_W, used + gap * gaps()));
  const g = (width - used) / gaps();
  let x = g + (chip ? chip + g : 0);
  const at = new Map<string, { x: number; fs: number; v: number }>();
  for (const o of l) {
    at.set(o.p.id, { x: x + o.pad * k, fs: o.fs * k, v: o.v * k });
    x += (o.w + o.pad * 2) * k + g;
  }
  return { w: width, chip: chip ? g : 0, at };
}

/** What the outline leaves out on each side, `a` of the way from tab to card. */
export const barInset = (w: number, tab: number, a: number): number => (w - lerp(tab, w, a)) / 2;
