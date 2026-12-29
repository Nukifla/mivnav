// The route planner's engine: ties the document (doc.ts), the router (ask.ts),
// a drag (drag.ts), times (timeline.ts) and saving (sail.ts) together behind
// the contract in ../types.ts.

import { batch, createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js";
import { formatCoordinate } from "../../../../core/coordinate";
import type { GeoPoint } from "../../../../core/chrome/geo";
import type { Notice } from "../../../../core/chrome/notices";
import { deviceSetting, storedJson } from "../../../../core/persist";
import { DEFAULT_PLAN_SPEED_KN, type Route, type RoutesClient } from "../../../../core/routes";
import type { ServerConfig } from "../../../../core/serverConfig";
import type { SignalKState } from "../../../../core/signalk";
import { GO_HERE_ROUTE_ID, mintUuid, type RoutesModel } from "../../../route";
import { AUTOROUTING_DEFAULTS, autoroutingConfig, settingsSaved } from "../../config";
import { askLeaving, askRouter, depthProfile, prepareRouting, PlanError, type Course, type DepthProfile, type PlanFetch } from "../../routing";
import type {
  DragHandle,
  DragTarget,
  EditorSession,
  LiveFrame,
  Place,
  Places,
  PlanLeg,
  Planner,
  PlanStop,
  PlanWay,
  Preview,
  Travel,
} from "../types";
import { createAsker, type Answer, type Question } from "./ask";
import * as edit from "./doc";
import type { Doc, History } from "./doc";
import { startDrag, type Drag, type DragView } from "./drag";
import { apartNm, inOrderOf } from "./keep";
import { createLeaving, type LeavingTrip } from "./leaving";
import { buildLeg, withDepths, type ShownLine } from "./legs";
import { bare, lineNm, restOfWay, reversedWay, straightNm, straightWay } from "./line";
import { createPlaces } from "./places";
import { besideRoute, createSail, type Settled } from "./sail";
import { AT_BOAT_NM, coerceLast, fromRoute, keepable, type LastPlan } from "./store";
import { buildTimeline, legMs, summarize } from "./timeline";

export interface PlannerDeps {
  signalk: Pick<SignalKState, "self">;
  client: RoutesClient;
  routes: Pick<RoutesModel, "follow" | "followGoHere">;
  notify?: (n: Notice) => void;
  /** The planner opens or closes: the host's mode follows, and calls
   * `session.enter` / `leave`. */
  enterMode?: () => void;
  leaveMode?: () => void;
  /** Just opened; with a route in it, or empty. */
  onOpen?: (hasRoute: boolean) => void;
  fetch?: PlanFetch;
  mintId?: () => string;
  now?: () => number;
}

/** What the mode calls: the planner is open exactly while its mode is on. */
export interface PlannerSession {
  enter(): void;
  leave(): void;
  /** Open on a new target, from the boat. False without a fix. */
  goTo(to: GeoPoint, label?: string): boolean;
  /** Open with nothing in it, whatever is being followed. */
  openBlank(): void;
}

const CLOCK_MS = 20_000;
/** The start at the boat is moved along when the boat is this far from it. */
const START_MOVES_NM = 0.25;
const DEPTHS_AFTER_MS = 250;
/** So near to each other on average, two lines are the same way. */
const SAME_WAY_NM = 0.5;
/** The wind is asked for a departure this exact: the clock ticking on must not
 * plan everything anew. */
const WIND_STEP_MS = 10 * 60_000;

const sameItems = <T>(a: readonly T[], b: readonly T[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);
const nameKey = (p: GeoPoint): string => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
const pairKey = (a: PlanStop, b: PlanStop): string => `${a.id}>${b.id}`;

export function createPlanner(deps: PlannerDeps): { planner: Planner; places: Places; session: PlannerSession } {
  const { signalk, client } = deps;
  const mintId = deps.mintId ?? mintUuid;
  const now = deps.now ?? Date.now;
  const request: PlanFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const notify = (n: Notice): void => deps.notify?.(n);

  const places = createPlaces({ fetch: request });
  const sail = createSail({ client, routes: deps.routes, notify, mintId });

  // ── State ────────────────────────────────────────────────────────────────
  const [open, setOpen] = createSignal(false);
  const [session, setSession] = createSignal<EditorSession>({ kind: "plan" });
  const [speed, setLastSpeed] = deviceSetting<number>("planner.speed", {
    coerce: (v) => (typeof v === "number" && v > 0 && v <= 60 ? v : DEFAULT_PLAN_SPEED_KN),
  });
  const [travel, setTravelNow] = deviceSetting<Travel>("planner.travel", {
    // It was one switch before: by the wind or not.
    coerce: (v) => (v === "sail" || v === "manual" || v === "engine" ? v : storedJson("planner.wind") === true ? "sail" : "engine"),
  });
  const byWind = (): boolean => travel() === "sail";
  const manual = (): boolean => untrack(travel) === "manual";
  const [hist, setHist] = createSignal<History>(edit.startHistory(edit.emptyDoc(untrack(speed))));
  const [answers, bumpAnswers] = createSignal(0);
  const [depthsIn, bumpDepths] = createSignal(0);
  const [clock, setClock] = createSignal(now());
  const [dragView, setDragView] = createSignal<DragView | null>(null);
  const [dragging, setDragging] = createSignal(false);
  const [going, setGoing] = createSignal(false);
  const [names, setNames] = createSignal<ReadonlyMap<string, string>>(new Map());
  const [last, setLast] = deviceSetting<LastPlan | null>("planner.last", { coerce: coerceLast });
  const doc = createMemo(() => hist().now);

  const boatAt = createMemo<GeoPoint | null>(
    () => {
      const s = signalk.self();
      return s ? { lng: s.lng, lat: s.lat } : null;
    },
    null,
    // Not a new place for every metre: the sheet and the list hang on this.
    { equals: (a, b) => a === b || (!!a && !!b && straightNm(a, b) < 0.005) },
  );
  /** The place itself, for a line that starts there. */
  const boatNow = (): GeoPoint | null =>
    untrack(() => {
      const s = signalk.self();
      return s ? { lng: s.lng, lat: s.lat } : null;
    });

  // ── What the boat needs: set in Settings, told by the router or reckoned ──
  const [config, setConfig] = createSignal(AUTOROUTING_DEFAULTS);
  const [told, setTold] = createSignal<{ needM?: number; mastM?: number }>({});
  const boatNeeds = createMemo(
    () => {
      const c = config();
      const own = signalk.self() as { draftM?: number } | null;
      const draft = own?.draftM ?? c.default_draft_m;
      const round = (m: number): number => Math.round(m * 100) / 100;
      return {
        needM: round(told().needM ?? (c.safety_depth_m > 0 ? Math.max(c.safety_depth_m, draft) : draft + c.under_keel_margin_m)),
        mastM: round(told().mastM ?? c.air_draft_m),
      };
    },
    { needM: 0, mastM: 0 },
    { equals: (a, b) => a.needM === b.needM && a.mastM === b.mastM },
  );
  /** Counts up when a route planned before may be another now. */
  const [boatRev, setBoatRev] = createSignal(0);
  const planAnew = (): void => {
    setBoatRev((n) => n + 1);
    const h = untrack(hist);
    if (h.now.legs.some((l) => l.mode === "auto")) {
      cancelDrag?.();
      put({ ...h, now: edit.otherBoat(h.now) });
    }
  };
  let known: string | null = null;
  const loadConfig = async (): Promise<void> => {
    try {
      const res = await request("/api/config");
      if (!res.ok) return;
      const c = autoroutingConfig(((await res.json()) as { config: ServerConfig }).config);
      const now = JSON.stringify(c);
      const changed = known !== null && known !== now;
      known = now;
      batch(() => {
        setConfig(c);
        if (changed) setTold({});
      });
      if (changed) planAnew();
    } catch {
      // The router says what it reckons with the first answer.
    }
  };

  createEffect(on(settingsSaved, () => void loadConfig(), { defer: true }));

  // ── The router ───────────────────────────────────────────────────────────
  const asker = createAsker({
    ask: (q, o) => askRouter(q, { ...o, fetch: request }),
    changed: () => {
      bumpAnswers((n) => n + 1);
      // By the wind a leg begins when the one before it is known to end.
      if (untrack(byWind)) asker.rest(questions(untrack(doc)));
      settled();
    },
    learned: (needM, mastM) => {
      const t = untrack(told);
      if ((needM ?? t.needM) === t.needM && (mastM ?? t.mastM) === t.mastM) return;
      setTold({ needM: needM ?? t.needM, mastM: mastM ?? t.mastM });
      // Changed on another screen, or the boat reports another draught.
      if (t.needM !== undefined) queueMicrotask(planAnew);
    },
  });
  const question = (from: GeoPoint, to: GeoPoint): Question => ({
    from: bare(from),
    to: bare(to),
    boat: untrack(boatRev),
  });
  /** By the leg, its ways as first found: they keep their order. */
  const firstWays = new Map<string, { q: Question; ways: readonly PlanWay[] }>();
  const placeKey = (q: Question): string => `${nameKey(q.from)}>${nameKey(q.to)}`;
  const inOrder = new WeakMap<Answer, { before: readonly PlanWay[]; answer: Answer }>();
  const bestOf = (q: Question): Answer | undefined => {
    const a = asker.best(q);
    if (!a || !q.wind || a.state !== "ok" || !a.ways[0]!.sailed) return a;
    const key = placeKey(q);
    let first = firstWays.get(key);
    if (!first) {
      // The boat drifted a little: still the same leg.
      const near = [...firstWays.values()].find((f) => nameKey(f.q.to) === nameKey(q.to) && straightNm(f.q.from, q.from) < 2 * START_MOVES_NM);
      first = { q, ways: near ? inOrderOf(near.ways, a.ways) : a.ways };
      firstWays.set(key, first);
    }
    const before = first.ways;
    const had = inOrder.get(a);
    if (had?.before === before) return had.answer;
    const ways = inOrderOf(before, a.ways);
    const answer = ways === a.ways ? a : { ...a, ways };
    inOrder.set(a, { before, answer });
    return answer;
  };
  /** Per leg, what to ask for it; null: nothing. By the wind each leg leaves
   * when the boat gets to its start, as far as that is known. */
  const asks = (d: Doc): (Question | null)[] => {
    const wind = byWind();
    let t = d.departMs ?? clock();
    return d.legs.map((l, i) => {
      const [a, b] = [d.stops[i]!, d.stops[i + 1]!];
      const plain = l.mode === "auto" && !l.given ? question(a, b) : null;
      if (!wind) return plain;
      if (i > 0) t += a.stayMin * 60_000;
      const q = plain && { ...plain, wind: { departMs: Math.ceil(t / WIND_STEP_MS) * WIND_STEP_MS, speedKn: d.speedKn } };
      const ways = q ? bestOf(q)?.ways : l.given ? [l.given] : undefined;
      const way = ways?.[l.chosen] ?? ways?.[0] ?? straightWay(a, b);
      t += legMs(way, d.speedKn);
      return q;
    });
  };
  const questions = (d: Doc): Question[] => untrack(() => asks(d)).filter((q) => q !== null);

  // ── The plan as it is shown ──────────────────────────────────────────────
  const shownStops = new WeakMap<PlanStop, PlanStop>();
  const stops = createMemo<readonly PlanStop[]>(
    () => {
      const known = names();
      const all = doc().stops;
      return all.map((s, i) => {
        const name = s.name || (s.quiet && i < all.length - 1 && i > 0 ? "" : (known.get(nameKey(s)) ?? ""));
        if (name === s.name) return s;
        const had = shownStops.get(s);
        if (had?.name === name) return had;
        const shown = { ...s, name };
        shownStops.set(s, shown);
        return shown;
      });
    },
    [],
    { equals: sameItems },
  );

  /** Depths by the line they were measured along. */
  const depths = new WeakMap<readonly GeoPoint[], { needM: number; d: DepthProfile }>();
  interface Built {
    facts: readonly unknown[];
    bare: PlanLeg;
    leg: PlanLeg;
  }
  let built = new Map<string, Built>();
  /** The line a drag left behind, until its leg is planned. */
  const carried = new Map<string, ShownLine>();
  const legs = createMemo<readonly PlanLeg[]>(
    () => {
      answers();
      depthsIn();
      const d = doc();
      const at = stops();
      const { needM } = boatNeeds();
      boatRev();
      const asked = asks(d);
      const next = new Map<string, Built>();
      const out = d.legs.map((leg, i) => {
        const [from, to] = [at[i]!, at[i + 1]!];
        const key = pairKey(from, to);
        const q = asked[i]!;
        const answer = q ? bestOf(q) : undefined;
        const failed = q && !answer ? asker.failed(q) : undefined;
        const rough = q && !answer ? asker.rough(q) : undefined;
        const had = built.get(key);
        const facts: unknown[] = [leg, from.lng, from.lat, to.lng, to.lat, answer, failed, rough];
        // Its words are the only part a name or the boat changes.
        if (answer?.state === "none") facts.push(from.name, to.name, needM);
        const plain =
          had && sameItems(had.facts, facts)
            ? had.bare
            : buildLeg({ leg, from, to, answer, failed, rough, before: carried.get(key) ?? had?.leg, needM });
        const seen = depths.get(plain.points);
        const shown = plain.state === "ok" ? withDepths(plain, seen?.d, needM) : plain;
        const same =
          had && had.bare === plain && had.leg.least === shown.least && had.leg.shallowEndM === shown.shallowEndM && had.leg.blockedAt === shown.blockedAt;
        const b = { facts, bare: plain, leg: same ? had.leg : shown };
        if (plain.state !== "planning") carried.delete(key);
        next.set(key, b);
        return b.leg;
      });
      built = next;
      return out;
    },
    [],
    { equals: sameItems },
  );
  const busy = createMemo(() => {
    if (legs().some((l) => l.state === "planning")) return true;
    answers();
    return byWind() && asks(doc()).some((q) => q && asker.pending(q));
  });
  const noWind = createMemo(() => {
    answers();
    if (!byWind()) return null;
    for (const q of asks(doc())) {
      const why = q && asker.best(q)?.noWind;
      if (why) return why;
    }
    return null;
  });

  const departs = (): number => doc().departMs ?? clock();
  const shownView = (): DragView => dragView() ?? { stops: stops(), legs: legs() };
  const summary = createMemo(() => {
    const v = shownView();
    return summarize(v.stops, v.legs, doc().speedKn, departs());
  });
  const timeline = createMemo(() => {
    const v = shownView();
    return buildTimeline(v.stops, v.legs, doc().speedKn, departs());
  });

  // ── The same route at other departures ───────────────────────────────────
  const leaving = createLeaving({ ask: (q, o) => askLeaving(q, { ...o, fetch: request }), now });
  const [watched, watchLeaving] = createSignal<readonly number[] | null>(null);
  /** The course each way was first found with. One for another departure along
   * the same water is as good, and would make all the numbers here old. */
  const courses = new Map<string, { course: Course; way: PlanWay; n: number }>();
  const leavingTrip = createMemo<LeavingTrip | null>(
    () => {
      if (!open() || !byWind() || dragging()) return null;
      const at = stops();
      const list = legs();
      const kn = doc().speedKn;
      const out: { course: Course; stayS: number }[] = [];
      const keys: string[] = [];
      for (const [i, l] of list.entries()) {
        const course = l.sailed?.course;
        if (l.state !== "ok" || !course) return null;
        const key = `${nameKey(at[i]!)}>${nameKey(at[i + 1]!)}/${l.chosen}|${boatRev()}`;
        const way = l.ways[l.chosen]!;
        let c = courses.get(key);
        if (!c || (c.way !== way && apartNm(c.way, way) > Math.max(SAME_WAY_NM, way.nm * 0.03))) {
          c = { course, way, n: (c?.n ?? 0) + 1 };
          courses.set(key, c);
        }
        const stayS = i < list.length - 1 ? at[i + 1]!.stayMin * 60 : 0;
        out.push({ course: c.course, stayS });
        keys.push(`${key}#${c.n}+${stayS}`);
      }
      return out.length ? { key: `${keys.join()}@${kn}`, legs: out, speedKn: kn } : null;
    },
    null,
    { equals: (a, b) => a?.key === b?.key },
  );
  createEffect(() => {
    const list = watched();
    const trip = list && leavingTrip();
    const chosen = departs();
    untrack(() => leaving.want(trip, list ?? [], chosen));
  });
  onCleanup(() => leaving.stop());

  const nameOf = (s: PlanStop): string => s.name || formatCoordinate(s.lat, s.lng);
  const title = (): string => {
    const at = untrack(stops);
    const first = at[0]!;
    const from = first.boat ? untrack(names).get(nameKey(first)) || first.name : nameOf(first);
    return `${from} to ${nameOf(at[at.length - 1]!)}`;
  };

  // ── After every change ───────────────────────────────────────────────────
  const looking = new Set<string>();
  const lookUpNames = (d: Doc): void => {
    d.stops.forEach((s, i) => {
      if (s.name && !s.boat) return;
      if (s.quiet && i > 0 && i < d.stops.length - 1) return;
      const key = nameKey(s);
      if (looking.has(key) || untrack(names).has(key)) return;
      looking.add(key);
      void places.nameAt(bare(s)).then((name) => {
        looking.delete(key);
        if (name) setNames((all) => new Map(all).set(key, name));
      });
    });
  };

  let depthTimer: ReturnType<typeof setTimeout> | undefined;
  let measuring = false;
  let canMeasure = true;
  const measureSoon = (): void => {
    clearTimeout(depthTimer);
    if (canMeasure && !measuring) depthTimer = setTimeout(() => void measure(), DEPTHS_AFTER_MS);
  };
  /** The depths along every leg, one after the other, only at rest. */
  const measure = async (): Promise<void> => {
    const { needM } = untrack(boatNeeds);
    const leg = untrack(legs).find((l) => l.state === "ok" && depths.get(l.points)?.needM !== needM);
    if (!untrack(open) || untrack(busy) || drag || !leg || measuring) return;
    measuring = true;
    let d: DepthProfile = { least: null, endDepthM: null, blocked: null, land: false };
    try {
      d = await depthProfile(leg.points, undefined, { fetch: request });
    } catch (e) {
      // An older server has no such thing.
      if (e instanceof PlanError && (e.status === 404 || e.status === 405)) canMeasure = false;
    }
    measuring = false;
    depths.set(leg.points, { needM, d });
    bumpDepths((n) => n + 1);
    measureSoon();
  };

  // Go and Save wait here for the last leg.
  let waiting: ((ready: boolean) => void)[] = [];
  const settled = (): void => {
    if (untrack(busy) || drag) return;
    const all = waiting;
    waiting = [];
    for (const f of all) f(true);
    measureSoon();
  };
  const allPlanned = (): Promise<boolean> => {
    if (!untrack(open)) return Promise.resolve(false);
    if (!untrack(busy)) return Promise.resolve(true);
    return new Promise((done) => waiting.push(done));
  };

  const put = (h: History): void => {
    setHist(h);
    asker.rest(questions(h.now));
    lookUpNames(h.now);
    settled();
  };
  const change = (fn: (d: Doc) => Doc, tag: string | null = null): void => {
    cancelDrag?.();
    const h = untrack(hist);
    const next = edit.commit(h, fn(h.now), now(), tag);
    if (next !== h) put(next);
  };
  /** Not the user's doing: no undo step. */
  const adjust = (fn: (d: Doc) => Doc): void => {
    const h = untrack(hist);
    const doc = fn(h.now);
    if (doc !== h.now) put({ ...h, now: doc });
  };

  // ── The start at the boat ────────────────────────────────────────────────
  const startsAtBoat = createMemo(() => {
    const first = doc().stops[0];
    const boat = boatAt();
    return !!first && (first.boat || (!!boat && straightNm(first, boat) < AT_BOAT_NM));
  });
  /** Bring the start to where the boat is now. On the line already: the rest of it holds. */
  const startAtBoatNow = (beyondNm: number): void => {
    const boat = boatNow();
    const first = untrack(doc).stops[0];
    if (!boat || !first?.boat || straightNm(first, boat) < beyondNm) return;
    const leg = untrack(legs)[0];
    const rest = leg?.mode === "auto" && leg.state === "ok" && !untrack(byWind) ? restOfWay(leg, boat, AT_BOAT_NM) : undefined;
    adjust((d) => edit.moveStart(d, boat, rest));
  };

  createEffect(() => {
    if (!open()) return;
    const tick = setInterval(() => {
      setClock(now());
      if (untrack(byWind) && !drag) asker.rest(questions(untrack(doc)));
      const d = untrack(doc);
      if (d.departMs !== null && d.departMs <= now()) adjust((x) => edit.setDepart(x, null));
      if (!drag && !untrack(going) && !untrack(savedAs)) startAtBoatNow(START_MOVES_NM);
    }, CLOCK_MS);
    onCleanup(() => clearInterval(tick));
  });

  // ── Dragging ─────────────────────────────────────────────────────────────
  const listeners = new Set<(f: LiveFrame | null) => void>();
  const emit = (f: LiveFrame | null): void => {
    for (const fn of listeners) fn(f);
  };
  let drag: Drag | null = null;
  let cancelDrag: (() => void) | null = null;

  const beginDrag = (target: DragTarget): DragHandle => {
    cancelDrag?.();
    const at = untrack(stops);
    const rest = untrack(legs);
    const pulled = "leg" in target;
    const index = pulled ? target.leg + 1 : at.findIndex((s) => s.id === target.stop);
    const id = pulled ? mintId() : target.stop;
    if (index < 0 || (pulled && !rest[target.leg])) {
      return { stopId: id, move: () => {}, end: () => {}, cancel: () => {} };
    }
    const shown = pulled
      ? [...at.slice(0, index), edit.stopFrom({ ...bare(target.at), name: "" }, id, true), ...at.slice(index)]
      : at;
    const mine = startDrag({
      stops: shown,
      index,
      legs: pulled ? [...rest.slice(0, index), rest[target.leg]!, ...rest.slice(index)] : rest,
      pulled,
      ask: (from, to) => question(from, to),
      emit,
      show: setDragView,
      now,
    });
    drag = mine;

    /** False: this drag is over already. */
    const finish = (apply: () => void): boolean => {
      if (drag !== mine) return false;
      drag = null;
      cancelDrag = null;
      asker.drag(null);
      batch(() => {
        setDragView(null);
        setDragging(false);
        apply();
      });
      emit(null);
      return true;
    };
    const cancel = (): void => void finish(() => put(untrack(hist)));
    cancelDrag = cancel;
    setDragging(true);
    asker.drag(mine.source);

    return {
      stopId: id,
      move(to) {
        if (drag !== mine) return;
        mine.move(to);
        asker.moved();
      },
      cancel,
      end(to) {
        if (!to && !mine.moved) return cancel();
        const place: Place = to ?? { ...mine.at, name: "" };
        finish(() => {
          const h = untrack(hist);
          const next = pulled
            ? edit.addStop(h.now, edit.stopFrom(place, id, !place.name), index)
            : edit.updateStop(h.now, id, place);
          const lines = mine.lines();
          const [a, s, b] = [next.stops[index - 1], next.stops[index]!, next.stops[index + 1]];
          if (a && lines.into) carried.set(pairKey(a, s), lines.into);
          if (b && lines.out) carried.set(pairKey(s, b), lines.out);
          put(edit.commit(h, next, now()));
        });
      },
    };
  };

  // ── The one place pointed at ─────────────────────────────────────────────
  const preview: Planner["preview"] = async (p, how) => {
    const d = untrack(doc);
    const rest = untrack(legs);
    const at = d.stops;
    let from: GeoPoint | null | undefined;
    let to: GeoPoint | undefined;
    /** The legs this takes the place of. */
    let gone: readonly PlanLeg[] = [];
    let modes = manual() ? ["straight", "straight"] : ["auto", "auto"];
    if (how.kind === "to") from = how.from && !how.from.boat ? how.from : boatNow();
    else if (how.kind === "add") {
      const i = edit.bestIndex(at, rest.map((l) => l.points), p);
      [from, to, gone] = [at[i - 1], at[i], rest.slice(i - 1, i)];
      modes = [d.legs[i - 1]?.mode ?? "auto", d.legs[i - 1]?.mode ?? "auto"];
    } else {
      const i = at.findIndex((s) => s.id === how.id);
      if (i < 0) return null;
      [from, to, gone] = [at[i - 1], at[i + 1], rest.slice(Math.max(0, i - 1), i + 1)];
      modes = [d.legs[i - 1]?.mode ?? "auto", d.legs[i]?.mode ?? "auto"];
    }
    const parts = [
      ...(from ? [{ a: from, b: p as GeoPoint, mode: modes[0]! }] : []),
      ...(to ? [{ a: p as GeoPoint, b: to, mode: modes[1]! }] : []),
    ];
    if (parts.length === 0 || drag) return null;
    const asked = parts.filter((x) => x.mode === "auto");
    const got = await asker.preview(asked.map((x) => question(x.a, x.b)));
    if (!got) return null;
    const found = new Map(asked.map((x, i) => [x, got[i] ?? null] as const));
    const ways = parts.map((x): Answer | null =>
      x.mode === "auto" ? found.get(x)! : { state: "ok", ways: [straightWay(x.a, x.b)] },
    );
    if (ways.some((w) => w === null)) return null;
    const none = ways.some((w) => w!.state === "none");
    const points = none
      ? [...(from ? [bare(from)] : []), bare(p), ...(to ? [bare(to)] : [])]
      : ways.flatMap((w, i) => w!.ways[0]!.points.slice(i === 0 ? 0 : 1));
    const nm = lineNm(points);
    const secsOf = (n: number): number => (n / d.speedKn) * 3600;
    const extraNm = nm - gone.reduce((n, l) => n + l.nm, 0);
    const total = untrack(summary);
    const etaMs =
      how.kind === "to" || !total
        ? (d.departMs ?? now()) + secsOf(nm) * 1000
        : total.etaMs + secsOf(extraNm) * 1000;
    const base: Preview = { points, nm, secs: secsOf(nm), etaMs, none };
    return how.kind === "to" ? base : { ...base, extraNm, extraSecs: secsOf(extraNm) };
  };

  const depthAt: Planner["depthAt"] = async (p) => {
    if (!canMeasure) return null;
    try {
      const d = await depthProfile([p], undefined, { fetch: request });
      return d.land ? "land" : d.endDepthM;
    } catch {
      return null;
    }
  };

  /** The very same line, each bend of it a point to drag. */
  const manualOf = (d: Doc, lines: readonly (readonly GeoPoint[])[]): Doc =>
    d.legs.some((l) => l.mode === "auto") ? edit.asManual(d, lines, mintId) : d;

  // ── Saved routes ─────────────────────────────────────────────────────────
  /** What a saved route looked like when it was opened or saved here. */
  const [origins, setOrigins] = createSignal<ReadonlyMap<string, { rev: number; doc: Doc }>>(new Map());
  const keepOrigin = (route: Route, d: Doc): void => {
    setOrigins((all) => new Map(all).set(route.id, { rev: route.rev, doc: d }));
  };
  const savedAs = createMemo<Route | null>(() => {
    const d = doc();
    const o = d.from !== null ? origins().get(d.from) : undefined;
    if (!o || session().kind === "sailing" || !edit.sameDoc(o.doc, d)) return null;
    return client.routes().find((r) => r.id === d.from && r.rev === o.rev) ?? null;
  });

  const planOf = (route: Route, reversed = false): Doc => {
    const { doc: saved } = fromRoute(route, boatNow(), now(), mintId);
    const d = manual() ? manualOf(saved, saved.legs.map((l) => l.given?.points ?? [])) : saved;
    if (!reversed) {
      keepOrigin(route, d);
      return d;
    }
    const back = edit.reverse({ ...d, from: null });
    const boat = boatNow();
    const [first, ...others] = back.stops;
    return first && boat && straightNm(first, boat) < AT_BOAT_NM
      ? { ...back, stops: [{ ...first, boat: true, name: "Boat" }, ...others] }
      : back;
  };

  // ── Opening and closing ──────────────────────────────────────────────────
  type Seed = { session: EditorSession; doc: Doc };
  let seed: (() => Seed) | null = null;
  let finished = false;

  const blank = (): Seed => ({ session: { kind: "plan" }, doc: edit.emptyDoc(untrack(speed)) });
  const plan = (d: Doc): Seed => ({ session: { kind: "plan" }, doc: d });

  const followed = (): { route: Route; index: number } | null =>
    untrack(() => {
      const a = client.active();
      const route = a && client.routes().find((r) => r.id === a.route_id);
      const index = route ? route.waypoints.findIndex((w) => w.id === a!.waypoint_id) : -1;
      return route && index >= 0 ? { route, index } : null;
    });

  /** Where each stop still ahead was in the followed route. */
  let wasAt: ReadonlyMap<string, number> = new Map();
  let sailingDoc: Doc | null = null;
  const sailing = (): Seed | null => {
    const f = followed();
    if (!f) return null;
    const { doc: d, at } = fromRoute(f.route, null, now(), mintId);
    const boat = boatNow();
    const first = at.findIndex((k, i) => k >= f.index && i > 0);
    if (first < 0) return null;
    wasAt = new Map(d.stops.map((s, i) => [s.id, at[i]!]));
    const leg = d.legs[first - 1]!;
    const start: PlanStop = {
      ...edit.stopFrom(boat ? { ...boat, name: "Boat", boat: true } : { ...d.stops[first - 1]! }, mintId()),
    };
    // The part of the line still ahead, as it is.
    const ahead = leg.given && boat ? restOfWay(leg.given, boat, AT_BOAT_NM) : leg.given;
    sailingDoc = {
      ...d,
      from: null,
      departMs: null,
      stops: [start, ...d.stops.slice(first)],
      legs: [
        leg.mode === "straight" ? leg : { mode: "auto", chosen: 0, ...(ahead ? { given: ahead } : {}) },
        ...d.legs.slice(first),
      ],
    };
    return { session: { kind: "sailing", route: f.route }, doc: sailingDoc };
  };

  const begin = (s: Seed): void => {
    batch(() => {
      setSession(s.session);
      setClock(now());
      put(edit.startHistory(s.doc));
    });
    deps.onOpen?.(s.doc.stops.length > 1);
  };
  /** Open with `s`, or start over with it. */
  const openWith = (s: () => Seed): void => {
    if (untrack(open)) {
      cancelDrag?.();
      keepLast();
      stopGoing();
      begin(s());
    } else {
      seed = s;
      if (deps.enterMode) deps.enterMode();
      else enter();
    }
  };

  const enter = (): void => {
    const s = seed;
    seed = null;
    finished = false;
    setOpen(true);
    prepareRouting(boatNow(), request);
    void loadConfig();
    const boat = boatNow();
    if (boat) void places.nearest(boat, 1);
    begin(s ? s() : (sailing() ?? blank()));
  };

  const keepLast = (): void => {
    const d = untrack(doc);
    if (finished || d.stops.length < 2 || untrack(session).kind === "sailing" || untrack(savedAs)) return;
    const lines = untrack(legs);
    setLast({ title: title(), nm: lines.reduce((n, l) => n + l.nm, 0), travel: untrack(travel), doc: keepable(d, lines) });
  };

  let goSeq = 0;
  const stopGoing = (): void => {
    goSeq++;
    setGoing(false);
    const all = waiting;
    waiting = [];
    for (const f of all) f(false);
  };

  const leave = (): void => {
    if (!untrack(open)) return;
    cancelDrag?.();
    keepLast();
    batch(() => {
      setOpen(false);
      stopGoing();
      asker.stop();
      clearTimeout(depthTimer);
      setHist(edit.startHistory(edit.emptyDoc(untrack(speed))));
      setSession({ kind: "plan" });
    });
    carried.clear();
    firstWays.clear();
    courses.clear();
    sailingDoc = null;
  };
  const close = (): void => {
    if (!untrack(open)) return;
    if (deps.leaveMode) deps.leaveMode();
    else leave();
  };
  /** Under way: the plan is not one that was left lying. */
  const sailed = (): true => {
    finished = true;
    setLast(null);
    close();
    return true;
  };
  onCleanup(() => {
    asker.stop();
    clearTimeout(depthTimer);
  });

  const openLast = (): void => {
    const l = untrack(last);
    if (!l) return;
    const ids = l.doc.stops.map((s): PlanStop => ({ ...s, id: mintId() }));
    const { departMs } = l.doc;
    let d: Doc = { ...l.doc, stops: ids, departMs: departMs !== null && departMs > now() ? departMs : null };
    const boat = boatNow();
    if (d.stops[0]!.boat && boat && straightNm(d.stops[0]!, boat) >= AT_BOAT_NM) {
      const given = d.legs[0]!.given;
      d = edit.moveStart(d, boat, given && restOfWay(given, boat, AT_BOAT_NM));
    }
    const to = untrack(travel);
    // By the wind an old line is not one for this departure.
    if (to === "sail") d = l.travel === "manual" ? edit.asRouted(d) : edit.otherBoat(d);
    else if (to === "manual") d = manualOf(d, d.legs.map((x) => x.given?.points ?? []));
    else if (l.travel === "manual") d = edit.asRouted(d);
    else if (l.travel === "sail") d = edit.otherBoat(d);
    openWith(() => plan(d));
  };

  // ── Go, Done, Save ───────────────────────────────────────────────────────
  const settledPlan = (): Settled =>
    untrack(() => ({
      stops: stops(),
      legs: legs(),
      speedKn: doc().speedKn,
      departMs: doc().departMs,
      nameOf,
    }));

  /** The server's version, one undo step away from the user's own. */
  const takeServers = (id: string): void => {
    const route = untrack(client.routes).find((r) => r.id === id);
    if (!route) return;
    if (untrack(session).kind === "sailing") {
      const s = sailing();
      if (!s) return;
      setSession(s.session);
      change(() => s.doc);
    } else change(() => planOf(route));
  };

  /** While Done was not pressed the boat sailed on: leave out what it passed. */
  const dropPassed = (): void => {
    const f = followed();
    const s = untrack(session);
    if (!f || s.kind !== "sailing" || f.route.id !== s.route.id) return;
    for (const stop of untrack(doc).stops.slice(1, -1)) {
      const was = wasAt.get(stop.id);
      const w = was === undefined ? undefined : s.route.waypoints[was];
      const moved = !w || w.lat !== stop.lat || w.lon !== stop.lng;
      if (!moved && was! < f.index) adjust((d) => edit.removeStop(d, stop.id));
    }
  };

  const go = async (): Promise<boolean> => {
    if (untrack(going) || drag || !untrack(open) || untrack(stops).length < 2) return false;
    const s = untrack(session);
    if (s.kind === "sailing" && sailingDoc && edit.sameDoc(sailingDoc, untrack(doc))) return sailed();
    const my = ++goSeq;
    // A line without an answer was on the screen when Go was pressed, or not.
    const shown = untrack(() => {
      const at = stops();
      return new Set(legs().flatMap((l, i) => (l.state === "offline" ? [pairKey(at[i]!, at[i + 1]!)] : [])));
    });
    setGoing(true);
    try {
      const saved = untrack(savedAs);
      if (saved && besideRoute(saved, boatNow())) {
        return (await sail.followSaved(saved)) && my === goSeq ? sailed() : false;
      }
      if (s.kind === "sailing") dropPassed();
      const boat = boatNow();
      const first = untrack(doc).stops[0]!;
      if (first.boat) startAtBoatNow(AT_BOAT_NM);
      else if (boat && straightNm(first, boat) >= AT_BOAT_NM) {
        change((d) => edit.addStop(d, edit.stopFrom({ ...boat, name: "Boat", boat: true }, mintId()), 0));
      }
      if (!(await allPlanned()) || my !== goSeq) return false;
      const p = settledPlan();
      const unseen = p.legs.some(
        (l, i) => l.state === "none" || (l.state === "offline" && !shown.has(pairKey(p.stops[i]!, p.stops[i + 1]!))),
      );
      if (unseen || p.stops.length < 2) return false;
      if (s.kind === "sailing") {
        const r = await sail.changeFollowed(p, s.route, boatNow());
        if (my !== goSeq) return typeof r !== "string";
        if (r === "conflict") takeServers(s.route.id);
        return typeof r === "string" ? false : sailed();
      }
      const ok = await sail.followPlan(p, boatNow());
      return ok && my === goSeq ? sailed() : ok;
    } finally {
      if (my === goSeq) setGoing(false);
    }
  };

  const save = async (name?: string): Promise<boolean> => {
    if (drag || untrack(stops).length < 2 || !(await allPlanned())) return false;
    const p = settledPlan();
    if (p.legs.some((l) => l.state === "none")) return false;
    const d = untrack(doc);
    const origin = d.from !== null && d.from !== GO_HERE_ROUTE_ID ? untrack(origins).get(d.from) : undefined;
    const old = origin && untrack(client.routes).find((r) => r.id === d.from);
    const called = name?.trim() || old?.name || title();
    // Another name is another route, and what is followed changes only by Done.
    const over = old && called === old.name && untrack(client.active)?.route_id !== old.id ? old : null;
    const r = await sail.save(p, over ? over.id : mintId(), called, over ? origin!.rev : 0);
    if (r === "conflict") takeServers(over!.id);
    if (typeof r === "string") return false;
    const from = r.saved.id;
    batch(() => {
      keepOrigin(r.saved, { ...d, from });
      setHist((h) => edit.mapHistory(h, (x) => (x === d || x.from === d.from ? { ...x, from } : x)));
    });
    return true;
  };

  const planner: Planner = {
    open,
    session,
    stops,
    legs,
    speedKn: () => doc().speedKn,
    departMs: () => doc().departMs,
    travel,
    byWind,
    asSaved: createMemo(() => byWind() && session().kind === "plan" && doc().legs.some((l) => l.mode === "auto" && !!l.given)),
    noWind,
    boatNeeds,
    boatAt,
    startsAtBoat,
    busy,
    canUndo: () => hist().past.length > 0,
    canRedo: () => hist().future.length > 0,
    savedRoutes: createMemo(() => client.routes().filter((r) => r.id !== GO_HERE_ROUTE_ID && r.waypoints.length > 1)),
    savedAs,
    last,
    dragging,
    summary,
    timeline,

    setRoute: (to, modes) => change((d) => edit.setRoute(d, to.map((p) => edit.stopFrom(p, mintId())), modes ?? (manual() ? to.slice(1).map(() => "straight" as const) : undefined))),
    bestIndex: (p) => untrack(() => edit.bestIndex(doc().stops, legs().map((l) => l.points), p)),
    addStop(p, index, opts) {
      const id = mintId();
      change((d) => edit.addStop(d, edit.stopFrom(p, id, opts?.quiet), index, opts?.mode ?? (manual() ? "straight" : undefined)));
      return id;
    },
    updateStop: (id, p) => change((d) => edit.updateStop(d, id, p)),
    removeStop: (id) => change((d) => edit.removeStop(d, id)),
    moveStop: (from, to) => change((d) => edit.moveStop(d, from, to)),
    reverse() {
      // The same water the other way: as good as it was, and there at once.
      const d = untrack(doc);
      // By the wind the other way is another matter.
      if (!untrack(byWind)) untrack(legs).forEach((l, i) => {
        if (l.state !== "ok" || l.mode !== "auto" || d.legs[i]!.given) return;
        const back = l.ways.map(reversedWay);
        asker.remember(question(d.stops[i + 1]!, d.stops[i]!), { state: "ok", ways: back });
      });
      change(edit.reverse);
    },
    setMode: (leg, mode) => change((d) => edit.setMode(d, leg, mode)),
    chooseWay: (leg, way) => change((d) => edit.chooseWay(d, leg, way)),
    setStay: (id, min) => change((d) => edit.setStay(d, id, min), `stay:${id}`),
    setSpeed(kn) {
      change((d) => edit.setSpeed(d, kn), "speed");
      setLastSpeed(untrack(doc).speedKn);
    },
    setTravel(to) {
      const from = untrack(travel);
      if (from === to) return;
      cancelDrag?.();
      const lines = untrack(legs).map((l) => (l.state === "ok" ? l.points : []));
      const { now: d } = untrack(hist);
      firstWays.clear();
      courses.clear();
      batch(() => {
        setTravelNow(to);
        // A new beginning: Undo would bring back legs of the other kind.
        put(edit.startHistory(to === "manual" ? manualOf(d, lines) : from === "manual" ? edit.asRouted(d) : edit.otherBoat(d)));
      });
    },
    replan: () => change(edit.otherBoat),
    setDepart(ms) {
      setClock(now());
      change((d) => edit.setDepart(d, ms), ms === null ? null : edit.SLIDE);
    },
    endStep: () => setHist(edit.endStep),
    undo() {
      cancelDrag?.();
      put(edit.undo(untrack(hist)));
    },
    redo() {
      cancelDrag?.();
      put(edit.redo(untrack(hist)));
    },

    watchLeaving,
    leaving: (ms) => leaving.get(leavingTrip(), ms),
    leavingState: () => (leavingTrip() ? leaving.state() : busy() ? "asking" : "none"),

    beginDrag,
    onLive(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    preview,
    depthAt,

    go,
    going,
    save,
    openSaved: (route, opts) => openWith(() => plan(planOf(route, opts?.reversed))),
    openLast,
    editSailing: () => openWith(() => sailing() ?? blank()),
    close,
  };

  return {
    planner,
    places,
    session: {
      enter,
      leave,
      goTo(to, label) {
        const boat = boatNow();
        if (!boat) return false;
        openWith(() => {
          const ends: Place[] = [
            { ...boat, name: "Boat", boat: true },
            { ...bare(to), name: label?.trim() ?? "" },
          ];
          const { doc: d } = blank();
          return plan(edit.setRoute(d, ends.map((p) => edit.stopFrom(p, mintId()))));
        });
        return true;
      },
      openBlank: () => openWith(blank),
    },
  };
}
