/**
 * Turns "style as a function of the value" into keyframes.
 *
 * Parsing keyframes is what makes starting an animation expensive, so use as
 * few as possible: the spring goes into the easing, once for all elements, and
 * the keyframes only describe how the style depends on the value. For a plain
 * `translateY(v)` that is two of them instead of one per moment.
 */
import type { SpringSamples } from "./spring";

export interface TrackStyle {
  transform?: string;
  opacity?: number;
  clipPath?: string;
}

export type Prop = keyof TrackStyle;
export const PROPS: readonly Prop[] = ["transform", "opacity", "clipPath"];
const NEUTRAL: Record<Prop, string> = { transform: "none", opacity: "1", clipPath: "none" };

/** The run as the browser gets it: eased progress 0..1 spans `lo`..`hi`. */
export interface Curve {
  lo: number;
  hi: number;
  /** null: the browser has no `linear()`, so keyframes must carry the spring. */
  easing: string | null;
  samples: SpringSamples;
}

const round = (v: number, digits: number): string => String(Number(v.toFixed(digits)));

export function makeCurve(samples: SpringSamples, canEase: boolean): Curve {
  const lo = Math.min(...samples.x);
  const hi = Math.max(...samples.x);
  const end = samples.t.at(-1)!;
  const stops = samples.x.map(
    (x, i) => `${round((x - lo) / (hi - lo), 6)} ${round((samples.t[i]! / end) * 100, 4)}%`,
  );
  return { lo, hi, samples, easing: canEase ? `linear(${stops.join(", ")})` : null };
}

const MAX_FRAMES = 64;
const MAX_ROUNDS = 8;
const NUMBER = /-?\d*\.?\d+(?:e[-+]?\d+)?/gi;

interface Point {
  at: number;
  style: Record<Prop, string | undefined>;
  /** Text with the numbers taken out, and the numbers. */
  shape: string;
  nums: number[];
}

/** Largest error nobody sees: a quarter pixel, a share of a scale, a
 * percentage or a degree, one step of 100 of an opacity. */
const known = new Map<string, number[]>();
function tolerances(shape: string): number[] {
  let t = known.get(shape);
  if (t) return t;
  t = [];
  const [transform, opacity, clip] = shape.split("|");
  for (const [text, plain] of [[transform!, 0.001], [opacity!, 0.01], [clip!, 0.001]] as const)
    for (const rest of text.split("#").slice(1)) t.push(rest.startsWith("px") ? 0.25 : /^(%|deg)/.test(rest) ? 0.05 : plain);
  if (known.size > 200) known.clear();
  known.set(shape, t);
  return t;
}

/** Keyframes for `fn`, or null if nothing changes along the way. */
export function buildFrames(
  fn: (v: number) => TrackStyle,
  curve: Curve,
): PropertyIndexedKeyframes | null {
  const { lo, hi, samples } = curve;
  const point = (at: number, v: number): Point => {
    const s = fn(v);
    const style = {} as Point["style"];
    let text = "";
    for (const p of PROPS) {
      style[p] = s[p] === undefined ? undefined : String(s[p]);
      text += `${style[p] ?? ""}|`;
    }
    const nums: number[] = [];
    const shape = text.replace(NUMBER, (d) => (nums.push(Number(d)), "#"));
    return { at, style, shape, nums };
  };

  let points: Point[];
  if (curve.easing === null) {
    const end = samples.t.at(-1)!;
    points = samples.x.map((x, i) => point(samples.t[i]! / end, x));
  } else {
    // Probes lie on halves of halves, so a finer round finds many of them here.
    const had = new Map<number, Point>();
    const at = (f: number): Point => {
      let p = had.get(f);
      if (!p) had.set(f, (p = point(f, f === 1 ? hi : lo + f * (hi - lo))));
      return p;
    };
    points = subdivide(at);
  }

  const frames: Partial<Record<Prop, string[]>> = {};
  for (const p of PROPS) {
    if (!points.some((q) => q.style[p] !== undefined)) continue;
    const values = points.map((q) => q.style[p] ?? NEUTRAL[p]);
    // Something that does not change needs no animation, and no layer.
    if (values.some((v) => v !== values[0])) frames[p] = values;
  }
  if (Object.keys(frames).length === 0) return null;
  return { ...frames, offset: points.map((q) => q.at) };
}

/** Halves every stretch that is not a straight line until all are. */
function subdivide(at: (f: number) => Point): Point[] {
  const straight = (a: Point, b: Point, probes: number): boolean => {
    if (a.shape !== b.shape) return false;
    const tol = tolerances(a.shape);
    for (let i = 1; i <= probes; i++) {
      const f = i / (probes + 1);
      const p = at(a.at + f * (b.at - a.at));
      if (p.shape !== a.shape) return false;
      for (let n = 0; n < p.nums.length; n++) {
        const line = a.nums[n]! + f * (b.nums[n]! - a.nums[n]!);
        if (Math.abs(p.nums[n]! - line) > tol[n]!) return false;
      }
    }
    return true;
  };
  let points = [at(0), at(1)];
  let open = [true]; // per stretch: still to be checked
  for (let round = 0; round < MAX_ROUNDS && open.includes(true); round++) {
    const next: Point[] = [points[0]!];
    const nextOpen: boolean[] = [];
    let budget = MAX_FRAMES - points.length;
    for (let i = 0; i < open.length; i++) {
      const a = points[i]!;
      const b = points[i + 1]!;
      if (open[i] && budget > 0 && !straight(a, b, round === 0 ? 7 : 3)) {
        next.push(at((a.at + b.at) / 2), b);
        nextOpen.push(true, true);
        budget--;
      } else {
        next.push(b);
        nextOpen.push(false);
      }
    }
    points = next;
    open = nextOpen;
  }
  return points;
}
