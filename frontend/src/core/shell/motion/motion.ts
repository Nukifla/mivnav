/**
 * One moving number and the elements that follow it.
 *
 * A finger writes styles directly (`set`). A release (`to`) hands the whole
 * spring to the browser as Web Animations, so it keeps running while the main
 * thread is busy. Where it is at any moment is computed, never read back.
 */
import { prefersReducedMotion } from "../../media";
import { beginMotion } from "./busy";
import { buildFrames, makeCurve, PROPS, type Curve, type Prop, type TrackStyle } from "./frames";
import {
  SPRING,
  sampleSpring,
  springAt,
  springDuration,
  springTravel,
  type SpringSpec,
} from "./spring";

export interface Motion {
  value(): number;
  /** Units per second; 0 unless an animation is running. */
  velocity(): number;
  target(): number;
  /** An animation is running (a finger moving it does not count). */
  moving(): boolean;
  /** Jump, or follow a finger. Writes every track before returning. */
  set(v: number): void;
  /** Spring to `target`, keeping the current speed unless `velocity` is given.
   * Resolves at rest or when interrupted. */
  to(target: number, opts?: { velocity?: number; spring?: SpringSpec }): Promise<void>;
  /** Stop where it is now and return that value. */
  grab(): number;
  /**
   * `fn` may be any function of the value, but must return the same properties
   * and the same transform functions in the same order for every value. One
   * element's property belongs to one motion. `clipPath` can trail `transform`
   * by a frame: where edges must meet exactly, clip with an `overflow: hidden`
   * box and two opposite transforms.
   */
  track(el: HTMLElement | SVGElement, fn: (v: number) => TrackStyle): () => void;
  /** What the tracks work with has changed (a size): write them again, or
   * run on with new keyframes. Where it is and where it goes stay the same. */
  refresh(): void;
  /** After every `to()` that arrives, also one that had nowhere to go. */
  onRest(cb: (v: number) => void): () => void;
  dispose(): void;
}

export type AnimationHandle = Pick<Animation, "startTime" | "onfinish" | "cancel">;

/** What the engine needs from the browser; tests bring their own. */
export interface MotionEnv {
  /** Milliseconds on the document timeline. */
  now(): number;
  /** Move without animating: reduced motion, or nobody is looking. */
  still(): boolean;
  /** Starts at `startTime` on the timeline. `timing` is one object per run. */
  animate(
    el: Element,
    frames: PropertyIndexedKeyframes,
    timing: EffectTiming,
    startTime: number,
  ): AnimationHandle;
  after(ms: number, cb: () => void): () => void;
  nextFrame(cb: (time: number) => void): () => void;
  hold(): () => void;
  /** The browser knows `linear()` easing (Safari only since 17.2). */
  canEase: boolean;
}

/** The timeline only ticks with frames. Behind by more than this, a long task
 * is in the way and the real clock is closer to what is on the screen. */
const STALE_CLOCK_MS = 34;

/** All tracks of a run share one timing. Copying an effect that already has it
 * is several times cheaper than having the long easing parsed per element. */
let template: { timing: EffectTiming; effect: KeyframeEffect } | null = null;

const browserEnv: MotionEnv = {
  now() {
    const real = performance.now();
    const line = document.timeline.currentTime;
    return typeof line === "number" && real - line < STALE_CLOCK_MS ? line : real;
  },
  still: () => prefersReducedMotion() || document.hidden,
  animate(el, frames, timing, startTime) {
    if (template?.timing !== timing) {
      template = { timing, effect: new KeyframeEffect(null, null, timing) };
    }
    const effect = new KeyframeEffect(template.effect);
    effect.target = el;
    effect.setKeyframes(frames);
    const a = new Animation(effect);
    a.startTime = startTime; // also what sets it running
    return a;
  },
  after(ms, cb) {
    const id = setTimeout(cb, ms);
    return () => clearTimeout(id);
  },
  nextFrame(cb) {
    const id = requestAnimationFrame(cb);
    return () => cancelAnimationFrame(id);
  },
  hold: beginMotion,
  canEase:
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("animation-timing-function", "linear(0, 1)"),
};

/** Done when within this share of the travel: under half a pixel on a tablet. */
const SETTLED = 1 / 2000;
/** Smaller moves than this are rounding noise in any unit we use. */
const NOISE = 1e-5;
/** A first frame later than this would show the animation already under way. */
const LATE_FRAME_MS = 40;
/** Backstop for the browser's own finish event (hidden tab, removed element). */
const FINISH_SLACK_MS = 100;
/** Two writes this close are a finger, not a one-off jump. */
const FINGER_GAP_MS = 100;
/** A finger that has rested this long gives its layers back. */
const IDLE_MS = 1000;

/** will-change per element, counted: several motions may share one element. */
const layers = new WeakMap<Element, Map<string, number>>();

function countLayer(el: HTMLElement | SVGElement, props: readonly string[], by: 1 | -1): void {
  let counts = layers.get(el);
  if (!counts) layers.set(el, (counts = new Map()));
  for (const p of props) {
    const n = (counts.get(p) ?? 0) + by;
    if (n > 0) counts.set(p, n);
    else counts.delete(p);
  }
  el.style.willChange = [...counts.keys()].join(", ");
}

interface Track {
  el: HTMLElement | SVGElement;
  fn: (v: number) => TrackStyle;
  written: Partial<Record<Prop, string>>;
  anims: AnimationHandle[];
  /** Properties currently promoted to their own layer. */
  promoted: readonly string[] | null;
}

interface Run {
  from: number;
  to: number;
  v0: number;
  spring: SpringSpec;
  /** Timeline ms. */
  start: number;
  /** Seconds. */
  duration: number;
  curve: Curve;
  timing: EffectTiming;
  release: () => void;
  stopTimer: () => void;
  stopFrame: () => void;
}

export function createMotion(
  initial: number,
  spring: SpringSpec = SPRING.sheet,
  env: MotionEnv = browserEnv,
): Motion {
  const tracks = new Set<Track>();
  const restCbs = new Set<(v: number) => void>();
  let resting = initial; // the value whenever no run is active
  let goal = initial;
  let run: Run | null = null;
  let arrival: { promise: Promise<void>; resolve: () => void } | null = null;
  let lastSet = -Infinity;
  let stopIdle: (() => void) | null = null;
  let disposed = false;

  const at = (r: Run): { x: number; v: number } => {
    const t = (env.now() - r.start) / 1000;
    return t >= r.duration ? { x: r.to, v: 0 } : springAt(r.from, r.to, r.v0, r.spring, t);
  };

  const write = (tr: Track, v: number): void => {
    const style = tr.fn(v);
    for (const p of PROPS) {
      const raw = style[p];
      if (raw === undefined && tr.written[p] === undefined) continue;
      const css = raw === undefined ? "" : String(raw);
      if (tr.written[p] === css) continue;
      tr.written[p] = css;
      tr.el.style[p] = css;
    }
  };

  const promote = (): void => {
    for (const tr of tracks) {
      if (tr.promoted) continue;
      tr.promoted = (["transform", "opacity"] as const).filter((p) => tr.written[p]);
      countLayer(tr.el, tr.promoted, 1);
    }
  };

  const demote = (tr: Track): void => {
    if (tr.promoted) countLayer(tr.el, tr.promoted, -1);
    tr.promoted = null;
  };

  /** Layers for a finger: kept while it keeps moving, given back by themselves,
   * so a caller that never follows up with `to()` leaves nothing behind. */
  const promoteForFinger = (): void => {
    promote();
    if (stopIdle) return;
    const check = (): void => {
      stopIdle = null;
      if (run) return; // the run cleans up when it ends
      const left = lastSet + IDLE_MS - env.now();
      if (left > 1) stopIdle = env.after(left, check);
      else tracks.forEach(demote);
    };
    stopIdle = env.after(IDLE_MS, check);
  };

  const cancelAnims = (tr: Track): void => {
    for (const a of tr.anims) {
      a.onfinish = null;
      a.cancel();
    }
    tr.anims = [];
  };

  /** Only starts the animation; style writes come after all tracks have theirs,
   * because animate() makes the browser bring pending styles up to date. */
  const animate = (tr: Track, r: Run): void => {
    const frames = buildFrames(tr.fn, r.curve);
    if (!frames) return;
    // One clock for all tracks, late joiners included.
    const a = env.animate(tr.el, frames, r.timing, r.start);
    a.onfinish = () => {
      if (run === r) settle(r);
    };
    tr.anims.push(a);
  };

  /** Drops the run without touching styles. */
  const endRun = (r: Run): void => {
    run = null;
    r.stopTimer();
    r.stopFrame();
    r.release();
  };

  const arrive = (): void => {
    const done = arrival;
    arrival = null;
    done?.resolve();
  };

  /** Stops a running animation exactly where it is. */
  const freeze = (): void => {
    const r = run;
    if (!r) return;
    resting = at(r).x;
    endRun(r);
    for (const tr of tracks) {
      write(tr, resting);
      cancelAnims(tr);
    }
    arrive();
  };

  const rested = (): void => {
    for (const cb of [...restCbs]) {
      try {
        cb(resting);
      } catch (err) {
        console.error(err); // one listener must not stop the others
      }
    }
  };

  const settle = (r: Run): void => {
    resting = r.to;
    endRun(r); // first: a throwing track must not keep the busy gate shut
    const done = arrival;
    arrival = null;
    for (const tr of tracks) {
      write(tr, r.to);
      cancelAnims(tr);
      demote(tr);
    }
    rested();
    done?.resolve();
  };

  const armTimer = (r: Run): void => {
    const slack = [...tracks].some((tr) => tr.anims.length > 0) ? FINISH_SLACK_MS : 0;
    const left = r.start + r.duration * 1000 - env.now();
    r.stopTimer = env.after(Math.max(0, left) + slack, () => {
      if (run !== r) return;
      if (env.now() - r.start >= r.duration * 1000 - 1) settle(r);
      else armTimer(r);
    });
  };

  const jump = (target: number): Promise<void> => {
    freeze();
    resting = goal = target;
    for (const tr of tracks) {
      write(tr, target);
      demote(tr);
    }
    // Report a moment later, as an animation would: callers get one order of
    // events whether or not anything moved.
    let resolve = (): void => {};
    const promise = new Promise<void>((ok) => (resolve = ok));
    const mine = (arrival = { promise, resolve });
    queueMicrotask(() => {
      if (arrival !== mine) return;
      arrival = null;
      rested();
      resolve();
    });
    return promise;
  };

  return {
    value: () => (run ? at(run).x : resting),
    velocity: () => (run ? at(run).v : 0),
    target: () => goal,
    moving: () => run !== null,

    set(v) {
      if (run) {
        const r = run;
        endRun(r);
        tracks.forEach(cancelAnims);
      }
      arrive();
      resting = goal = v;
      for (const tr of tracks) write(tr, v);
      if (disposed) return;
      const now = env.now();
      if (now - lastSet < FINGER_GAP_MS || stopIdle) promoteForFinger();
      lastSet = now;
    },

    grab() {
      freeze();
      goal = resting;
      arrive();
      if (!disposed) {
        lastSet = env.now();
        promoteForFinger();
      }
      return resting;
    },

    to(target, opts) {
      const how = opts?.spring ?? spring;
      if (run && arrival && target === goal && opts?.velocity === undefined && how === run.spring) {
        return arrival.promise; // already on its way
      }
      if (disposed || env.still()) return jump(target);

      const now = env.now();
      const old = run;
      const here = old ? at(old) : { x: resting, v: 0 };
      const v0 = opts?.velocity ?? here.v;
      const eps = Math.max(springTravel(here.x, target, v0, how) * SETTLED, NOISE);
      const duration = springDuration(here.x, target, v0, how, eps);
      if (!(duration > 0)) return jump(target);

      if (old) endRun(old);
      arrive();
      resting = here.x;
      goal = target;
      const samples = sampleSpring(here.x, target, v0, how, duration);
      const curve = makeCurve(samples, env.canEase);
      const r: Run = {
        from: here.x,
        to: target,
        v0,
        spring: how,
        start: now,
        duration,
        curve,
        timing: { duration: duration * 1000, easing: curve.easing ?? "linear", fill: "both" },
        release: env.hold(),
        stopTimer: () => {},
        stopFrame: () => {},
      };
      run = r;
      let resolve = (): void => {};
      const promise = new Promise<void>((ok) => (resolve = ok));
      arrival = { promise, resolve };
      try {
        const before = [...tracks].flatMap((tr) => tr.anims);
        for (const tr of tracks) {
          tr.anims = [];
          animate(tr, r);
        }
        for (const a of before) {
          a.onfinish = null;
          a.cancel();
        }
        // The end is in place underneath from the start: when the animation
        // stops there is nothing left to do, however late we hear about it.
        for (const tr of tracks) write(tr, target);
        promote();
      } finally {
        armTimer(r); // whatever a track did, the run ends
      }
      // Started from rest, but the first frame got held up: begin at that frame
      // rather than skip the part nobody saw. Not when it was already moving,
      // because then the screen has moved on in the meantime.
      if (!old) {
        r.stopFrame = env.nextFrame((time) => {
          if (run !== r || time - r.start < LATE_FRAME_MS) return;
          r.start = time - 8;
          for (const tr of tracks) for (const a of tr.anims) a.startTime = r.start;
          r.stopTimer();
          armTimer(r);
        });
      }
      return promise;
    },

    track(el, fn) {
      const tr: Track = { el, fn, written: {}, anims: [], promoted: null };
      if (disposed) {
        write(tr, resting);
        return () => {};
      }
      tracks.add(tr);
      if (run) {
        animate(tr, run);
        write(tr, run.to);
        promote();
      } else {
        write(tr, resting);
        if (stopIdle) promote();
      }
      return () => {
        if (!tracks.delete(tr)) return;
        if (run) write(tr, at(run).x);
        cancelAnims(tr);
        demote(tr);
      };
    },

    refresh() {
      for (const tr of tracks) {
        if (!run) {
          write(tr, resting);
          continue;
        }
        const before = tr.anims;
        tr.anims = [];
        animate(tr, run);
        for (const a of before) {
          a.onfinish = null;
          a.cancel();
        }
        write(tr, run.to);
      }
      if (run) promote();
    },

    onRest(cb) {
      restCbs.add(cb);
      return () => restCbs.delete(cb);
    },

    dispose() {
      disposed = true;
      restCbs.clear();
      freeze();
      arrive();
      goal = resting;
      stopIdle?.();
      stopIdle = null;
      tracks.forEach(demote);
      tracks.clear();
    },
  };
}
