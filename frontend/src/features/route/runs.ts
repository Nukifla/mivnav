// Grouping a route's legs into runs by their `approximate` flag: the
// straight-line stand-ins the auto-router could not verify (a waypoint's
// `approximate`, `core/routes.ts`). The route overlay draws each approximate
// run dashed; the routing feature's route-test probe draws a plan result the
// same way.

/** One consecutive run of legs, all sharing the same `approximate` flag —
 * `points` is ready to draw as its own polyline, sharing an endpoint with
 * its neighbour on each side so the drawn route reads continuous. */
export interface RouteRun<P> {
  points: P[];
  approximate: boolean;
}

/**
 * Group `waypoints` into consecutive runs by `approximateLegs[i]` (one entry
 * per leg, `waypoints[i]` -> `waypoints[i + 1]`). A run can land anywhere, not
 * just at the two ends. A single waypoint comes back as one non-approximate
 * run of length 1; zero waypoints comes back empty.
 *
 * Walked by leg count (`waypoints.length - 1`), not by `approximateLegs`' own
 * length; a missing entry defaults to `false`, so a route without flags still
 * gets its line.
 */
export function groupApproximateRuns<P>(waypoints: readonly P[], approximateLegs: readonly boolean[]): RouteRun<P>[] {
  const n = waypoints.length;
  if (n === 0) return [];
  if (n === 1) return [{ points: [waypoints[0]!], approximate: false }];
  const legCount = n - 1;
  const runs: RouteRun<P>[] = [];
  let i = 0;
  while (i < legCount) {
    const approximate = approximateLegs[i] ?? false;
    let j = i;
    while (j < legCount && (approximateLegs[j] ?? false) === approximate) j++;
    // Legs [i, j) span waypoints[i..j] inclusive.
    runs.push({ points: waypoints.slice(i, j + 1) as P[], approximate });
    i = j;
  }
  return runs;
}
