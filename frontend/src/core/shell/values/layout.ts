// Where everything on a card goes, in px, from its size and form. Pure: worked
// out once when a card is built, from the prototype's measurements.

import type { UnitRule } from "./fit";
import type { Form, Size } from "./types";

export interface Layout {
  x: number;
  labelY: number;
  labelFs: number;
  /** The label may shrink to this before it is cut. */
  labelMin: number;
  labelRoom: number;
  numY: number;
  /** Biggest number, and the room it has. */
  fs: number;
  room: number;
  unit: UnitRule;
  /** Words: biggest, smallest, and the height they may fill. */
  textFs: number;
  textMin: number;
  textH: number;
  /** Fixed lines (a position). */
  linesFs: number;
  art: { x: number; y: number; w: number; h: number };
  stats: {
    n: number;
    w: number;
    col?: boolean;
    /** Shown only while the drawing has nothing to show. */
    side?: boolean;
    left?: number;
    right?: number;
    top?: number;
    bottom?: number;
  } | null;
}

export interface LayoutInput {
  size: Size;
  form: Form;
  w: number;
  h: number;
  fine: boolean;
  round: boolean;
  drawing: boolean;
  facts: boolean;
  /** Room the controls take on the right, px. */
  right: number;
  lines: boolean;
}

const EM_UNIT: UnitRule = { em: 0.4, gapEm: 0.14 };
const PX_UNIT: UnitRule = { px: 13, gapPx: 3 };

/** How far right a line of text between `y0` and `y1` may run before it meets
 * a circle of radius `r` centred at (cx, cy). */
export function beforeCircle(cx: number, cy: number, r: number, y0: number, y1: number): number {
  const dy = cy < y0 ? y0 - cy : cy > y1 ? cy - y1 : 0;
  return dy >= r ? Infinity : cx - Math.sqrt(r * r - dy * dy);
}

export function layoutOf(i: LayoutInput): Layout {
  if (i.form === "shelf" || i.form === "row") return strip(i);
  return i.fine ? compact(i) : roomy(i);
}

function strip({ form, w, h }: LayoutInput): Layout {
  const low = h < 80; // a phone's row
  const ly = low ? 7 : Math.max(4, Math.min(22, (h - 62) / 2));
  const x = low ? 8 : 10;
  const fs = low ? 29 : 34;
  const numY = low ? 27 : ly + 22;
  const D = form === "row" ? 20 : w > 80 ? 18 : 15;
  const room = Math.max(20, w - x - 5);
  return {
    x,
    labelY: ly,
    labelFs: low ? 12.5 : 13.5,
    labelMin: 10.5,
    labelRoom: room,
    numY,
    fs,
    room,
    unit: EM_UNIT,
    textFs: low ? 18 : 20,
    textMin: 9,
    textH: h - numY - 3,
    linesFs: 14,
    art: { x: w - D - (w > 80 ? 4 : 2), y: ly + 8 - D / 2, w: D, h: D },
    stats: null,
  };
}

/** Touch cards and pull-outs. */
function roomy(i: LayoutInput): Layout {
  const { size, form, w, h, round, drawing, facts } = i;
  const pull = form === "pull";
  const base = {
    x: 16,
    labelY: 13,
    labelFs: 14,
    labelMin: 11.5,
    unit: EM_UNIT,
    textMin: 13,
    art: { x: 0, y: 0, w: 0, h: 0 },
    stats: null,
  };
  const inner = w - 32;
  if (size === "S" && !pull)
    return {
      ...base,
      labelRoom: inner,
      numY: 46,
      fs: 46,
      room: inner,
      textFs: 27,
      textH: h - 46 - 10,
      linesFs: 19,
      art: { x: w - 16 - 38, y: 14, w: 38, h: 38 },
    };
  if (size === "M" && !pull) {
    const D = h - 28;
    const art = round ? { x: w - 22 - D, y: 14, w: D, h: D } : { x: w - 18 - (w - 190), y: 26, w: w - 190, h: h - 52 };
    const taken = i.right || (drawing ? w - art.x + 8 : 0);
    return {
      ...base,
      labelRoom: inner - (round && drawing ? D + 8 : i.right),
      numY: 44,
      fs: 52,
      room: w - 16 - (taken || 16),
      textFs: 34,
      textH: h - 44 - 10,
      linesFs: 25,
      art,
      stats: facts && !round ? { n: 2, w: art.w, right: 18, top: 24, col: true, side: drawing } : null,
    };
  }
  // Large, and every pull-out. A pull-out keeps its top right corner free for
  // its two buttons.
  const corner = pull ? 100 : 0;
  if (round && drawing) {
    const D = Math.min(h - (pull ? 62 : 28), w - 142);
    const y = pull ? h - 12 - D : (h - D) / 2;
    const left = w - 14 - D;
    const r = D / 2 - 6;
    const room = Math.min(w - 32 - corner, beforeCircle(left + D / 2, y + D / 2, r, 34, 86) - 16 - 8);
    return {
      ...base,
      labelRoom: Math.min(inner - corner, beforeCircle(left + D / 2, y + D / 2, r, 10, 32) - 16 - 6),
      numY: 34,
      fs: 52,
      room,
      textFs: 30,
      textH: 54,
      linesFs: 25,
      art: { x: left, y, w: D, h: D },
      stats: facts ? { n: h > 230 ? 3 : 2, w: left - 16 + 4, col: true, left: 16, top: h > 230 ? 102 : 92 } : null,
    };
  }
  const bare = !drawing && !i.right;
  return {
    ...base,
    labelRoom: inner - (corner || i.right),
    numY: bare ? Math.max(40, h / 2 - 48) : 34,
    fs: bare ? 72 : 52,
    room: i.right ? w - 16 - i.right : bare ? inner : inner - corner,
    textFs: bare ? 40 : 34,
    textH: bare ? h - 100 : 56,
    linesFs: bare ? 36 : 25,
    art: { x: 16, y: 98, w: inner, h: Math.max(24, h - 160) },
    stats: facts && !i.right ? { n: 3, w: inner, left: 16, bottom: 13 } : null,
  };
}

/** The PC's cards and the ones that open over its row. */
function compact(i: LayoutInput): Layout {
  const { size, form, w, h, round, drawing, facts } = i;
  const pull = form === "pull";
  const base = {
    x: 12,
    labelY: 9,
    labelFs: 14,
    labelMin: 11.5,
    numY: 28,
    fs: 29,
    unit: PX_UNIT,
    textFs: 20,
    textMin: 12,
    linesFs: 15,
    art: { x: 0, y: 0, w: 0, h: 0 },
    stats: null,
  };
  const inner = w - 24;
  if (size === "S" && !pull)
    return {
      ...base,
      labelRoom: inner,
      room: inner - (drawing ? 32 : 0),
      textH: h - 30 - 8,
      art: { x: w - 14 - 28, y: 32, w: 28, h: 28 },
    };
  if (size === "M" && !pull) {
    const D = h - 20;
    const art = round ? { x: w - 16 - D, y: 10, w: D, h: D } : { x: w - 12 - (w - 150), y: 18, w: w - 150, h: h - 34 };
    const taken = i.right || (drawing ? w - art.x + 8 : 0);
    return {
      ...base,
      labelRoom: inner - (round && drawing ? D + 4 : i.right),
      room: w - 12 - (taken || 12),
      textH: h - 30 - 8,
      linesFs: 18,
      art,
      stats: facts && !round ? { n: 2, w: art.w, right: 12, top: 14, col: true, side: drawing } : null,
    };
  }
  const corner = pull ? 34 : 0;
  if (round && drawing) {
    const D = Math.min(h - 24, w - 144);
    const left = w - 12 - D;
    const r = D / 2 - 6;
    return {
      ...base,
      labelRoom: Math.min(inner - corner, beforeCircle(left + D / 2, 12 + D / 2, r, 8, 26) - 12 - 6),
      room: beforeCircle(left + D / 2, 12 + D / 2, r, 28, 58) - 12 - 6,
      textH: 32,
      art: { x: left, y: 12, w: D, h: D },
      stats: facts ? { n: 3, w: left - 12, col: true, left: 12, top: 66 } : null,
    };
  }
  const n = w < 280 ? 2 : 3;
  const bare = !drawing && !i.right;
  const factsW = pull ? inner - corner - 110 : inner * 0.62;
  return {
    ...base,
    labelRoom: facts && !i.right ? inner - corner - factsW - 10 : inner - (i.right || corner),
    fs: bare ? 44 : 29,
    room: i.right ? w - 12 - i.right : facts ? inner - corner - factsW - 10 : inner,
    textH: bare ? h - 60 : 32,
    linesFs: bare ? 24 : 15,
    art: { x: 12, y: 72, w: inner, h: Math.max(20, h - 84) },
    stats: facts && !i.right ? { n, w: factsW, right: 12 + corner, top: 14 } : null,
  };
}
