// What a feature can add to an Instrument so the new dashboard can draw it.
// Types only: registry.ts imports this file, and it stays DOM-free at runtime.

import type { Size } from "../config";

export type { Size };

/** Where a value is shown: the shelf, a dashboard card, a pulled-out card, or
 * the PC's row of values. */
export type Form = "shelf" | "card" | "pull" | "row";

/**
 * Where trend lines read their samples. Plain SI values as the server keeps
 * them; `null` is a gap. An unknown series is an empty one, never an error.
 */
export interface HistorySource {
  /** Seconds between two samples. */
  readonly stepS: number;
  /** Reactive: changes whenever `key` got a new sample. */
  version(key: string): number;
  /** The newest `n` samples, oldest first. Not reactive. */
  read(key: string, n: number): ArrayLike<number | null>;
}

/** What every value on screen shares. See ./env.ts. */
export interface ValueEnv {
  history: HistorySource;
  /** Seconds since this screen last heard the boat; `null` while it does.
   * Reactive. Everything is struck through while this is a number. */
  linkAge: () => number | null;
  /** Seconds since the last GPS fix, when that is too long; else `null`. */
  fixAge: () => number | null;
  /** Something is moving on screen: trend lines wait. Not reactive. */
  busy: () => boolean;
}

export interface Stat {
  label: string;
  value: string;
}

export interface DrawCtx {
  w: number;
  h: number;
  /** 0 a tiny mark, 1 medium, 2 large. */
  detail: 0 | 1 | 2;
  env: ValueEnv;
  /** Run a slow redraw (a trend line) soon, at most about twice a second. */
  slow: (draw: () => void) => () => void;
}

/** One drawing: built once, then `update()` changes attributes only. It runs
 * inside the card's effect, so the signals it reads are what re-runs it. */
export interface Drawing {
  el: SVGElement | HTMLElement;
  update(): void;
  /** Nothing to draw yet (no history): the card shows its facts instead. */
  empty?(): boolean;
}
export type Draw = (ctx: DrawCtx) => Drawing;

export interface BodyCtx {
  w: number;
  h: number;
  size: Size;
  form: Form;
  /** Mouse, not finger: compact controls. */
  fine: boolean;
}

/** Controls that replace the drawing (the pilot's buttons). */
export interface Body {
  el: HTMLElement;
  update(): void;
  /** The card went off screen: let go of anything being held. */
  idle?(): void;
  dispose(): void;
  /** Room the controls take on the right of the number, px. */
  right: number;
}

export interface FaceReading {
  value: string;
  unit?: string;
  /** This number rests on the GPS fix, but its alarm is someone else's: the
   * number gets old with the fix, the alarm stays. */
  fromFix?: boolean;
}

export interface InstrumentGraphics {
  /** A short plain name ("Speed"). Defaults to the instrument's label. */
  name?: string;
  /** The instrument's usual letters ("SOG"), shown small beside the name. */
  code?: string;
  /** The number for this look; `null` = no data. Defaults to `read()`. */
  read?: () => FaceReading | null;
  /** Several fixed lines instead of one number (a position). */
  lines?: () => readonly string[] | null;
  /** The widest usual value ("00.0"), so the PC row never shifts. */
  usual?: string;
  /** The value rests on the GPS fix, so it is old when the fix is. */
  needsFix?: boolean;
  /** An alarm somebody has accepted: pale red rather than amber. Only ever
   * asked when the registry already allows `notice`. */
  seen?: () => boolean;
  /** Facts beside the drawing, most important first. */
  stats?: (env: ValueEnv) => readonly Stat[];
  /** The drawing is a circle, and is laid out as one: always, or only large. */
  round?: boolean | "large";
  mini?: Draw;
  medium?: Draw;
  large?: Draw;
  /** Defaults to `large`. */
  pull?: Draw;
  /** Controls instead of a drawing; `null` where this size has none. */
  body?: (ctx: BodyCtx) => Body | null;
}
