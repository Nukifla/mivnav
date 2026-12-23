// What the bar at the top of the chart needs to know, and what it can ask for.
// Core may not know the features, so they implement this:
// `features/route/navSource.ts` and `features/anchor/navSource.ts`.
//
// Every accessor is plain numbers (`null` = not known, drawn as "—"); the bar
// does the wording. Old numbers stay readable: `stale` says they are old.

import type { Accessor } from "solid-js";
import type { Motion } from "../motion";

/** 0 only the line and a small tab, 1 one row (two on a phone), 2 everything. */
export type Stage = 0 | 1 | 2;

/** The numbers are last known, because the GPS or the link is gone. */
export interface NavStale {
  why: "gps" | "link";
  /** Seconds. */
  age: number;
}

interface NavCommon {
  /** There is something to show. The first active source in the list wins. */
  active: Accessor<boolean>;
  stale: Accessor<NavStale | null>;
  /** Wall clock, ms, once a second. */
  now: Accessor<number>;
}

/** One mark ahead of or behind the boat. The object stays the same while the
 * route does, so a list row is never rebuilt for a new speed. */
export interface NavMark {
  id: string;
  /** Position in the route's own list. */
  index: number;
  name: string;
  /** Its place along the whole route, 0..1. */
  at: number;
  /** The leg that arrives here; null for the route's first point. */
  courseDeg: number | null;
  legNm: number | null;
}

export interface RouteLive {
  dtwNm: number;
  dtgNm: number;
  brgDeg: number;
  /** Infinity when lying still. */
  ttwSec: number;
  ttdSec: number;
  sogKn: number | null;
  /** `R`: the boat is right of the track. */
  xte: { nm: number; side: "L" | "R" } | null;
  /** Share of the route behind the boat, 0..1. */
  done: number;
}

export interface RouteNav extends NavCommon {
  kind: "route";
  /** Every mark of the followed route, in order. */
  marks: Accessor<readonly NavMark[]>;
  /** Index of the mark steered to; -1 while there is none. */
  target: Accessor<number>;
  /** Degrees to turn at that mark, negative to port. Null at the last one. */
  turnDeg: Accessor<number | null>;
  /** Null without any position. */
  live: Accessor<RouteLive | null>;
  /** When mark `index` is reached, ms. Null when passed or lying still. */
  etaMs(index: number): number | null;
  /** The boat is far enough off the line to be worth a colour. */
  offTrack: Accessor<boolean>;
  previous(): Promise<unknown>;
  next(): Promise<unknown>;
  stop(): Promise<unknown>;
  startAt(markId: string): Promise<unknown>;
  /** Change the route under way; null while nothing here can do that. */
  edit?: Accessor<(() => void) | null>;
}

/** What became of the last thing asked for. */
export interface NavMessage {
  text: string;
  tone: "notice" | "alarm";
}

export interface AnchorNav extends NavCommon {
  kind: "anchor";
  /** Marked, chain going out, and nothing is watching yet. */
  dropping: Accessor<boolean>;
  /** SignalK's alarm is on. Never worked out from the numbers here. */
  dragging: Accessor<boolean>;
  outM: Accessor<number | null>;
  limitM: Accessor<number | null>;
  furthestM: Accessor<number | null>;
  /** Boat to anchor. */
  bearingDeg: Accessor<number | null>;
  mostWindMs: Accessor<number | null>;
  leastDepthM: Accessor<number | null>;
  /** Since the drop, positive to the right. */
  windShiftDeg: Accessor<number | null>;
  droppedMs: Accessor<number | null>;
  /** Distance from the anchor over the last hour, oldest first, null = gap. */
  history(): { stepS: number; samples: ArrayLike<number | null> };
  /** The limit "set here" would give now. While dropping: the chosen one. */
  hereM: Accessor<number | null>;
  /** Asked for but not yet confirmed by SignalK. */
  wantedM: Accessor<number | null>;
  /** Commands can get through. */
  ready: Accessor<boolean>;
  /** While dropping it changes the choice, else the limit itself. */
  step(deltaM: number): void;
  setHere(): void;
  raise(): void;
  message: Accessor<NavMessage | null>;
  dismissMessage(): void;
}

export type NavSource = RouteNav | AnchorNav;

/** Px, relative to the box the shell is mounted in. */
export interface ShellRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The bar's lower edge, so other things can keep clear of it frame by frame
 * (the alarm card) or once it rests (the chart's cover). */
export interface BarEdge {
  motion: Motion;
  /** Px below the top of the rect when the motion is at `v`. */
  at(v: number): number;
  /** Where it is, or will be when it stops. */
  rest: Accessor<number>;
}

export interface NavBarApi {
  edge: BarEdge;
  stage: Accessor<Stage>;
  setStage(s: Stage): void;
  /** What a tap does: small to everything, anything else to small. */
  step(): void;
}
