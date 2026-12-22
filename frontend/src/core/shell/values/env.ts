// What every value shares: history, and how sure we are that we still hear the
// boat. One per app, handed down through `ValuesProvider`.

import { createContext, createMemo, useContext, type Accessor } from "solid-js";
import type { SignalKState } from "../../signalk";
import { motionBusy } from "../motion/busy";
import type { HistorySource, ValueEnv } from "./types";

export const NO_HISTORY: HistorySource = { stepS: 10, version: () => 0, read: () => [] };

/**
 * Seconds since this screen stopped hearing live data, or `null` while it
 * hears it. Two links can fail on their own: this screen to the server, and
 * the server to SignalK. Before the first connection there is nothing old to
 * warn about: the values are still empty.
 */
export function createLinkAge(
  signalk: Pick<SignalKState, "status" | "linkDownSince">,
  now: Accessor<number>,
): Accessor<number | null> {
  const lostAt = createMemo<number | null>((prev) => {
    const down = signalk.linkDownSince();
    if (down !== null) return down;
    if (signalk.status() === "connected") return null;
    return prev ?? Date.now();
  }, null);
  return () => {
    const at = lostAt();
    return at === null ? null : Math.max(0, (now() - at) / 1000);
  };
}

export function createValueEnv(o: {
  signalk: Pick<SignalKState, "status" | "linkDownSince">;
  /** A 1 Hz clock (`createClock` in chrome/core.ts). */
  now: Accessor<number>;
  /** `createFixAge(signalk, now)` from chrome/core.ts. */
  fixAge: () => number | null;
  history?: HistorySource;
  /** Injected by tests; the app's own busy gate otherwise. */
  busy?: () => boolean;
}): ValueEnv {
  return {
    history: o.history ?? NO_HISTORY,
    linkAge: createLinkAge(o.signalk, o.now),
    fixAge: o.fixAge,
    busy: o.busy ?? motionBusy,
  };
}

const Ctx = createContext<ValueEnv>();
export const ValuesProvider = Ctx.Provider;

/** Throws without a provider: a card that cannot tell a dead link from a live
 * one would show old numbers as current. */
export function useValueEnv(): ValueEnv {
  const env = useContext(Ctx);
  if (!env) throw new Error("ValueCard needs a <ValuesProvider value={createValueEnv(…)}>");
  return env;
}

export interface Summary {
  min: number;
  max: number;
  avg: number;
}
const cache = new WeakMap<HistorySource, Map<string, { v: number; s: Summary | null }>>();

/** Lowest, highest and average of the last `n` samples; worked out once per
 * new sample. `null` with too little history to be worth saying. */
export function summary(env: ValueEnv, key: string, n = 360): Summary | null {
  const v = env.history.version(key);
  let m = cache.get(env.history);
  if (!m) cache.set(env.history, (m = new Map()));
  const id = `${key}:${n}`;
  const hit = m.get(id);
  if (hit && hit.v === v) return hit.s;
  const a = env.history.read(key, n);
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let c = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    if (x === null || x === undefined || !Number.isFinite(x)) continue;
    if (x < min) min = x;
    if (x > max) max = x;
    sum += x;
    c++;
  }
  const s = c >= 6 ? { min, max, avg: sum / c } : null;
  m.set(id, { v, s });
  return s;
}
