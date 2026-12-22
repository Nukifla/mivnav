// Text that always fits. Widths come from a canvas, not from the page: nothing
// here causes a layout. The result only depends on a text's SHAPE (every digit
// is as wide as the next), so a new number normally costs one map lookup.

export const FONT_STACK = 'ui-sans-serif, system-ui, sans-serif';
/** em, matches values.css. */
export const TIGHT = -0.045;
export const SNUG = -0.02;

export const shapeOf = (s: string): string => s.replace(/\d/g, "0");

let ctx: CanvasRenderingContext2D | null | undefined;
let widths = new Map<string, number>();

/** Rough Helvetica widths, for a place without a canvas (tests). */
const rough = (c: string): number =>
  /[.,:;'′|il!]/.test(c) ? 0.28 : /[ \-/°tfrjI]/.test(c) ? 0.36 : /[mwMWÅ@%]/.test(c) ? 0.86 : /[A-Z]/.test(c) ? 0.68 : 0.556;

/** Width in em of one line, letter-spacing included. */
export function emWidth(text: string, weight: 400 | 500 | 600 = 600, spacing = 0): number {
  const shape = shapeOf(text);
  const key = `${weight}|${shape}`;
  let w = widths.get(key);
  if (w === undefined) {
    if (ctx === undefined)
      ctx = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
    if (ctx) {
      const font = `${weight} 100px ${FONT_STACK}`;
      ctx.font = font;
      w = ctx.measureText(shape).width / 100;
    } else {
      w = 0;
      for (const c of shape) w += rough(c);
    }
    if (widths.size > 600) widths = new Map();
    widths.set(key, w);
  }
  return w + [...shape].length * spacing;
}

/** Digits, and the few signs a reading is made of; not a word. */
export const isNumeric = (s: string): boolean => s.length <= 9 && /^[\d\s.,:/°+\-\u2212\u2013\u2014]+$/.test(s);

/** The unit beside a number: a share of the number's size, or a fixed size. */
export type UnitRule = { em: number; gapEm: number } | { px: number; gapPx: number };

/** The size for a number and its unit on one line, at most `max`. */
export function fitNumber(value: string, unit: string, room: number, max: number, u: UnitRule): number {
  let em = emWidth(value, 600, TIGHT);
  let px = 0;
  if (unit) {
    if ("em" in u) em += u.gapEm + emWidth(unit, 500) * u.em;
    else px = u.gapPx + emWidth(unit, 500) * u.px;
  }
  if (em <= 0) return max;
  // Half a pixel at a time, and a hair under: glyph rounding must not clip.
  return Math.max(8, Math.min(max, Math.floor(((room - px) / em) * 0.985 * 2) / 2));
}

export interface TextFit {
  size: number;
  lines: string[];
  /** Did not fit even at the smallest size: ends in "…". */
  cut: boolean;
}

/** Break into lines no wider than `em`; a word longer than a line is split. */
export function wrap(text: string, em: number, spacing = SNUG): string[] {
  const out: string[] = [];
  let line = "";
  const wide = (s: string) => emWidth(s, 600, spacing) > em;
  for (let word of text.split(/\s+/).filter(Boolean)) {
    const joined = line ? `${line} ${word}` : word;
    if (!wide(joined)) {
      line = joined;
      continue;
    }
    if (line) out.push(line);
    while (wide(word) && word.length > 1) {
      let n = word.length - 1;
      while (n > 1 && wide(word.slice(0, n))) n--;
      out.push(word.slice(0, n));
      word = word.slice(n);
    }
    line = word;
  }
  if (line) out.push(line);
  return out.length ? out : [""];
}

/** Words at the biggest size where they fit the box, on up to `maxLines`. A
 * long word is only broken at the smallest size. */
export function fitText(
  text: string,
  room: number,
  height: number,
  max: number,
  min: number,
  maxLines = 3,
): TextFit {
  const words = text.split(/\s+/).filter(Boolean);
  const longest = Math.max(0, ...words.map((w) => emWidth(w, 600, SNUG)));
  for (let size = max; size >= min; size--) {
    const em = (room / size) * 0.985;
    const n = Math.min(maxLines, Math.max(1, Math.floor(height / (size * 1.15))));
    if (longest > em && size > min) continue;
    const lines = wrap(text, em);
    if (lines.length <= n) return { size, lines, cut: false };
    if (size === min) {
      const kept = lines.slice(0, n);
      let last = kept[n - 1];
      while (last.length > 1 && emWidth(`${last}…`, 600, SNUG) > em) last = last.slice(0, -1);
      kept[n - 1] = `${last.trimEnd()}…`;
      return { size, lines: kept, cut: true };
    }
  }
  return { size: min, lines: [text], cut: false };
}

/** One size for several fixed lines (a position). */
export function fitLines(lines: readonly string[], room: number, height: number, max: number, min: number): number {
  const em = Math.max(...lines.map((l) => emWidth(l, 600, SNUG)));
  const byWidth = (room / em) * 0.985;
  const byHeight = height / (lines.length * 1.4);
  return Math.max(min, Math.min(max, Math.floor(Math.min(byWidth, byHeight) * 2) / 2));
}
