// The sheet's words and numbers. Pure.

import { formatCoordinate } from "../../../../core/coordinate";
import type { CheckKind, CheckReason } from "../../routing";
import type { NoWay, PlanLeg, PlanStop } from "../types";
import { duration, nm1 } from "../parts/format";

/** A number and its small unit, in one or two pairs ("5 h 50"). */
export type Figure = readonly (readonly [value: string, unit: string])[];

export const nmFigure = (nm: number): Figure => [[nm < 99.95 ? nm.toFixed(1) : nm.toFixed(0), "nm"]];

export function timeFigure(secs: number): Figure {
  if (!Number.isFinite(secs)) return [["–", ""]];
  const m = Math.round(secs / 60);
  if (m < 60) return [[`${m}`, "min"]];
  return [
    [`${Math.floor(m / 60)}`, "h"],
    [`${m % 60}`.padStart(2, "0"), ""],
  ];
}

export const depthText = (m: number): string => (m >= 100 ? m.toFixed(0) : m.toFixed(1));

/** Whole calendar days from `now` to `ms`, here. */
export function daysAhead(ms: number, now: number): number {
  const a = new Date(ms).setHours(0, 0, 0, 0);
  const b = new Date(now).setHours(0, 0, 0, 0);
  return Math.round((a - b) / 86_400_000);
}

export function arrivalWord(days: number, dark: boolean): string {
  if (days === 1) return "Tomorrow";
  if (days > 1) return `In ${days} days`;
  return dark ? "After dark" : "Arrival";
}

export const placeName = (p: Pick<PlanStop, "name" | "lat" | "lng">): string => p.name || formatCoordinate(p.lat, p.lng);

/** "1.7 m, your boat needs 4.0 m" */
export function noWayText(n: NoWay, needM: number): string {
  const needs = `boat needs ${(n.needM ?? needM).toFixed(1)} m`;
  return n.depthM === undefined ? `Your ${needs}` : `${depthText(n.depthM)} m, your ${needs}`;
}

const WORD: Record<CheckKind, string> = {
  depth: "shallow",
  sounding: "shallow",
  wreck: "wreck",
  rock: "rock",
  obstruction: "obstruction",
  bridge: "bridge",
  unsurveyed: "unsurveyed",
};
export const reasonWord = (r: CheckReason): string => WORD[r.what];

/** Why a leg is one to check: one for each word, the shallowest, in the order
 * above. */
export function worstReasons(leg: Pick<PlanLeg, "reasons"> | undefined): CheckReason[] {
  const worst = new Map<string, CheckReason>();
  const least = (r: CheckReason): number => r.leastM ?? -Infinity;
  for (const r of leg?.reasons ?? []) {
    const had = worst.get(reasonWord(r));
    if (!had || least(r) < least(had)) worst.set(reasonWord(r), r);
  }
  return [...new Set(Object.values(WORD))].flatMap((w) => worst.get(w) ?? []);
}

export const stayFigure = (min: number): readonly [string, string] =>
  min < 60 ? [`${min}`, "min"] : [`${Math.floor(min / 60)}:${`${min % 60}`.padStart(2, "0")}`, "h"];

export const uncheckedText = (leg: Pick<PlanLeg, "why">): string => `Not checked: ${leg.why ?? "no answer from the router"}`;

/** Under a stop's name. The note about the harbour is worth more than the time
 * when both do not fit. */
export function stopLine(leg: PlanLeg, secs: number, stayMin: number, harbour = true): { text: string; warn: string } {
  if (leg.state === "none") return { text: "", warn: leg.noWay?.title ?? "No way there" };
  if (leg.state === "offline") return { text: "", warn: uncheckedText(leg) };
  const straight = leg.mode === "straight";
  if (leg.blockedAt) return { text: nm1(leg.nm), warn: "land or danger" };
  const shallow = leg.shallowEndM !== undefined;
  // Its number comes a moment later and takes the place of the words.
  const check = !shallow && (leg.checkManually.some(Boolean) || (!straight && leg.approximate.some(Boolean)));
  const why = worstReasons(leg).map(reasonWord).join(", ");
  const out = [nm1(leg.nm)];
  if (!((shallow || check) && (straight || stayMin > 0))) out.push(duration(secs));
  if (straight) out.push("straight");
  if (stayMin > 0) out.push(`stay ${duration(stayMin * 60)}`);
  return { text: out.join(", "), warn: shallow ? `${harbour ? "harbour" : "only"} ${depthText(leg.shallowEndM!)} m` : check ? why || "check the chart" : "" };
}

export const lineKind = (l: PlanLeg | undefined): "none" | "dash" | undefined =>
  !l ? undefined : l.state === "none" ? "none" : l.mode === "straight" || l.state === "offline" ? "dash" : undefined;

/** The least charted depth of the whole route. */
export function leastOf(legs: readonly PlanLeg[]): PlanLeg["least"] {
  let out: PlanLeg["least"];
  for (const l of legs) if (l.state === "ok" && l.least && (!out || l.least.m < out.m)) out = l.least;
  return out;
}

export const hasChoice = (l: PlanLeg | undefined): boolean => !!l && l.mode === "auto" && l.state === "ok" && l.ways.length > 1;
