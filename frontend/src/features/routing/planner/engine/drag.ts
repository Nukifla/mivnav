// One drag of a stop, or of a new one pulled out of a leg. A move only notes
// where the finger is; the two legs at the stop are asked for one after the
// other, as fast as the router answers, always for the newest place.

import type { GeoPoint } from "../../../../core/chrome/geo";
import type { LegMode, LiveFrame, LiveLeg, PlanLeg, PlanStop } from "../types";
import type { DragSource, Question } from "./ask";
import type { ShownLine } from "./legs";
import { bare, lineNm, nearestOnLine } from "./line";
import type { TimedLeg } from "./timeline";

export interface DragView {
  readonly stops: readonly PlanStop[];
  readonly legs: readonly TimedLeg[];
}

export interface DragDeps {
  /** The stops as they will be when let go. */
  stops: readonly PlanStop[];
  index: number;
  /** The legs at rest; for a pulled leg it stands in `legs` twice. */
  legs: readonly PlanLeg[];
  pulled: boolean;
  /** `into`: for the leg that arrives at the stop. */
  ask(from: GeoPoint, to: GeoPoint, into: boolean): Question;
  emit(f: LiveFrame): void;
  /** At the pace of the answers. */
  show(v: DragView): void;
  now(): number;
}

interface Side {
  into: boolean;
  mode: LegMode;
  /** The end that stays. */
  other: GeoPoint;
  line: LiveLeg;
  /** The line is straight and ends at the finger. */
  straight: boolean;
  /** The move its answer is for. */
  answered: number;
  answeredAt: number;
}

/** A rough line is shown only when the last answer is older than this: the two
 * in turn would flicker. */
const ROUGH_AFTER_MS = 1500;
const STRAIGHT_PACE_MS = 100;

export interface Drag {
  source: DragSource;
  move(to: GeoPoint): void;
  readonly moved: boolean;
  readonly at: GeoPoint;
  /** The last line into and out of the stop. */
  lines(): { into: ShownLine | null; out: ShownLine | null };
}

const shownOf = (l: LiveLeg): ShownLine => ({ points: l.points, checkManually: l.checkManually ?? [] });

export function startDrag(d: DragDeps): Drag {
  const { stops, index } = d;
  const stop = stops[index]!;
  let at: GeoPoint = bare(stop);
  let moves = 0;
  let shownAt = 0;
  let pending: { side: Side; move: number } | null = null;

  const side = (into: boolean): Side | null => {
    const other = stops[into ? index - 1 : index + 1];
    const leg = d.legs[into ? index - 1 : index];
    if (!other || !leg) return null;
    let { points, approximate, checkManually } = leg;
    if (d.pulled) {
      const near = nearestOnLine(points, stop);
      points = into
        ? [...points.slice(0, near.piece + 1), bare(stop)]
        : [bare(stop), ...points.slice(near.piece + 1)];
      const cut = <T>(list: readonly T[]): readonly T[] => (into ? list.slice(0, near.piece + 1) : list.slice(near.piece));
      approximate = cut(approximate);
      checkManually = cut(checkManually);
    }
    const straight = leg.mode === "straight";
    return {
      into,
      mode: leg.mode,
      other: bare(other),
      line: {
        mode: leg.mode,
        points,
        checked: straight || leg.state === "ok",
        none: leg.state === "none",
        ...(leg.state === "ok" && !straight ? { approximate, checkManually } : {}),
      },
      straight,
      answered: 0,
      answeredAt: -Infinity,
    };
  };
  const into = side(true);
  const out = side(false);
  const sides = [into, out].filter((s) => s !== null);

  const direct = (s: Side): readonly GeoPoint[] => (s.into ? [s.other, at] : [at, s.other]);

  const emit = (): void =>
    d.emit({ stopId: stop.id, at, index, into: into?.line ?? null, out: out?.line ?? null });

  const show = (): void => {
    shownAt = d.now();
    const timed = (l: LiveLeg): TimedLeg => ({
      points: l.points,
      nm: lineNm(l.points),
      noWay: l.none ? { title: "No way there" } : undefined,
    });
    d.show({
      stops: stops.map((s, i) => (i === index ? { ...s, ...at, boat: false } : s)),
      legs: d.legs.map((l, i) =>
        into && i === index - 1 ? timed(into.line) : out && i === index ? timed(out.line) : l,
      ),
    });
  };

  const setStraight = (s: Side, none: boolean): void => {
    s.straight = true;
    s.line = { mode: s.mode, points: direct(s), checked: none || s.mode === "straight", none };
  };

  return {
    source: {
      next() {
        let s: Side | null = null;
        for (const o of sides) {
          if (o.mode === "auto" && o.answered < moves && (!s || o.answered < s.answered)) s = o;
        }
        if (!s) return null;
        pending = { side: s, move: moves };
        return s.into ? d.ask(s.other, at, true) : d.ask(at, s.other, false);
      },
      answer(_, a) {
        if (!pending) return;
        const { side: s, move } = pending;
        pending = null;
        s.answered = move;
        s.answeredAt = d.now();
        if (a?.state === "ok") {
          s.straight = false;
          const { points, approximate, checkManually } = a.ways[0]!;
          s.line = { mode: "auto", points, approximate, checkManually, checked: true, none: false };
        } else setStraight(s, a !== null);
        emit();
        show();
      },
      rough(_, points) {
        const s = pending?.side;
        if (!s || d.now() - s.answeredAt < ROUGH_AFTER_MS) return;
        s.straight = false;
        s.line = { mode: "auto", points, checked: false, none: false };
        emit();
      },
    },
    move(to) {
      at = bare(to);
      moves++;
      for (const s of sides) if (s.straight) s.line = { ...s.line, points: direct(s) };
      emit();
      if (sides.every((s) => s.mode === "straight") && d.now() - shownAt >= STRAIGHT_PACE_MS) show();
    },
    get moved() {
      return moves > 0;
    },
    get at() {
      return at;
    },
    lines: () => ({ into: into && shownOf(into.line), out: out && shownOf(out.line) }),
  };
}
