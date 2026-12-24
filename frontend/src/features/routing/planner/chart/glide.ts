// The line of a drag. The router answers about ten times a second, for where
// the finger was a moment ago; the drawn line must hold on to the finger every
// frame and still not wiggle.
//
// A calm copy of the line (`base`) glides towards the newest answer, and never
// hears of the finger. What is drawn is `base` with its held end bent to the
// finger. Bending the drawn line itself, frame after frame, adds up to a hook.

import type { Path, XY } from "./world";

export const N = 160;
/** How fast the line follows an answer: 1/s, so 95 % after a quarter second. */
const RATE = 13;
/** Of the length, how far the end may be bent back before the bend is spread
 * wider: below 1 the line can not fold over itself. */
const FOLD = 0.7;
/** This long without a checked answer, a rough one is better than nothing, s. */
const ROUGH_AFTER = 0.3;

/** `path` as N points at equal distances, ends exact. */
export function even(path: Path): Path {
  const n = path.length / 2;
  const out = new Float64Array(N * 2);
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++)
    cum[i] = cum[i - 1]! + Math.hypot(path[i * 2]! - path[i * 2 - 2]!, path[i * 2 + 1]! - path[i * 2 - 1]!);
  const len = cum[n - 1]!;
  let k = 1;
  for (let i = 0; i < N; i++) {
    const d = (len * i) / (N - 1);
    while (k < n - 1 && cum[k]! < d) k++;
    const a = k * 2 - 2;
    const f = Math.max(0, Math.min(1, (d - cum[k - 1]!) / (cum[k]! - cum[k - 1]! || 1)));
    out[i * 2] = path[a]! + (path[a + 2]! - path[a]!) * f;
    out[i * 2 + 1] = path[a + 1]! + (path[a + 3]! - path[a + 1]!) * f;
  }
  out.set(path.subarray(path.length - 2), N * 2 - 2);
  return out;
}

/** The marked pieces, as [first, last] points of the even line. */
export function runsOf(path: Path, marked: readonly boolean[]): [number, number][] {
  const len = lengthOf(path) || 1;
  const out: [number, number][] = [];
  let d = 0;
  let open: number | null = null;
  const at = () => Math.round((d / len) * (N - 1));
  for (let i = 2; i < path.length; i += 2) {
    if (marked[i / 2 - 1]) open ??= at();
    else if (open !== null) {
      out.push([open, at()]);
      open = null;
    }
    d += Math.hypot(path[i]! - path[i - 2]!, path[i + 1]! - path[i - 1]!);
  }
  if (open !== null) out.push([open, N - 1]);
  return out.filter(([a, b]) => b > a);
}

function lengthOf(p: Path): number {
  let l = 0;
  for (let i = 2; i < p.length; i += 2) l += Math.hypot(p[i]! - p[i - 2]!, p[i + 1]! - p[i - 1]!);
  return l;
}

export interface Glider {
  /** What to draw; the same array every time. */
  readonly pts: Path;
  /** The newest answer (two points or more). A rough one is only followed when
   * no checked one has come for a while: rough and checked in turn would make
   * the line shake. True: this one is followed. */
  aim(path: Path, checked?: boolean): boolean;
  /** One frame on, the held end at `q`. */
  step(q: XY, dtSec: number): void;
  /** The furthest any point still has to go. */
  left(): number;
}

/** `first`: the line as it is drawn now, two points or more. `end`: which end
 * the finger holds. */
export function createGlider(first: Path, end: "first" | "last"): Glider {
  const base = even(first);
  const pts = Float64Array.from(base);
  let src = first;
  let goal: Path = Float64Array.from(base);
  const e = end === "last" ? N * 2 - 2 : 0;
  let gap = 0;
  let sinceChecked = ROUGH_AFTER;
  return {
    pts,
    aim(path, checked = true) {
      if (path === src || (!checked && sinceChecked < ROUGH_AFTER)) return false;
      if (checked) sinceChecked = 0;
      src = path;
      goal = even(path);
      return true;
    },
    step(q, dt) {
      sinceChecked += dt;
      const k = 1 - Math.exp(-Math.max(0, dt) * RATE);
      for (let i = 0; i < base.length; i++) base[i]! += (goal[i]! - base[i]!) * k;
      const cx = q.x - base[e]!;
      const cy = q.y - base[e + 1]!;
      const c = Math.hypot(cx, cy);
      const p = c === 0 ? 8 : Math.max(1, Math.min(8, (FOLD * lengthOf(base)) / c));
      gap = 0;
      for (let i = 0; i < N; i++) {
        const w = ((end === "last" ? i : N - 1 - i) / (N - 1)) ** p;
        pts[i * 2] = base[i * 2]! + cx * w;
        pts[i * 2 + 1] = base[i * 2 + 1]! + cy * w;
        gap = Math.max(gap, Math.abs(pts[i * 2]! - goal[i * 2]!), Math.abs(pts[i * 2 + 1]! - goal[i * 2 + 1]!));
      }
      // Rounding must not leave the end a hair beside the finger.
      pts[e] = q.x;
      pts[e + 1] = q.y;
    },
    left: () => gap,
  };
}
