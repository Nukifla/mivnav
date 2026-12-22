// Which alarms ask for an answer, which have been accepted, and which come
// back. Pure: a list of what fires now and what we knew before, in; what we
// know now, out.

export interface Firing {
  id: string;
  subject: string;
  /** Accepted where it comes from (SignalK), by anyone. */
  acceptedThere: boolean;
  /** It asks for sound itself. Always false once accepted there. */
  sound: boolean;
  severity: number | null;
}

export interface Mark {
  id: string;
  accepted: boolean;
  /** As the source last had it. */
  there: boolean;
  /** Came back because it got worse. */
  worse: boolean;
  /** Severity when it was accepted. */
  at: number | null;
  /** Did it ask for sound while it was not accepted; null = never seen so. */
  asked: boolean | null;
}
export type Marks = ReadonlyMap<string, Mark>;

export const keyOf = (f: Pick<Firing, "id" | "subject">): string => (f.subject ? `${f.id}|${f.subject}` : f.id);

/** One more on the scale is worse. The slack is for rounding only. */
const STEP = 1 - 1e-9;

function next(was: Mark | undefined, f: Firing): Mark {
  const there = f.acceptedThere;
  const asked = there ? (was?.asked ?? null) : f.sound;
  if (!was) return { id: f.id, accepted: there, there, worse: false, at: there ? f.severity : null, asked };
  if (!was.accepted) {
    // Accepted on another screen. One that came back here is ours to answer.
    if (there && !was.worse) return { ...was, accepted: true, there, at: f.severity, asked };
    return { ...was, there, asked };
  }
  // The source took its acceptance back: it raised the alarm anew.
  if (was.there && !there) return { ...was, accepted: false, there, at: null, asked };
  if (was.at !== null && f.severity !== null && f.severity - was.at >= STEP) {
    return { ...was, accepted: false, there, worse: true, at: null, asked };
  }
  return { ...was, there, at: was.at ?? f.severity, asked };
}

const same = (a: Mark, b: Mark) => (Object.keys(a) as (keyof Mark)[]).every((k) => a[k] === b[k]);

/** Marks of an alarm that stopped are forgotten: the next one is a new danger.
 * Another subject's mark stays while its instrument still fires, so two ships
 * taking turns as the worst don't ask again each time. */
export function judge(was: Marks, firing: readonly Firing[]): Marks {
  const ids = new Set(firing.map((f) => f.id));
  const out = new Map<string, Mark>();
  let changed = false;
  for (const [key, m] of was) {
    if (ids.has(m.id)) out.set(key, m);
    else changed = true;
  }
  for (const f of firing) {
    const key = keyOf(f);
    const before = was.get(key);
    const after = next(before, f);
    if (before && same(before, after)) continue;
    out.set(key, after);
    changed = true;
  }
  return changed ? out : was;
}

export function accept(was: Marks, key: string, severity: number | null): Marks {
  const m = was.get(key);
  if (!m || m.accepted) return was;
  return new Map(was).set(key, { ...m, accepted: true, worse: false, at: severity });
}

/** MOB first, then the other life-or-boat alarms, then the rest; otherwise as
 * registered. Accepting never moves one. */
export const rank = (f: { id: string; critical: boolean }): number => (f.id.startsWith("mob.") ? 0 : f.critical ? 1 : 2);

const NEAR_NM = 0.075;
/**
 * A closest approach on the "one more is worse" scale: 40% closer, but at
 * least 0.03 nm. The last minute counts as one more.
 */
export function collisionSeverity(cpaNm: number, tcpaMin: number): number {
  const cpa = Math.max(0, cpaNm);
  const near = cpa < NEAR_NM ? (NEAR_NM - cpa) / 0.03 : Math.log(cpa / NEAR_NM) / Math.log(0.6);
  return near + (tcpaMin < 1 ? 1 : 0);
}
/** 0.4 m less water. */
export const depthSeverity = (depthM: number): number => -depthM / 0.4;
/** 10 m further out. */
export const anchorSeverity = (outM: number): number => outM / 10;
