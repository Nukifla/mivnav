// The last hour behind the dashboard's trend lines: the server's record, asked
// for on each connect (`GET /api/values/history`), carried on from the live
// stream in the same steps. A server without it is fine: the lines then start
// at the first live value.
//
// Times here are how long this page has run, never a clock compared with the
// server's: there is no shared time at sea. So the two records can sit up to
// one step apart where they meet, which no line this long shows.

import { createEffect, createSignal, on, onCleanup, untrack, type Accessor, type Setter } from "solid-js";
import { selfField, type SignalKState } from "../signalk";
import type { HistorySource } from "./values/types";

const DEFAULT_STEP_S = 10;
const HOUR_S = 3600;
const SAMPLE_MS = 1_000;
/** After a failed request (not a server that has no history), try again. */
const RETRY_MS = 30_000;
/** Longer than this without running (asleep, in the background): what we
 * missed the server has, so ask again. */
const MISSED_STEPS = 3;
/** Moved further than this it is another anchor: the server's own rule
 * (`mivnav.signalk.anchor_watch`). */
const SAME_ANCHOR_M = 1;

type Sample = number | null;

const mean = (v: readonly number[]) => v.reduce((a, b) => a + b, 0) / v.length;
function median(v: readonly number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
/** 350° and 10° make 0°, not 180°. */
function meanDirection(v: readonly number[]): number {
  const rad = Math.PI / 180;
  const x = mean(v.map((d) => Math.cos(d * rad)));
  const y = mean(v.map((d) => Math.sin(d * rad)));
  if (Math.hypot(x, y) < 1e-6) return v[v.length - 1];
  return (Math.atan2(y, x) / rad + 360) % 360;
}
/** How a step's samples become its one value, as the server does it
 * (`mivnav.signalk.history`): a sounder throws single wild readings. */
const REDUCE: Record<string, (v: readonly number[]) => number> = { depth: median, hdg: meanDirection };

/** The record itself: equal steps, oldest first, never longer than an hour.
 * Pure; `now` is in seconds on any clock that only runs forward. */
export class HistoryStore {
  private done = new Map<string, Sample[]>();
  private open = new Map<string, number[]>();
  private stepAt: number;

  constructor(
    now: number,
    readonly stepS = DEFAULT_STEP_S,
  ) {
    this.stepAt = now;
  }

  private get cap(): number {
    return Math.max(1, Math.round(HOUR_S / this.stepS));
  }

  /** Close the steps that ended by `now`. Returns how many. A step nothing was
   * added to is a gap: an old value is never carried forward. */
  roll(now: number): number {
    const steps = Math.floor((now - this.stepAt) / this.stepS);
    if (steps < 1) return 0;
    this.stepAt += steps * this.stepS;
    for (const [key, open] of this.open) {
      const first: Sample = open.length ? (REDUCE[key] ?? mean)(open) : null;
      open.length = 0;
      const gaps = Math.min(steps - 1, this.cap);
      this.put(key, [...(this.done.get(key) ?? []), first, ...new Array<Sample>(gaps).fill(null)]);
    }
    return steps;
  }

  private put(key: string, v: Sample[]): void {
    this.done.set(key, v.length > this.cap ? v.slice(-this.cap) : v);
  }

  add(key: string, value: Sample | undefined): void {
    let open = this.open.get(key);
    if (!open) this.open.set(key, (open = []));
    if (typeof value === "number" && Number.isFinite(value)) open.push(value);
  }

  /** Lay the server's record over ours, both ending now. Ours fills its gaps:
   * the server's is lost when it restarts, and ours is not. */
  merge(key: string, theirs: readonly Sample[], fill = true): void {
    const ours = fill ? (this.done.get(key) ?? []) : [];
    const n = Math.min(this.cap, Math.max(ours.length, theirs.length));
    this.put(
      key,
      Array.from({ length: n }, (_, i) => theirs[theirs.length - n + i] ?? ours[ours.length - n + i] ?? null),
    );
  }

  forget(key: string): void {
    this.done.delete(key);
    this.open.get(key)?.splice(0);
  }

  keys(): string[] {
    return [...new Set([...this.done.keys(), ...this.open.keys()])];
  }

  read(key: string, n: number): Sample[] {
    return n > 0 ? (this.done.get(key) ?? []).slice(-n) : [];
  }
}

export interface HistoryAnswer {
  stepS: number;
  series: Record<string, Sample[]>;
}

/** The server's answer, or null when it is not one. */
export function parseHistory(body: unknown): HistoryAnswer | null {
  const b = body as { step_s?: unknown; series?: unknown } | null;
  if (typeof b !== "object" || b === null || typeof b.step_s !== "number" || !(b.step_s > 0)) return null;
  if (typeof b.series !== "object" || b.series === null) return null;
  const series: Record<string, Sample[]> = {};
  for (const [key, v] of Object.entries(b.series)) {
    if (Array.isArray(v)) series[key] = v.map((x) => (typeof x === "number" && Number.isFinite(x) ? x : null));
  }
  return { stepS: b.step_s, series };
}

type LiveState = Pick<SignalKState, "self" | "status" | "linkDownSince" | "fixAge" | "anchor">;

/** What the record keeps, read now. Null for anything old: the line must show
 * a gap there, not a steady value. */
export function readLive(signalk: LiveState): Record<string, Sample> {
  const live = signalk.linkDownSince() === null && signalk.status() === "connected";
  const stale = live ? selfField(signalk, "stale") : undefined;
  const get = (key: "depthBelowSurfaceM" | "depthBelowTransducerM" | "depthBelowKeelM" | "twsMs" | "awsMs" | "sogMs" | "headingDeg") =>
    live && stale?.[key] === undefined ? (selfField(signalk, key) ?? null) : null;
  const fix = signalk.fixAge() === null;
  const a = signalk.anchor();
  const at = a?.lat !== undefined && a.lng !== undefined ? { lat: a.lat, lng: a.lng } : null;
  const lat = selfField(signalk, "lat");
  const lng = selfField(signalk, "lng");
  // With the alarm not armed the plugin does not measure; then it is ours to,
  // from the fix, as on the server.
  const measured = at && lat !== undefined && lng !== undefined ? metresBetween({ lat, lng }, at) : null;
  return {
    sog: fix ? get("sogMs") : null,
    // The same order as the depth tile: the first live one leads.
    depth: get("depthBelowSurfaceM") ?? get("depthBelowTransducerM") ?? get("depthBelowKeelM"),
    tws: get("twsMs"),
    aws: get("awsMs"),
    hdg: get("headingDeg"),
    anchor: live && fix && at ? (a!.currentRadiusM ?? measured) : null,
  };
}

export interface HistoryOptions {
  signalk: LiveState;
  /** Seams for tests. `now` is in ms and must only run forward. */
  fetch?: (url: string) => Promise<Response>;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

/** One per app; needs an owner. */
export function createHistory(o: HistoryOptions): HistorySource {
  const { signalk } = o;
  const get = o.fetch ?? ((url: string) => fetch(url));
  const now = o.now ?? (() => performance.now());
  let store = new HistoryStore(now() / 1000);
  let asked = 0; // invalidates answers to older questions
  let retryAt: number | null = null;

  const versions = new Map<string, [Accessor<number>, Setter<number>]>();
  const versionOf = (key: string) => {
    let v = versions.get(key);
    if (!v) versions.set(key, (v = createSignal(0)));
    return v;
  };
  const bump = (keys: Iterable<string>) => {
    for (const key of keys) versionOf(key)[1]((n) => n + 1);
  };

  const load = async () => {
    const mine = ++asked;
    retryAt = null;
    let answer: HistoryAnswer | null = null;
    try {
      const res = await get("/api/values/history?minutes=60");
      if (res.ok) {
        // Not JSON: an older server's stand-in page. As good as a 404.
        answer = parseHistory(await res.json().catch(() => null));
      } else if (res.status >= 500 && mine === asked) retryAt = now() + RETRY_MS;
    } catch {
      if (mine === asked) retryAt = now() + RETRY_MS;
    }
    if (mine !== asked || !answer) return;
    // Another step length can't be laid over ours: start from theirs.
    if (answer.stepS !== store.stepS) store = new HistoryStore(now() / 1000, answer.stepS);
    store.roll(now() / 1000);
    for (const [key, v] of Object.entries(answer.series)) {
      // Ours may still hold the distance to an earlier anchor; theirs never.
      store.merge(key, v, key !== "anchor");
    }
    bump(store.keys());
  };

  const sample = () => {
    const t = now();
    const steps = store.roll(t / 1000);
    if (steps > 0) bump(store.keys());
    for (const [key, v] of Object.entries(untrack(() => readLive(signalk)))) store.add(key, v);
    const up = untrack(signalk.linkDownSince) === null;
    if (up && (steps > MISSED_STEPS || (retryAt !== null && t >= retryAt))) void load();
  };
  const every = o.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const timer = every(sample, SAMPLE_MS);
  onCleanup(() => {
    asked++;
    (o.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>)))(timer);
  });

  // Every connect, the first included. A lost link voids a question under way.
  createEffect(
    on(
      () => signalk.linkDownSince() === null,
      (up) => {
        if (up) void load();
        else {
          asked++;
          retryAt = null;
        }
      },
    ),
  );

  // Another anchor: the distances to the last one are not to this one.
  let last: { lat: number; lng: number } | null = null;
  createEffect(
    on(signalk.anchor, (a) => {
      if (a?.lat === undefined || a.lng === undefined) return;
      const at = { lat: a.lat, lng: a.lng };
      const other = last !== null && metresBetween(last, at) > SAME_ANCHOR_M;
      last = at;
      if (!other) return;
      store.forget("anchor");
      bump(["anchor"]);
      if (untrack(signalk.linkDownSince) === null) void load();
    }),
  );

  return {
    get stepS() {
      return store.stepS;
    },
    version: (key) => versionOf(key)[0](),
    read: (key, n) => store.read(key, n),
  };
}

/** Flat-earth metres, the same formula as the anchor card's and the server's:
 * good to centimetres over a swinging circle. */
export function metresBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const north = (b.lat - a.lat) * 111_320;
  const east = ((((b.lng - a.lng + 180) % 360) + 360) % 360 - 180) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(north, east);
}
