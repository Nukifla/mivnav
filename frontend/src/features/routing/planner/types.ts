// The contract between the route planner's parts: the engine (planner.ts), the
// chart (chart/), and the sheet (sheet/, parts/).

import type { Accessor } from "solid-js";
import type { GeoPoint } from "../../../core/chrome/geo";
import type { Route } from "../../../core/routes";
import type { CheckReason, Sailed, WayGain } from "../routing";

/** A place as picked from the list, the chart or a saved route. */
export interface Place extends GeoPoint {
  /** Empty: not known (yet). The planner looks a name up by itself. */
  name: string;
  /** The boat itself: only ever the start. */
  boat?: boolean;
  kind?: "harbour" | "place";
}

export interface PlanStop {
  readonly id: string;
  readonly lng: number;
  readonly lat: number;
  readonly name: string;
  readonly boat: boolean;
  /** A point that only shapes the line: small, unnamed, not in the timetable's times. */
  readonly quiet: boolean;
  readonly stayMin: number;
}

export type LegMode = "auto" | "straight";

/** What the route is planned for: the engine at a set speed, the sails by the
 * wind forecast, or straight lines between points of one's own. */
export type Travel = "engine" | "sail" | "manual";

/** One other departure of the chosen route. */
export interface Leaving {
  readonly secs: number;
  readonly engineSecs: number;
  /** null: not known yet. */
  readonly tacks: number | null;
  readonly mostWindKn: number | null;
  readonly tooWindy: boolean;
  readonly tooHigh?: boolean;
  /** Seconds in rough water; missing: no waves in the forecast. */
  readonly roughSecs?: number;
  /** Only roughly right so far. */
  readonly rough: boolean;
}

export interface PlanWay {
  readonly points: readonly GeoPoint[];
  readonly nm: number;
  /** Per piece of the line: true where the router could not check it. */
  readonly approximate: readonly boolean[];
  /** Per piece: true where the charted depth may or may not do for the boat.
   * A missing entry is false. */
  readonly checkManually: readonly boolean[];
  /** What the chart says there; `leg` is the piece. Comes a moment after
   * `checkManually`, and may stay away. */
  readonly reasons?: readonly CheckReason[];
  /** By the wind: times, engine, tacks. */
  readonly sailed?: Sailed;
  /** What it is better at than the leg's other way, the most telling first. */
  readonly gains?: readonly WayGain[];
}

/** Why there is no way, in words, with the numbers and the spot when known. */
export interface NoWay {
  /** "Orth is too shallow", "Too shallow there", "No way there". */
  readonly title: string;
  readonly at?: GeoPoint;
  /** Charted depth at `at`, metres. */
  readonly depthM?: number;
  /** What the boat needs there, metres. */
  readonly needM?: number;
}

/** The leg arriving at `stops[i + 1]`. */
export interface PlanLeg {
  readonly mode: LegMode;
  /** `offline`: no answer from the router; the line is straight and unchecked. */
  readonly state: "planning" | "ok" | "none" | "offline";
  /** At most two: the chosen way and one clearly different one. */
  readonly ways: readonly PlanWay[];
  readonly chosen: number;
  /** What to draw and measure, both ends included. Never empty. */
  readonly points: readonly GeoPoint[];
  readonly nm: number;
  /** Per piece of `points`: true where nobody checked it (drawn dashed). */
  readonly approximate: readonly boolean[];
  /** As in `PlanWay` (drawn solid, in the warning colour). */
  readonly checkManually: readonly boolean[];
  readonly reasons?: readonly CheckReason[];
  readonly sailed?: Sailed;
  readonly noWay?: NoWay;
  /** Why it is `offline`, when the router said. */
  readonly why?: string;
  /** Least charted depth at sea on this leg, once known. */
  readonly least?: { readonly m: number; readonly at: GeoPoint };
  /** Charted depth at the leg's end when it is less than the boat needs. */
  readonly shallowEndM?: number;
  /** A straight leg meets land or a danger, first here. */
  readonly blockedAt?: GeoPoint;
}

export interface PlanMark {
  readonly id: string;
  readonly name: string;
  /** Distance and time of arrival from the start. */
  readonly nm: number;
  readonly etaMs: number;
  readonly stayMin: number;
}

export interface PlanSummary {
  readonly nm: number;
  readonly secs: number;
  readonly departMs: number;
  readonly etaMs: number;
  /** One per stop. */
  readonly marks: readonly PlanMark[];
  readonly problem: { readonly leg: number; readonly noWay: NoWay } | null;
}

/** Where the boat is when. Stays are gaps in which the place stands still. */
export interface Timeline {
  readonly t0: number;
  readonly t1: number;
  where(ms: number): GeoPoint & { courseDeg: number };
  /** How it goes then; null while the boat lies still. */
  how(ms: number): { kn: number; engine: boolean; wind: { kn: number; off: number } | null; byWind: boolean } | null;
  /** The moment the boat passes nearest to `p`. */
  when(p: GeoPoint): number;
}

/** One picture of a drag, pushed to whoever draws it: never through a signal. */
export interface LiveFrame {
  readonly stopId: string;
  /** Where the finger holds the stop. */
  readonly at: GeoPoint;
  /** Index of the dragged stop in `stops` as it will be when let go. */
  readonly index: number;
  /** Newest answer for the leg into and out of the stop; null = none (an end
   * of the route). `points` is the ANSWER, whose end lags behind `at`:
   * smoothing is the drawer's work (chart/glide.ts). */
  readonly into: LiveLeg | null;
  readonly out: LiveLeg | null;
}
export interface LiveLeg {
  readonly mode: LegMode;
  readonly points: readonly GeoPoint[];
  /** False: rough, not checked against the chart yet, drawn paler. */
  readonly checked: boolean;
  readonly none: boolean;
  /** As in `PlanWay`; not given = none of it. */
  readonly approximate?: readonly boolean[];
  readonly checkManually?: readonly boolean[];
}

export type DragTarget =
  | { readonly stop: string }
  /** Pull the line: makes a new quiet stop on that leg. */
  | { readonly leg: number; readonly at: GeoPoint };

export interface DragHandle {
  readonly stopId: string;
  /** Cheap: call it on every pointer move. */
  move(to: GeoPoint): void;
  /** One undo step. `to.boat` puts the start back on the boat. */
  end(to?: Place): void;
  /** As if it never happened. */
  cancel(): void;
}

export interface Boat {
  /** The shallowest charted depth a route may use, metres. */
  readonly needM: number;
  readonly mastM: number;
}

/** Answer to "how far to there, and how": one place pointed at in the list or
 * with the mouse. */
export interface Preview {
  readonly points: readonly GeoPoint[];
  readonly nm: number;
  readonly secs: number;
  readonly etaMs: number;
  /** For a stop being added: what it adds to the route. */
  readonly extraNm?: number;
  readonly extraSecs?: number;
  readonly none: boolean;
}

export type EditorSession =
  /** A new or saved route; nothing is being changed under way. */
  | { readonly kind: "plan" }
  /** The followed route is being changed. It sails on untouched until Done. */
  | { readonly kind: "sailing"; readonly route: Route };

export interface Planner {
  // ── State at rest (signals; unchanged for the whole length of a drag) ──
  readonly open: Accessor<boolean>;
  readonly session: Accessor<EditorSession>;
  readonly stops: Accessor<readonly PlanStop[]>;
  /** `stops.length - 1` long. */
  readonly legs: Accessor<readonly PlanLeg[]>;
  readonly speedKn: Accessor<number>;
  /** null = leave now. */
  readonly departMs: Accessor<number | null>;
  readonly travel: Accessor<Travel>;
  /** `travel` is "sail": ways are chosen by the wind forecast. */
  readonly byWind: Accessor<boolean>;
  /** Some of it still is the line as it was saved, not one for this wind. */
  readonly asSaved: Accessor<boolean>;
  /** Why they are not after all, or null. */
  readonly noWind: Accessor<string | null>;
  readonly boatNeeds: Accessor<Boat>;
  /** The boat's own position, or null without a fix. */
  readonly boatAt: Accessor<GeoPoint | null>;
  /** Does the start sit where the boat is? False: Save is the main button. */
  readonly startsAtBoat: Accessor<boolean>;
  /** Some leg is still being planned. */
  readonly busy: Accessor<boolean>;
  readonly canUndo: Accessor<boolean>;
  readonly canRedo: Accessor<boolean>;
  readonly savedRoutes: Accessor<readonly Route[]>;
  /** The saved route this plan came from, while it is still the same as it. */
  readonly savedAs: Accessor<Route | null>;
  /** The plan that was closed without sailing it. */
  readonly last: Accessor<{ readonly title: string; readonly nm: number } | null>;

  // ── Follows a drag as well, at the pace of the router's answers ──
  readonly dragging: Accessor<boolean>;
  readonly summary: Accessor<PlanSummary | null>;
  readonly timeline: Accessor<Timeline | null>;

  // ── Changing the plan. Each is one undo step ──
  setRoute(stops: readonly Place[], modes?: readonly LegMode[]): void;
  /** Where a new stop costs least: an index for `addStop`. */
  bestIndex(p: GeoPoint): number;
  addStop(p: Place, index?: number, opts?: { quiet?: boolean; mode?: LegMode }): string;
  updateStop(id: string, p: Place): void;
  removeStop(id: string): void;
  moveStop(from: number, to: number): void;
  reverse(): void;
  setMode(leg: number, mode: LegMode): void;
  chooseWay(leg: number, way: number): void;
  /** Same `tag` shortly after each other = one undo step. */
  setStay(id: string, minutes: number): void;
  setSpeed(kn: number): void;
  /** The plan there is becomes one of that kind; no undo step. */
  setTravel(to: Travel): void;
  /** Look for ways anew where `asSaved`. */
  replan(): void;
  setDepart(ms: number | null): void;
  /** Slider let go: the next `setDepart` is a new undo step. */
  endStep(): void;
  undo(): void;
  redo(): void;

  // ── The same route at other departures, by the wind ──
  /** Which departures are wanted, ms; null: none (any more). */
  watchLeaving(departs: readonly number[] | null): void;
  /** undefined: not known yet; null: beyond the forecast. */
  leaving(departMs: number): Leaving | null | undefined;
  /** "ready"; "asking"; "none": this route has none; "failed": no answer. */
  readonly leavingState: Accessor<"ready" | "asking" | "none" | "failed">;

  // ── Live ──
  beginDrag(target: DragTarget): DragHandle;
  onLive(fn: (f: LiveFrame | null) => void): () => void;
  /** The one place pointed at. Newest call wins: a stale one resolves null. */
  preview(p: Place, how: { kind: "to" | "add" | "change"; id?: string; from?: Place | null }): Promise<Preview | null>;
  /** Depth under a point, metres; null = not charted, "land" = on land. */
  depthAt(p: GeoPoint): Promise<number | "land" | null>;

  // ── The session ──
  /** Go / Done: waits for a leg still being planned, adds the way to the start
   * when that is not the boat, saves, follows, closes. False: did not. */
  go(): Promise<boolean>;
  /** Go was pressed and the way is still being found. */
  readonly going: Accessor<boolean>;
  save(name?: string): Promise<boolean>;
  openSaved(route: Route, opts?: { reversed?: boolean }): void;
  openLast(): void;
  /** Change the followed route: from the boat through the stops still ahead. */
  editSailing(): void;
  /** Close; the plan is kept as `last`. In a sailing session: throws it away. */
  close(): void;
}

/** A place for the "Where to?" list. */
export interface PlaceRow extends Place {
  readonly nm: number;
}

export interface Places {
  /** Harbours nearest to `near`, straight distance, nearest first. */
  nearest(near: GeoPoint, limit: number): Promise<readonly PlaceRow[]>;
  search(q: string, near: GeoPoint, limit: number): Promise<readonly PlaceRow[]>;
  /** The same two (`q` empty: the nearest) from what is here already, at
   * once: rows to show until the answer comes. Not reactive. */
  known(q: string, near: GeoPoint, limit: number): readonly PlaceRow[];
  readonly recent: Accessor<readonly Place[]>;
  remember(p: Place): void;
  /** What is charted there, or "" (then show the position). */
  nameAt(p: GeoPoint): Promise<string>;
}
