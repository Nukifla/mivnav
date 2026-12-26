// Own ship's pose, held still while compass and speed noise keeps arriving.

import { rangeNm, wrapLonDeltaDeg } from "../cpa";
import type { Vessel } from "../signalk";

/** Below this, a heading/COG delta is compass/GPS-course noise, not a turn. */
export const OWN_ROTATION_DEADBAND_DEG = 2;
/** Below this, an SOG delta is GPS speed noise, not acceleration. */
export const OWN_SPEED_DEADBAND_MS = 0.05; // ~0.1 kn

function angleDelta(a: number | undefined, b: number | undefined): number {
  if (a === undefined || b === undefined) return a === b ? 0 : Number.POSITIVE_INFINITY;
  return Math.abs(wrapLonDeltaDeg(a - b));
}

/**
 * True iff `next` is within the deadband of `prev` on every field feeding own
 * ship's rendered geometry or `computeCpa`'s track. SOG is included since it
 * feeds predictor length, so accelerating from rest breaks the freeze.
 * Position has no deadband: any new fix moves the boat, at rest too, or a
 * frozen icon would drift off the live end of the track. GPS is 1 Hz, which
 * bounds own-ship rebuilds at one a second; the angle and speed bands still
 * swallow noise between fixes.
 */
export function withinOwnDeadband(prev: Vessel, next: Vessel): boolean {
  return (
    rangeNm(prev, next) === 0 &&
    angleDelta(prev.headingDeg, next.headingDeg) < OWN_ROTATION_DEADBAND_DEG &&
    angleDelta(prev.cogDeg, next.cogDeg) < OWN_ROTATION_DEADBAND_DEG &&
    Math.abs((prev.sogMs ?? 0) - (next.sogMs ?? 0)) < OWN_SPEED_DEADBAND_MS
  );
}

/**
 * Per-map last-committed own-ship pose. Keyed on an opaque handle (the `Map`
 * instance in production; a plain object in tests) so maps never share a
 * baseline.
 */
export type DeadbandKey = object;

const lastCommitted = new WeakMap<DeadbandKey, Vessel>();

/** `self`, or the last-committed pose if `self` is within its deadband.
 * Commits `self` as the new baseline whenever it is not, and clears the
 * baseline when `self` is `null` (no fix to settle against). */
export function settledSelf(key: DeadbandKey, self: Vessel | null): Vessel | null {
  if (!self) {
    lastCommitted.delete(key);
    return self;
  }
  const prev = lastCommitted.get(key);
  if (prev && withinOwnDeadband(prev, self)) return prev;
  lastCommitted.set(key, self);
  return self;
}
