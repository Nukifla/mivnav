// A leg as it is shown and followed: the document's leg and what is known
// about it.

import type { GeoPoint } from "../../../../core/chrome/geo";
import type { DepthProfile } from "../../routing";
import type { NoWay, PlanLeg, PlanStop, PlanWay } from "../types";
import type { Answer } from "./ask";
import type { DocLeg } from "./doc";
import { lineNm, straightWay, wayOf, withEnds } from "./line";

export function noWayWords(no: NonNullable<Answer["noWay"]>, from: PlanStop, to: PlanStop, needM: number): NoWay {
  const name = no.kind === "start_shallow" ? from.name : to.name;
  const title =
    no.kind === "land"
      ? "That is on land"
      : no.kind === "no_way"
        ? "No way there"
        : name && !(no.kind === "start_shallow" && from.boat)
          ? `${name} is too shallow`
          : no.kind === "start_shallow"
            ? "Too shallow at the start"
            : "Too shallow there";
  return { title, at: no.at, depthM: no.depthM, needM: no.needM ?? (no.depthM !== undefined ? needM : undefined) };
}

export type ShownLine = Pick<PlanWay, "points" | "checkManually">;

export interface LegFacts {
  leg: DocLeg;
  from: PlanStop;
  to: PlanStop;
  answer: Answer | undefined;
  /** Why there is no answer, `""`: none came. Undefined: not so. */
  failed: string | undefined;
  /** The line so far, while it is planned. */
  rough: readonly GeoPoint[] | undefined;
  /** The line shown last between these two stops. */
  before: ShownLine | undefined;
  needM: number;
}

export function buildLeg(f: LegFacts): PlanLeg {
  const { leg, from, to } = f;
  const made = (state: PlanLeg["state"], ways: readonly PlanWay[], chosen: number, extra: Partial<PlanLeg> = {}): PlanLeg => {
    const way = ways[chosen] ?? ways[0]!;
    return {
      mode: leg.mode,
      state,
      ways,
      chosen: ways[chosen] ? chosen : 0,
      points: way.points,
      nm: way.nm,
      approximate: way.approximate,
      checkManually: way.checkManually,
      ...(way.reasons ? { reasons: way.reasons } : {}),
      ...(way.sailed ? { sailed: way.sailed } : {}),
      ...extra,
    };
  };
  const straight = (): PlanWay => straightWay(from, to);
  if (leg.mode === "straight") return made("ok", [straight()], 0);
  if (leg.given) return made("ok", [leg.given], 0);
  if (f.answer?.state === "ok") return made("ok", f.answer.ways, leg.chosen);
  if (f.answer) {
    const { points } = f.answer.ways[0]!;
    const way = wayOf(points, points.slice(1).map(() => true));
    return made("none", [way], 0, { noWay: noWayWords(f.answer.noWay!, from, to, f.needM) });
  }
  if (f.failed !== undefined) return made("offline", [straight()], 0, f.failed ? { why: f.failed } : {});
  const line = f.rough ?? (f.before ? withEnds(f.before.points, from, to) : undefined);
  // The mark stays with the line it was on, or it would blink at every change.
  const marks = f.rough ? [] : f.before?.checkManually;
  const way = line ? wayOf(line, line.slice(1).map(() => true), marks) : straight();
  return { ...made("planning", [way], 0), ways: [], nm: lineNm(way.points) };
}

export function withDepths(leg: PlanLeg, d: DepthProfile | undefined, needM: number): PlanLeg {
  if (!d) return leg;
  const shallowEnd = d.endDepthM !== null && d.endDepthM < needM;
  const blocked = leg.mode === "straight" && d.blocked !== null;
  if (!d.least && !shallowEnd && !blocked) return leg;
  return {
    ...leg,
    ...(d.least ? { least: d.least } : {}),
    ...(shallowEnd ? { shallowEndM: d.endDepthM! } : {}),
    ...(blocked ? { blockedAt: d.blocked! } : {}),
  };
}
