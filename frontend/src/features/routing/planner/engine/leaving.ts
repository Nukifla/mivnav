// How the chosen route would go at other departures. First all of them
// roughly, then a few at a time with care, the nearest to the chosen departure
// first. One request at a time; another route drops the one under way.

import { createSignal, type Accessor } from "solid-js";
import { PlanError, type LeavingQuestion, type LeavingTime } from "../../routing";
import type { Leaving } from "../types";
import { Lru } from "./lru";

export interface LeavingTrip {
  /** The same key: the same trip, whatever departure its courses came with. */
  readonly key: string;
  readonly legs: LeavingQuestion["legs"];
  readonly speedKn: number;
}

export interface LeavingDeps {
  ask(q: LeavingQuestion, o: { signal: AbortSignal }): Promise<{ times: (LeavingTime | null)[]; noWind: string | null }>;
  now(): number;
  retryMs?: number;
}

export interface LeavingStore {
  /** What is wanted now; the nearest to `chosenMs` first. null: nothing. */
  want(trip: LeavingTrip | null, departs: readonly number[], chosenMs: number): void;
  get(trip: LeavingTrip | null, departMs: number): Leaving | null | undefined;
  readonly state: Accessor<"ready" | "asking" | "failed">;
  stop(): void;
}

/** Most departures in one careful question, and in a rough one. */
const FEW = 8;
const MANY = 64;
/** A forecast gets old. */
const KEEP_MS = 30 * 60_000;

interface Known {
  since: number;
  /** The first courses it was asked with: others would shift every number. */
  trip: LeavingTrip;
  times: Map<number, Leaving | null>;
}

const roughly = (t: LeavingTime): Leaving => ({ ...t, tacks: null, rough: true });
const surely = (t: LeavingTime): Leaving => ({ ...t, rough: false });

export function createLeaving(deps: LeavingDeps): LeavingStore {
  const [seen, bump] = createSignal(0);
  const [state, setState] = createSignal<"ready" | "asking" | "failed">("ready");
  const all = new Lru<Known>(8);
  let trip: LeavingTrip | null = null;
  let departs: readonly number[] = [];
  let chosen = 0;
  let flight: { key: string; abort: AbortController } | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const knownOf = (t: LeavingTrip): Known => {
    const had = all.get(t.key);
    if (had && deps.now() - had.since < KEEP_MS) return had;
    const fresh = { since: deps.now(), trip: t, times: new Map<number, Leaving | null>() };
    all.set(t.key, fresh);
    return fresh;
  };

  const next = (k: Known): { list: number[]; careful: boolean } | null => {
    const open = departs.filter((d) => !k.times.has(d));
    if (open.length) return { list: open.slice(0, MANY), careful: false };
    const rough = departs.filter((d) => k.times.get(d)?.rough);
    if (!rough.length) return null;
    return { list: rough.sort((a, b) => Math.abs(a - chosen) - Math.abs(b - chosen)).slice(0, FEW), careful: true };
  };

  const pump = async (): Promise<void> => {
    if (flight || !trip) return;
    const k = knownOf(trip);
    const job = next(k);
    if (!job) return void setState("ready");
    const mine = { key: trip.key, abort: new AbortController() };
    flight = mine;
    setState("asking");
    let failed: unknown;
    try {
      const { times } = await deps.ask(
        { legs: k.trip.legs, speedKn: k.trip.speedKn, departsS: job.list.map((d) => Math.round(d / 1000)), careful: job.careful },
        { signal: mine.abort.signal },
      );
      if (flight !== mine) return;
      job.list.forEach((d, i) => {
        const t = times[i];
        k.times.set(d, t ? (job.careful ? surely(t) : roughly(t)) : null);
      });
    } catch (e) {
      if (flight !== mine) return;
      failed = e;
    }
    flight = null;
    bump((n) => n + 1);
    if (failed === undefined) return void pump();
    setState("failed");
    // An older server has no such thing: asking again would not help.
    if (failed instanceof PlanError && (failed.status === 404 || failed.status === 405 || failed.status === 422)) return;
    clearTimeout(retry);
    retry = setTimeout(() => void pump(), deps.retryMs ?? 6000);
  };

  const drop = (): void => {
    const f = flight;
    flight = null;
    f?.abort.abort();
    clearTimeout(retry);
  };

  return {
    want(t, list, chosenMs) {
      if (flight && flight.key !== t?.key) drop();
      [trip, departs, chosen] = [t, list, chosenMs];
      if (!t) setState("ready");
      else void pump();
    },
    get(t, departMs) {
      seen();
      return t ? all.get(t.key)?.times.get(departMs) : undefined;
    },
    state,
    stop() {
      drop();
      trip = null;
      setState("ready");
    },
  };
}
