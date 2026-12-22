/**
 * Closed-form damped spring (mass 1). Position and speed at any moment come
 * straight from the formula, so an animation can be handed to the browser whole
 * and still be interrupted exactly, without stepping it or reading the DOM.
 */
export interface SpringSpec {
  stiffness: number;
  damping: number;
}

/** Tuned by hand in the prototype. All sit near critical: quick, no wobble. */
export const SPRING = {
  sheet: { stiffness: 340, damping: 37 },
  card: { stiffness: 360, damping: 38 },
  snap: { stiffness: 420, damping: 40 },
  /** A whole screen of travel: slow enough to see where it went. */
  page: { stiffness: 190, damping: 27.5 },
  soft: { stiffness: 160, damping: 26 },
} as const satisfies Record<string, SpringSpec>;

/** Longest animation we will ever build; an undamped spring never settles. */
export const MAX_SECONDS = 10;

/** The two decaying basis functions, `e^-at·cos` and `e^-at·sin/w` (or their
 * hyperbolic / critical forms). One pair covers all three damping regimes. */
function basis(s: SpringSpec, t: number): { c: number; s: number } {
  const a = s.damping / 2;
  const disc = a * a - s.stiffness;
  if (Math.abs(disc) < 1e-9 * s.stiffness) {
    const e = Math.exp(-a * t);
    return { c: e, s: e * t };
  }
  const w = Math.sqrt(Math.abs(disc));
  if (disc < 0) {
    const e = Math.exp(-a * t);
    return { c: e * Math.cos(w * t), s: (e * Math.sin(w * t)) / w };
  }
  // Two plain exponentials: cosh/sinh would overflow for a stiff damper.
  const slow = Math.exp(-(a - w) * t);
  const fast = Math.exp(-(a + w) * t);
  return { c: (slow + fast) / 2, s: (slow - fast) / (2 * w) };
}

export function springAt(
  from: number,
  to: number,
  v0: number,
  s: SpringSpec,
  tSec: number,
): { x: number; v: number } {
  if (tSec <= 0) return { x: from, v: v0 };
  const y0 = from - to;
  const a = s.damping / 2;
  const b = basis(s, tSec);
  return {
    x: to + y0 * b.c + (v0 + a * y0) * b.s,
    v: v0 * b.c - (a * v0 + s.stiffness * y0) * b.s,
  };
}

/** Seconds until the spring is within `eps` of `to` and stays there. */
export function springDuration(
  from: number,
  to: number,
  v0: number,
  s: SpringSpec,
  eps: number,
): number {
  const a = s.damping / 2;
  const disc = a * a - s.stiffness;
  const w = Math.sqrt(Math.abs(disc));
  const y = Math.abs(from - to);
  const b = Math.abs(v0 + a * (from - to));
  if (y <= eps && v0 === 0) return 0;
  if (!(a > 0)) return MAX_SECONDS;
  // An upper bound without the oscillation. |sin(wt)/w| is under both t and
  // 1/w; taking the smaller keeps it tight right next to critical damping.
  const envelope = (t: number): number => {
    if (disc > 1e-9 * s.stiffness) {
      const k = basis(s, t);
      return y * k.c + b * k.s;
    }
    return Math.exp(-a * t) * (y + b * Math.min(t, 1 / w));
  };
  // The bound may rise first (a throw), but only falls after `peak`.
  const peak = 1 / (disc > 0 ? a - w : a);
  let lo = -1;
  let hi = 0;
  for (let i = 0; i <= 8; i++) {
    const t = (peak * i) / 8;
    if (envelope(t) > eps) {
      lo = t;
      hi = t + peak / 8;
    }
  }
  if (lo < 0) return 0;
  while (envelope(hi) > eps) {
    if (hi >= MAX_SECONDS) return MAX_SECONDS;
    lo = hi;
    hi *= 1.5;
  }
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (envelope(mid) > eps) lo = mid;
    else hi = mid;
  }
  return Math.min(hi, MAX_SECONDS);
}

export interface SpringSamples {
  /** Seconds, ascending, first 0, last the duration. */
  t: number[];
  x: number[];
}

const MAX_SAMPLES = 200;
const LONGEST_STEP = 1 / 30;

/**
 * Points to join with straight lines. Dense where the curve bends, sparse
 * where it does not, so the lines stay within about 1/4000 of the travel of the
 * true curve (0.2 px on a full phone screen) at any refresh rate, in fewer
 * points than one per 120 Hz frame.
 */
export function sampleSpring(
  from: number,
  to: number,
  v0: number,
  s: SpringSpec,
  duration: number,
): SpringSamples {
  const travel = springTravel(from, to, v0, s);
  // A long wobble does not fit; loosen until it does.
  for (let slack = 1; ; slack *= 1.5) {
    const out = sampleWithin(from, to, v0, s, duration, travel, slack);
    if (out) return out;
  }
}

function sampleWithin(
  from: number,
  to: number,
  v0: number,
  s: SpringSpec,
  duration: number,
  travel: number,
  slack: number,
): SpringSamples | null {
  const bend = (8 * travel * slack * slack) / 4000;
  const step = (p: { x: number; v: number }): number => {
    const acc = Math.abs(s.stiffness * (p.x - to) + s.damping * p.v);
    return Math.min(LONGEST_STEP * slack, Math.sqrt(bend / acc));
  };
  const out: SpringSamples = { t: [0], x: [from] };
  let t = 0;
  let p = { x: from, v: v0 };
  while (out.t.length < MAX_SAMPLES) {
    let h = step(p);
    // Look ahead as well: the bend may be about to grow.
    h = Math.min(h, step(springAt(from, to, v0, s, t + h)));
    t += h;
    if (t >= duration - h / 4) {
      // Land exactly on the target; the last line absorbs what was left.
      out.t.push(duration);
      out.x.push(to);
      return out;
    }
    p = springAt(from, to, v0, s, t);
    out.t.push(t);
    out.x.push(p.x);
  }
  return null;
}

/** Roughly how far this spring will move: the yardstick for "close enough",
 * so the same code serves pixels, page numbers and 0..1 fractions. */
export function springTravel(from: number, to: number, v0: number, s: SpringSpec): number {
  return Math.max(Math.abs(to - from), (0.37 * Math.abs(v0)) / Math.sqrt(s.stiffness));
}
