// The departures offered: every third hour of the clock for four days, as
// squares, the better ones darker.

import type { Leaving } from "../types";

export const DAYS = 4;
const SPAN = 3;
/** Departures are asked for this exactly (as the plan itself is). */
const STEP_MS = 10 * 60_000;

export interface Square {
  /** When its three hours begin. */
  readonly ms: number;
  /** The departure asked for; null: gone by. */
  readonly departMs: number | null;
  /** It holds the present: leaving now. */
  readonly now: boolean;
}

/** One row for each day, eight squares in each. In local time, so that a day
 * the clocks change on is still a row of eight. */
export function squaresFrom(now: number): Square[][] {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return Array.from({ length: DAYS }, (_, d) =>
    Array.from({ length: 24 / SPAN }, (_, c): Square => {
      const at = (h: number): number => new Date(day.getFullYear(), day.getMonth(), day.getDate() + d, h).getTime();
      const ms = at(c * SPAN);
      const end = at((c + 1) * SPAN);
      const holds = now >= ms && now < end;
      return { ms, now: holds, departMs: end <= now ? null : holds ? Math.ceil(now / STEP_MS) * STEP_MS : ms };
    }),
  );
}

/** The square a departure falls into; null = now. */
export function squareOf(rows: readonly (readonly Square[])[], departMs: number | null): Square | undefined {
  const all = rows.flat();
  if (departMs === null) return all.find((s) => s.now);
  return all.find((s) => s.departMs !== null && departMs >= s.ms && departMs < s.ms + SPAN * 3_600_000);
}

export const COMPARE = ["time", "engine", "tacks", "wind", "rough"] as const;
export type Compare = (typeof COMPARE)[number];

export function valueOf(t: Leaving | null | undefined, by: Compare): number | null {
  if (!t) return null;
  if (by === "rough") return t.roughSecs === undefined ? null : t.roughSecs / 3600;
  return by === "time" ? t.secs / 3600 : by === "engine" ? t.engineSecs / 3600 : by === "tacks" ? t.tacks : t.mostWindKn;
}

export function textOf(v: number, by: Compare): string {
  if (by === "engine") return v < 0.05 ? "0" : v < 9.95 ? v.toFixed(1) : v.toFixed(0);
  if (by === "time") return v < 9.95 ? v.toFixed(1) : v.toFixed(0);
  return v.toFixed(0);
}

/** 1 for the best, 0 for the worst. The few worst count as one: a single very
 * long trip must not make all the others look alike. */
export function goodness(values: readonly number[]): (v: number) => number {
  const s = [...values].sort((a, b) => a - b);
  const low = s[0] ?? 0;
  const high = s[Math.floor((s.length - 1) * 0.93)] ?? low;
  return (v) => (high - low < 1e-6 ? 0.6 : Math.max(0, Math.min(1, 1 - (v - low) / (high - low))));
}
