// How far the sheet comes in, where a let-go finger sends it, and where the
// rows of the timetable go. Pure: px in, px out.

const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v));

export type Device = "phone" | "tablet" | "pc";
export type View = "route" | "search";

/** Same as the dashboard's shelf, so closed one takes the place of the other. */
export const TABLET_BAR = 88;
export const TABLET_OPEN = 352;
export const PC_WIDTH = 324;
/** Under a closed phone sheet's content. */
const FOOT = 8;
/** Chart left visible above the search while the keyboard is up. */
const TYPING_TOP = 56;
/** The dashboard's strip and some air stay free below a PC panel. */
const PC_BELOW = 64;

export interface SheetSizes {
  device: Device;
  view: View;
  open: boolean;
  /** The on-screen keyboard is up. */
  typing: boolean;
  /** The pane. */
  h: number;
  /** Measured: head, what scrolls, and the search as tall as it wants to be. */
  head: number;
  body: number;
  search: number;
  safeRight: number;
  safeBottom: number;
}

/** Height of the open timetable, head included. */
export function openSize(s: Omit<SheetSizes, "open" | "view">): number {
  if (s.device === "tablet") return TABLET_OPEN + s.safeRight;
  const all = s.head + 1 + s.body;
  if (s.device === "phone") return Math.min(Math.round(s.h / 2), all + FOOT + s.safeBottom);
  return Math.min(s.h - PC_BELOW, all);
}

export function searchSize(s: Omit<SheetSizes, "open" | "view">): number {
  if (s.device === "tablet") return TABLET_OPEN + s.safeRight;
  if (s.device === "phone") return s.typing ? s.h - TYPING_TOP : Math.round(s.h / 2);
  return Math.min(s.h - PC_BELOW, s.search);
}

/** Px of the sheet that show at rest: height, on a tablet width. */
export function restSize(s: SheetSizes): number {
  if (s.view === "search") return searchSize(s);
  if (s.open) return openSize(s);
  if (s.device === "tablet") return TABLET_BAR + s.safeRight;
  return s.device === "phone" ? s.head + FOOT + s.safeBottom : s.head;
}

/** A finger past the end meets resistance. */
export const pulledPast = (v: number, top: number): number => (v > top ? top + (v - top) * 0.2 : Math.max(0, v));

const CARRY_S = 0.13;
/** Where a sheet let go at `v` with `speed` (px/s, positive = opening) ends. */
export function landing(o: { was: "open" | "closed"; v: number; speed: number; open: number; closed: number }): "open" | "closed" {
  const heading = o.v + o.speed * CARRY_S;
  return o.was === "open" ? (heading < o.open - 60 ? "closed" : "open") : heading > o.closed + 50 ? "open" : "closed";
}
export const leavesSearch = (v: number, speed: number, top: number): boolean => v + speed * CARRY_S < top * 0.6;

/** One finger on a list inside a sheet: the list scrolls first, the sheet gets
 * the rest. `d` is the finger's step, positive downwards. */
export function share(o: { d: number; scroll: number; most: number; v: number; top: number }): { scroll: number; v: number } {
  let { d, scroll, v } = o;
  if (d > 0 && scroll > 0) {
    const used = Math.min(d, scroll);
    scroll -= used;
    d -= used;
  } else if (d < 0 && v < o.top) {
    // Pulled down before: first back up to where it was.
    const used = Math.max(d, v - o.top);
    v -= used;
    d -= used;
  }
  if (d < 0 && scroll < o.most) {
    const used = Math.max(d, scroll - o.most);
    scroll -= used;
    d -= used;
  }
  return { scroll, v: v - d };
}

/** Top of each row: the start is taller than the rest. */
export const rowTop = (i: number, first: number, row: number): number => (i === 0 ? 0 : first + (i - 1) * row);

/** The place a dragged row now has, by its middle. The start keeps its own. */
export const rowAt = (middle: number, first: number, row: number, count: number): number =>
  clamp(1 + Math.floor((middle - first) / row), 1, count - 1);

/** Px the row at `i` steps aside while `from` is held over `to`. */
export function aside(i: number, from: number, to: number, row: number): number {
  if (i > from && i <= to) return -row;
  return i < from && i >= to ? row : 0;
}
