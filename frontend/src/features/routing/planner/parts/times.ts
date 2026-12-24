// The arithmetic of the Leave slider: a day from now, in quarters of an hour.

export const MIN = 60_000;
export const DAY = 86_400_000;
export const QUARTER = 15 * MIN;
/** This close to the left end is "now". */
const NOW = 10 * MIN;

/** The departure for a place on the track; null = leave now. */
export function departAt(share: number, now: number): number | null {
  const ahead = Math.max(0, Math.min(1, share)) * DAY;
  if (ahead < NOW) return null;
  const q = Math.round((now + ahead) / QUARTER) * QUARTER;
  return q <= now ? null : q > now + DAY ? q - QUARTER : q;
}

/** The departure a key asks for. */
export function departBy(step: number | "start" | "end", depart: number | null, now: number): number | null {
  if (step === "start") return null;
  if (step === "end") return Math.floor((now + DAY) / QUARTER) * QUARTER;
  const from = (depart ?? now) + step * MIN;
  // From "now" to the next quarter that is really later or earlier.
  const q = step > 0 ? Math.floor(from / QUARTER) * QUARTER : Math.ceil(from / QUARTER) * QUARTER;
  return q <= now ? null : Math.min(q, Math.floor((now + DAY) / QUARTER) * QUARTER);
}
