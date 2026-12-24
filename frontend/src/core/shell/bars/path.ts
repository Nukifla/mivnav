// The way from one scene to the next, driven by one number: the px a finger
// moves. The lower edge of the bar in hand (`lead`) follows it; every other
// number of every bar goes along in proportion. No DOM.

import { clamp, lerp, MORPH, TAB } from "../nav/layout";
import type { Pose } from "./layout";

export type Poses = Readonly<Record<string, Pose>>;

export interface Path {
  lead: string;
  /** Rising, one for each scene. */
  stops: readonly number[];
  poses: readonly Poses[];
  /** What a bar caught in flight is off the path, wearing off with travel. */
  off?: { at: number; by: Poses };
}

const KEYS = ["x", "w", "nl", "nr", "h", "y", "g", "full", "wr", "row", "ix", "iy", "iw", "ih", "nx", "ny", "ns", "no", "tx", "ty", "ts", "to", "ax", "ay", "ex", "ey", "by", "bo"] as const satisfies readonly (keyof Pose)[];

const each = (f: (k: keyof Pose) => number): Pose => {
  const out = {} as Pose;
  for (const k of KEYS) out[k] = f(k);
  return out;
};
export const mix = (a: Pose, b: Pose, t: number): Pose => each((k) => lerp(a[k], b[k], t));
export const samePose = (a: Pose, b: Pose, slack = 0.01): boolean => KEYS.every((k) => Math.abs(a[k] - b[k]) <= slack);
export const samePoses = (a: Poses, b: Poses): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => b[k] !== undefined && samePose(a[k]!, b[k]!));
};

/** Travel over which an offset wears off. */
const WEAR = 80;

/** Further than the last scene: only the bar in hand gives, by `px`. */
function past(p: Poses, lead: string, px: number): Poses {
  const l = p[lead];
  if (!l || px === 0) return p;
  // A tab is never shorter than itself: it moves up.
  const h = Math.max(TAB, l.h + px);
  const d = h - l.h;
  return { ...p, [lead]: { ...l, h, by: l.by + (l.bo > 0 ? d : 0), y: l.y + Math.min(0, px - d) } };
}

export function posesAt(p: Path, v: number): Poses {
  const last = p.stops.length - 1;
  let out: Poses;
  if (v <= p.stops[0]!) out = past(p.poses[0]!, p.lead, v - p.stops[0]!);
  else if (v >= p.stops[last]!) out = past(p.poses[last]!, p.lead, v - p.stops[last]!);
  else {
    let i = 0;
    while (v > p.stops[i + 1]!) i++;
    const t = (v - p.stops[i]!) / (p.stops[i + 1]! - p.stops[i]!);
    const [a, b] = [p.poses[i]!, p.poses[i + 1]!];
    const mixed: Record<string, Pose> = {};
    for (const k of Object.keys(b)) mixed[k] = a[k] ? mix(a[k]!, b[k]!, t) : b[k]!;
    out = mixed;
  }
  const { off } = p;
  const left = off ? 1 - Math.min(1, Math.abs(v - off.at) / WEAR) : 0;
  if (!off || left === 0) return out;
  const moved: Record<string, Pose> = {};
  for (const k of Object.keys(out)) {
    const d = off.by[k];
    moved[k] = d ? each((n) => out[k]![n] + d[n] * left) : out[k]!;
  }
  return moved;
}

/** The way to `to` from where everything is now, past `via` if that lies in
 * between. The number rises when the lead's edge goes down, so a finger's
 * speed can be handed on as it is. */
export function wayTo(from: Poses, to: Poses, lead: string, via?: Poses): { path: Path; at: number; end: number } {
  const start: Record<string, Pose> = {};
  for (const k of Object.keys(to)) start[k] = from[k] ?? to[k]!;
  const edge = (p: Poses): number => (p[lead] ? p[lead]!.h + p[lead]!.y : 0);
  const [a, b] = [edge(start), edge(to)];
  const all: Poses[] = [start, to];
  if (via) {
    const m = edge(via);
    if (Math.min(m - Math.min(a, b), Math.max(a, b) - m) > 8) all.splice(1, 0, via);
  }
  if (b < a) all.reverse();
  const stops = [0];
  for (let i = 1; i < all.length; i++) stops.push(stops[i - 1]! + Math.max(MORPH, edge(all[i]!) - edge(all[i - 1]!)));
  const len = stops.at(-1)!;
  return { path: { lead, stops, poses: all }, at: b < a ? len : 0, end: b < a ? 0 : len };
}

/** A pull on `lead` through its sizes, taken hold of as things are now. */
export function pullPath(now: Poses, sizes: readonly Poses[], lead: string): { path: Path; at: number } {
  const edge = (p: Poses): number => p[lead]!.h;
  const stops = [0];
  for (let i = 1; i < sizes.length; i++) {
    const d = edge(sizes[i]!) - edge(sizes[i - 1]!);
    stops.push(stops[i - 1]! + (sizes[i - 1]![lead]!.g === 0 ? Math.max(MORPH, d) : d));
  }
  const h = now[lead]!.h;
  let at = 0;
  for (let i = 1; i < sizes.length; i++) {
    const [a, b] = [edge(sizes[i - 1]!), edge(sizes[i]!)];
    if (h > a) at = lerp(stops[i - 1]!, stops[i]!, clamp((h - a) / Math.max(1, b - a), 0, 1));
  }
  const path: Path = { lead, stops, poses: sizes };
  const there = posesAt(path, at);
  const by: Record<string, Pose> = {};
  let any = false;
  for (const k of Object.keys(there)) {
    const n = now[k];
    if (!n || samePose(n, there[k]!, 0.05)) continue;
    any = true;
    by[k] = each((f) => n[f] - there[k]![f]);
  }
  return { path: any ? { ...path, off: { at, by } } : path, at };
}

/** A finger past either end meets resistance. */
export function heldBack(p: Path, v: number): number {
  const end = p.stops.at(-1)!;
  if (v > end) return end + Math.min(40, (v - end) * 0.2);
  return v < 0 ? Math.max(-14, v * 0.25) : v;
}
