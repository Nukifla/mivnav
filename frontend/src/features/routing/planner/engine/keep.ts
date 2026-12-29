// The ways of a leg keep their places in the list when it is asked anew for
// another departure, so the chosen one stays the chosen one.

import type { PlanWay } from "../types";
import { distanceToLine } from "./line";

/** How far apart two lines run on average, by their bends, nm. */
export function apartNm(a: PlanWay, b: PlanWay): number {
  const from = (x: PlanWay, y: PlanWay): number => x.points.reduce((n, p) => n + distanceToLine(y.points, p), 0) / x.points.length;
  return Math.max(from(a, b), from(b, a));
}

/** `ways` in the order of `before`. */
export function inOrderOf(before: readonly PlanWay[], ways: readonly PlanWay[]): readonly PlanWay[] {
  const [a, b] = ways;
  const [x, y] = before;
  if (!a || !b || !x) return ways;
  const kept = apartNm(a, x) + (y ? apartNm(b, y) : 0);
  const turned = apartNm(b, x) + (y ? apartNm(a, y) : 0);
  return turned < kept ? [b, a] : ways;
}
