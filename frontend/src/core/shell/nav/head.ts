// What the top row says, for either job, as strings. Working it out in one
// place keeps the two forms alike, and lets the bar set only text that changed.

import { clock, degrees, lasting, metres, NONE, range, staleTag, staleText, steerText, steerTo, turnText } from "./facts";
import type { NavSource } from "./types";

export type Icon = { kind: "turn"; deg: number } | { kind: "flag" | "anchor" | "left" | "right" };

export interface HeadView {
  icon: Icon;
  /** Beside the icon. */
  angle: string;
  value: string;
  unit: string;
  title: string;
  sub: string;
  /** The part of `sub` that is the news. */
  subBold: string;
  /** `sub` is a warning. */
  warn: boolean;
  /** Before `time`, in the tab only. */
  pre: string;
  time: string;
  timeLabel: string;
  end: string;
  endLabel: string;
  old: boolean;
}

/** The tab when it has something to say: all amber, its own words. */
export interface TabNote {
  icon: Icon;
  value: string;
  unit: string;
  note: string;
  old: boolean;
}

/** Nearer than this to a mark that turns, the bar fills with colour. */
export const NEAR_NM = 0.26;

export function headView(s: NavSource, o: { short: boolean; narrow: boolean }): HeadView {
  const old = s.stale();
  const lost = old ? staleText(old, o.narrow) : "";
  if (s.kind === "anchor") {
    const out = s.outM();
    const limit = s.limitM();
    const since = s.droppedMs();
    const drop = s.dropping();
    const wanted = s.wantedM();
    const known = since !== null && !drop && !old;
    return {
      icon: { kind: "anchor" },
      angle: s.bearingDeg() === null ? "" : degrees(s.bearingDeg()),
      value: out === null ? NONE : String(Math.round(out)),
      unit: out === null ? "" : "m",
      title: drop ? (o.short ? "Letting out" : "Letting out chain") : "At anchor",
      sub: old ? lost : drop ? "no alarm yet" : known ? "for " : "alarm is on",
      subBold: known ? lasting(Math.max(0, (s.now() - since) / 1000)) : "",
      warn: old !== null || drop,
      pre: limit === null ? "" : "of ",
      time: limit === null ? "Off" : metres(limit),
      timeLabel: wanted !== null ? `setting ${wanted} m` : limit === null ? "alarm" : "limit",
      end: metres(s.furthestM()),
      endLabel: "furthest",
      old: old !== null,
    };
  }
  const live = s.live();
  const mark = s.marks()[s.target()];
  const next = s.marks()[s.target() + 1];
  const turn = s.turnDeg();
  const eta = clock(live && Number.isFinite(live.ttdSec) ? s.now() + live.ttdSec * 1000 : null, s.now());
  const r = range(live?.dtwNm);
  const off = s.offTrack();
  return {
    icon: turn === null ? { kind: "flag" } : { kind: "turn", deg: Math.round(turn) },
    angle: turnText(turn),
    value: r.v,
    unit: r.u,
    title: mark?.name ?? NONE,
    sub: old ? lost : off ? steerText(live?.xte, o.short) : next ? `${o.narrow ? "then" : "new course"} ` : "last mark",
    subBold: old || off || !next ? "" : degrees(next.courseDeg),
    warn: old !== null || off,
    pre: "",
    time: lasting(live?.ttdSec),
    timeLabel: "time left",
    end: eta.time,
    endLabel: eta.day ? `ETA ${eta.day}` : "ETA",
    old: old !== null,
  };
}

export function tabNote(s: NavSource): TabNote | null {
  const old = s.stale();
  if (s.kind === "anchor") {
    if (!old && !s.dropping()) return null;
    const out = s.outM();
    return {
      icon: { kind: "anchor" },
      value: out === null ? NONE : String(Math.round(out)),
      unit: out === null ? "" : "m",
      note: old ? staleTag(old) : "No alarm",
      old: old !== null,
    };
  }
  const live = s.live();
  if (old) {
    const turn = s.turnDeg();
    const r = range(live?.dtwNm);
    return { icon: turn === null ? { kind: "flag" } : { kind: "turn", deg: Math.round(turn) }, value: r.v, unit: r.u, note: staleTag(old), old: true };
  }
  if (!s.offTrack()) return null;
  const r = range(live?.xte?.nm);
  return { icon: { kind: steerTo(live?.xte) ?? "left" }, value: r.v, unit: r.u, note: "off track", old: false };
}

/** Close to a turn, and nothing more important to say. */
export function isNear(s: NavSource): boolean {
  if (s.kind !== "route" || s.stale() || s.offTrack()) return false;
  const live = s.live();
  return live !== null && live.dtwNm < NEAR_NM;
}

/** How much of the line is filled, 0..1; null without a scale. */
export function lineShare(s: NavSource): number | null {
  if (s.kind === "route") return s.live()?.done ?? null;
  const limit = s.limitM();
  const out = s.outM();
  return limit === null || out === null || limit <= 0 ? null : Math.min(1, Math.max(0, out / limit));
}

/** Where the furthest point sits on the line. */
export function furthestShare(s: NavSource): number | null {
  if (s.kind === "route") return null;
  const limit = s.limitM();
  const most = s.furthestM();
  return limit === null || most === null || limit <= 0 ? null : Math.min(1, Math.max(0, most / limit));
}
