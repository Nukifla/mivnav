// How far the sheet comes in, where a let-go finger sends it, and where the
// rows of the timetable go. Pure: px in, px out.

const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v));

export type Device = "phone" | "tablet" | "pc";
export type View = "route" | "search" | "leave";

/** The search and the stops beside the chart, on all but a phone. */
export const SIDE_WIDTH = 352;
export const LEAVE_WIDTH = 440;
/** The title over the chart of a phone. */
export const TITLE_H = 48;
/** Chart left visible above the search while the keyboard is up. */
const TYPING_TOP = 56;
/** Pulled up, the panel leaves this much of the chart. */
const MOST = 0.62;

export interface SheetSizes {
  device: Device;
  view: View;
  /** Pulled up. */
  more: boolean;
  /** The on-screen keyboard is up. */
  typing: boolean;
  /** The pane. */
  h: number;
  /** Measured: what always shows, what scrolls below it, and the departures. */
  head: number;
  body: number;
  leave: number;
  safeBottom: number;
}

const phone = (s: Pick<SheetSizes, "device">): boolean => s.device === "phone";

/** Height of the panel pulled up. */
export const openSize = (s: Omit<SheetSizes, "more" | "view">): number =>
  Math.max(s.head + s.safeBottom, Math.min(Math.round(s.h * MOST), s.head + s.body + s.safeBottom));

/** The search is a sheet on a phone only; elsewhere it stands at the side. */
export const searchSize = (s: Omit<SheetSizes, "more" | "view">): number => (!phone(s) ? 0 : s.typing ? s.h - TYPING_TOP : Math.round(s.h / 2));

export const leaveSize = (s: Omit<SheetSizes, "more" | "view">): number => Math.min(s.h - TITLE_H - 60, s.leave + s.safeBottom);

/** Px of the sheet that show at rest. */
export function restSize(s: SheetSizes): number {
  if (s.view === "search") return searchSize(s);
  if (s.view === "leave" && phone(s)) return leaveSize(s);
  return s.more ? openSize(s) : s.head + s.safeBottom;
}

/** Which figures of a route fit side by side, by what matters most. The others
 * are in the pulled-up panel. */
export function columnsFor<T extends string>(all: readonly T[], leastWanted: readonly T[], width: number, each = 82): readonly T[] {
  const n = Math.max(3, Math.floor(width / each));
  const out = new Set(leastWanted.slice(0, Math.max(0, all.length - n)));
  return all.filter((k) => !out.has(k));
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
