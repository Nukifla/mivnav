// Everything asked of the router goes through here, one request at a time:
// first what the finger is dragging, then the one place pointed at, then the
// plan at rest (a quick answer for every leg, then the full one). What is more
// urgent drops a less urgent request that is under way. Answers are
// remembered, so the same question is not asked twice and undo is instant.

import type { GeoPoint } from "../../../../core/chrome/geo";
import { PlanError, type NoWayKind, type RouterAnswer, type RouterQuestion, type WaySoFar } from "../../routing";
import type { PlanWay } from "../types";
import { bare, straightNm, wayIsOther, wayOf } from "./line";
import { Lru } from "./lru";

export interface Question {
  readonly from: GeoPoint;
  readonly to: GeoPoint;
  /** Counts up when the boat's needs change in Settings: what was answered
   * before no longer holds. */
  readonly boat: number;
  /** By the wind for a boat leaving then. Quick answers do without. */
  readonly wind?: { readonly departMs: number; readonly speedKn: number };
}

export interface Answer {
  readonly state: "ok" | "none";
  /** The best, and one that is clearly another. Never empty. */
  readonly ways: readonly PlanWay[];
  /** Asked for by the wind, and planned without: why. */
  readonly noWind?: string;
  readonly noWay?: { readonly kind: NoWayKind; readonly at?: GeoPoint; readonly depthM?: number; readonly needM?: number };
}

const spot = (p: GeoPoint): string => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;
/** Of the same leg whatever the wind: what a quick answer is kept by. */
const plainOf = (q: Question): string => `${spot(q.from)}>${spot(q.to)}|${q.boat}`;
export const keyOf = (q: Question): string => plainOf(q) + (q.wind ? `~${q.wind.departMs}@${q.wind.speedKn}` : "");
const plain = (key: string): string => key.split("~", 1)[0]!;

/** So far off the water it needs a boat may start: a chart with one wide
 * depth area says that of open water. Further, there is something between. */
const START_GAP_NM = 0.5;

/** Not every trouble leaves no way: one to a place nobody gets to goes to the
 * water nearest to it, with only the last piece not checked, and the boat is
 * where it is, so only what follows the first piece has to hold. */
function stillAWay(kind: NoWayKind, { points, approximate }: PlanWay): boolean {
  if (kind === "land" || kind === "start_shallow") return true;
  if (kind !== "no_way" || !approximate.some(Boolean)) return false;
  // Only the ends may be unchecked, with a real route between them.
  const inner = approximate.slice(1, -1);
  if (inner.some(Boolean) || approximate.every(Boolean)) return false;
  return !approximate[0] || straightNm(points[0]!, points[1]!) < START_GAP_NM;
}

export function answerFrom(r: RouterAnswer): Answer {
  const [best, ...others] = r.ways.map((w) => ({
    ...wayOf(w.waypoints, w.approximateLegs, w.checkManuallyLegs, w.checkReasons),
    ...(w.better?.length ? { gains: w.better } : {}),
    ...(w.sailed ? { sailed: w.sailed } : {}),
  }));
  const nothing = best!.approximate.length > 0 && best!.approximate.every(Boolean);
  if (nothing || (r.noWay && !stillAWay(r.noWay.kind, best!))) {
    return { state: "none", ways: [best!], noWay: r.noWay ?? { kind: "no_way" } };
  }
  const noWind = r.noWind ? { noWind: r.noWind } : {};
  const i = others.findIndex((w) => wayIsOther(best!, w));
  if (i < 0) return { state: "ok", ways: [best!], ...noWind };
  const gains = r.ways[i + 1]!.worse;
  return { state: "ok", ways: [gains?.length ? { ...best!, gains } : best!, others[i]!], ...noWind };
}

/** Only a full plan looks for the water nearest to a place on land. */
const askInFull = (a: Answer): boolean => a.state === "none" && a.noWay?.kind === "land";

/** What a drag wants to know. */
export interface DragSource {
  /** The next question for where the finger is now; null: nothing new. */
  next(): Question | null;
  /** null: no answer to be had here, now. */
  answer(q: Question, a: Answer | null): void;
  rough(q: Question, points: readonly GeoPoint[]): void;
}

export interface Asker {
  /** The best answer there is for a leg at rest. */
  best(q: Question): Answer | undefined;
  /** By the wind, and the answer for that is still to come. */
  pending(q: Question): boolean;
  /** No answer from the router, and none remembered: why, `""` when it did not
   * answer at all. */
  failed(q: Question): string | undefined;
  /** The line so far of the leg being planned. */
  rough(q: Question): readonly GeoPoint[] | undefined;
  remember(q: Question, a: Answer): void;
  /** The plan at rest: these legs, in this order. */
  rest(qs: readonly Question[]): void;
  /** Begin a drag, or end it with null and then say what is at rest. */
  drag(source: DragSource | null): void;
  /** The finger moved. */
  moved(): void;
  /** The place pointed at. The newest call wins, an older one gets null. An
   * answer is null when there is none to be had. */
  preview(qs: readonly Question[]): Promise<readonly (Answer | null)[] | null>;
  /** Drop everything under way. */
  stop(): void;
}

export interface AskerDeps {
  ask(
    q: RouterQuestion,
    opts: { signal: AbortSignal; onRough: (way: WaySoFar) => void },
  ): Promise<RouterAnswer>;
  /** An answer, a rough line or a failure for the plan at rest came in. */
  changed(): void;
  /** What the router reckons the boat needs. */
  learned?(needM: number | undefined, mastM: number | undefined): void;
  retryMs?: number;
  liveTimeoutMs?: number;
}

const DRAG = 3;
const PREVIEW = 2;
const QUICK = 1;
const FULL = 0;

interface Job {
  prio: number;
  q: Question;
  key: string;
  live: boolean;
}

/**
 * Under a finger, a quick answer that takes longer than this is none. At rest
 * it is waited for: in new waters the router first opens its map, which can
 * take half a minute on a small server.
 */
const LIVE_TIMEOUT_MS = 8000;
/** After a failure the finger does not hammer a router that is not there. */
const DRAG_PAUSE_MS = 700;
const CROWDED_PAUSE_MS = 120;
/** A router that is busy with a long search. */
const BUSY_RETRY_MS = 15_000;
/** It has no map of these waters yet, say. */
const UNABLE_RETRY_MS = 30_000;
/** Turned away so often in a row, the router is stuck: say so, ask later. */
const MAX_CROWDED = 3;

export function createAsker(deps: AskerDeps): Asker {
  const retryMs = deps.retryMs ?? 4000;
  const liveTimeoutMs = deps.liveTimeoutMs ?? LIVE_TIMEOUT_MS;
  const full = new Lru<Answer>(300);
  const quick = new Lru<Answer>(300);
  // Apart, so a long drag does not push out what undo wants back.
  const passing = new Lru<Answer>(200);
  /** By the leg, the last answer by the wind: shown until the one for another
   * departure is there. */
  const windy = new Lru<Answer>(100);
  /** Only a full plan can answer these. */
  const noLive = new Set<string>();
  /** Why there is no answer, as `failed` gives it. */
  const failures = new Map<string, string>();
  // An older server does not know `live`.
  let liveKnown = true;
  let turnedAway = 0;

  let wanted: readonly { q: Question; key: string }[] = [];
  let source: DragSource | null = null;
  let pointed: { qs: { q: Question; key: string }[]; done: (a: readonly (Answer | null)[] | null) => void } | null = null;
  let flight: (Job & { abort: AbortController }) | null = null;
  let sketch: { key: string; points: readonly GeoPoint[] } | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let pause: ReturnType<typeof setTimeout> | undefined;

  const peek = (key: string): Answer | undefined => full.get(key) ?? quick.get(plain(key)) ?? passing.get(plain(key));
  /** As `peek`, without a quick "on land". */
  const final = (key: string): Answer | undefined => {
    const a = peek(key);
    return a && !full.get(key) && askInFull(a) ? undefined : a;
  };
  const best = (q: Question): Answer | undefined => {
    const key = keyOf(q);
    const a = full.get(key) ?? (q.wind && windy.get(plain(key))) ?? quick.get(plain(key));
    if (a) return a;
    const p = passing.get(plain(key));
    if (!p || askInFull(p)) return undefined;
    quick.set(plain(key), p);
    return p;
  };

  const pickDrag = (s: DragSource): Job | null => {
    // Bounded: a source that always has a question must not lock the screen.
    for (let i = 0; i < 8; i++) {
      const q = s.next();
      if (!q) return null;
      const key = keyOf(q);
      const a = peek(key);
      if (!a) return { prio: DRAG, q, key, live: liveKnown };
      s.answer(q, a);
    }
    return null;
  };

  const pickPreview = (): Job | null => {
    const p = pointed!;
    const open = p.qs.find(({ key }) => !peek(key) && !noLive.has(plain(key)) && !failures.has(key));
    if (open) return { prio: PREVIEW, ...open, live: liveKnown };
    const unsure = p.qs.find(({ key }) => !final(key) && passing.get(plain(key)) && !failures.has(key));
    if (unsure) return { prio: PREVIEW, ...unsure, live: false };
    pointed = null;
    p.done(p.qs.map(({ key }) => final(key) ?? null));
    return null;
  };

  const pickRest = (): Job | null => {
    const unanswered = wanted.find(({ q, key }) => !best(q) && !noLive.has(plain(key)) && !failures.has(key));
    if (unanswered) return { prio: liveKnown ? QUICK : FULL, ...unanswered, live: liveKnown };
    const unfinished = wanted.find(
      // No way is no way: the slow search would only say so later.
      ({ q, key }) => !full.get(key) && !failures.has(key) && best(q)?.state !== "none",
    );
    return unfinished ? { prio: FULL, ...unfinished, live: false } : null;
  };

  const pick = (): Job | null => {
    if (pause !== undefined) return null;
    if (source) return pickDrag(source);
    return (pointed ? pickPreview() : null) ?? pickRest();
  };

  const isWanted = (key: string): boolean => wanted.some((w) => w.key === key);

  const drop = (): void => {
    const f = flight;
    flight = null;
    sketch = null;
    f?.abort.abort();
  };

  const askLater = (job: Job, why: string, ms: number): void => {
    failures.set(job.key, why);
    clearTimeout(retry);
    retry = setTimeout(() => {
      failures.clear();
      pump();
    }, ms);
  };

  const settle = (job: Job, r: RouterAnswer): void => {
    deps.learned?.(r.needM, r.mastM);
    failures.delete(job.key);
    turnedAway = 0;
    if (r.liveUnavailable && job.live) {
      noLive.add(plain(job.key));
      if (job.prio === DRAG) source?.answer(job.q, null);
      return;
    }
    if (r.liveUnavailable) return askLater(job, r.warnings.at(-1) ?? "", deps.retryMs ?? UNABLE_RETRY_MS);
    const a = answerFrom(r);
    if (job.live && askInFull(a)) {
      noLive.add(plain(job.key));
      passing.set(plain(job.key), a);
    } else if (job.live) (job.prio === QUICK ? quick : passing).set(plain(job.key), a);
    else {
      full.set(job.key, a);
      if (job.q.wind) windy.set(plain(job.key), a);
    }
    if (job.prio === DRAG) source?.answer(job.q, a);
  };

  const fail = (job: Job, e: unknown): void => {
    if (job.live && e instanceof PlanError && e.status === 422) {
      liveKnown = false;
      return;
    }
    // Pushed out by newer ones: just ask again.
    const busy = e instanceof PlanError && e.status === 503;
    turnedAway = busy ? turnedAway + 1 : 0;
    const crowded = job.live && busy && turnedAway < MAX_CROWDED;
    if (!crowded) console.error("route: the router did not answer", e);
    if (job.prio === DRAG || crowded) {
      if (!crowded) source?.answer(job.q, null);
      clearTimeout(pause);
      pause = setTimeout(
        () => {
          pause = undefined;
          pump();
        },
        crowded ? CROWDED_PAUSE_MS : DRAG_PAUSE_MS,
      );
      return;
    }
    askLater(job, "", busy ? BUSY_RETRY_MS : retryMs);
  };

  const run = async (picked: Job): Promise<void> => {
    const abort = new AbortController();
    const job = { ...picked, abort };
    flight = job;
    const { from, to } = job.q;
    let late: ReturnType<typeof setTimeout> | undefined;
    const tooLate = new Promise<never>((_, no) => {
      // Let go meanwhile, it is one for the plan at rest.
      if (job.prio === DRAG) late = setTimeout(() => job.prio === DRAG && no(new Error("too slow")), liveTimeoutMs);
    });
    const asked = deps.ask(
      {
        from,
        to,
        live: job.live || undefined,
        ...(job.q.wind ? { wind: job.q.wind } : {}),
      },
      {
        signal: abort.signal,
        onRough: ({ waypoints }) => {
          if (flight !== job || waypoints.length === 0) return;
          const points = [bare(from), ...waypoints, bare(to)];
          if (job.prio === DRAG) source?.rough(job.q, points);
          else {
            // Pointed at, it may be picked any moment: then it is there.
            sketch = { key: job.key, points };
            if (isWanted(job.key) && !best(job.q)) deps.changed();
          }
        },
      },
    );
    let outcome: { ok: RouterAnswer } | { error: unknown };
    try {
      outcome = { ok: await Promise.race([asked, tooLate]) };
    } catch (error) {
      outcome = { error };
      abort.abort();
      asked.catch(() => {});
    } finally {
      clearTimeout(late);
    }
    if (flight !== job) return; // dropped: its answer is not wanted any more
    flight = null;
    sketch = null;
    if ("ok" in outcome) settle(job, outcome.ok);
    else fail(job, outcome.error);
    if (job.prio !== DRAG && (job.prio !== PREVIEW || isWanted(job.key))) deps.changed();
    pump();
  };

  const pump = (): void => {
    if (flight) return;
    const job = pick();
    if (job && !flight) void run(job);
  };

  /** Something more urgent than `prio` may be under way; the rest goes. */
  const makeRoom = (prio: number): void => {
    if (flight && flight.prio < prio) drop();
  };

  const forgetPointed = (): void => {
    const p = pointed;
    pointed = null;
    p?.done(null);
  };

  return {
    best,
    pending: (q) => {
      const key = keyOf(q);
      return !!q.wind && !full.get(key) && !failures.has(key) && best(q)?.state !== "none";
    },
    failed: (q) => failures.get(keyOf(q)),
    rough: (q) => (sketch && sketch.key === keyOf(q) ? sketch.points : undefined),
    remember: (q, a) => full.set(keyOf(q), a),
    rest(qs) {
      wanted = qs.map((q) => ({ q, key: keyOf(q) }));
      const keys = new Set(wanted.map((w) => w.key));
      if (flight && flight.prio <= QUICK && !keys.has(flight.key)) drop();
      pump();
    },
    drag(s) {
      source = s;
      clearTimeout(pause);
      pause = undefined;
      if (s) {
        forgetPointed();
        makeRoom(DRAG);
        pump();
      } else if (flight?.prio === DRAG) {
        // Perhaps just what the plan at rest will ask: `rest` decides.
        flight.prio = QUICK;
      }
    },
    moved: pump,
    preview(qs) {
      forgetPointed();
      const next = qs.map((q) => ({ q, key: keyOf(q) }));
      if (flight?.prio === PREVIEW && !next.some((n) => n.key === flight!.key)) drop();
      return new Promise((done) => {
        pointed = { qs: next, done };
        if (next.some((n) => !final(n.key))) makeRoom(PREVIEW);
        pump();
      });
    },
    stop() {
      wanted = [];
      source = null;
      forgetPointed();
      drop();
      clearTimeout(retry);
      clearTimeout(pause);
      pause = undefined;
      failures.clear();
    },
  };
}
