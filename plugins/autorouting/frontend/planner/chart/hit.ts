// What is under a finger or the mouse, from the plan itself: no question to the
// map per move. Pure; everything on the flat sheet (./world.ts).

import type { GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import type { PlanLeg, PlanStop } from "../types";
import { copyOf, fromScreen, nearest, pathOf, toGeo, toScreen, toWorld, type View, type XY } from "./world";

export type Hit =
  | { readonly kind: "stop"; readonly id: string; readonly index: number }
  | { readonly kind: "leg"; readonly leg: number; readonly at: GeoPoint }
  | { readonly kind: "way"; readonly leg: number; readonly way: number };

/** Reach in px: a finger is wide, a mouse is not. */
export const reachOf = (touch: boolean): number => (touch ? 24 : 12);

export function hitPlan(
  v: View,
  p: XY,
  touch: boolean,
  plan: { stops: readonly PlanStop[]; legs: readonly PlanLeg[]; boatAt: GeoPoint | null },
): Hit | null {
  const reach = reachOf(touch);
  let best: Hit | null = null;
  let d = reach + 4;
  plan.stops.forEach((s, index) => {
    // The start on the boat moves with the boat.
    const at = toScreen(v, toWorld(s.boat && plan.boatAt ? plan.boatAt : s));
    const far = Math.hypot(at.x - p.x, at.y - p.y);
    // On a tie the later one: it is drawn on top.
    if (far <= d) {
      d = far;
      best = { kind: "stop", id: s.id, index };
    }
  });
  if (best) return best;

  const w = fromScreen(v, p);
  let near = (reach * 0.75) / v.k;
  const line = (points: readonly GeoPoint[], hit: (at: GeoPoint) => Hit) => {
    const path = pathOf(points);
    const f = path.length >= 4 ? nearest(path, w) : null;
    if (f && f.d < near) {
      near = f.d;
      best = hit(toGeo(f));
    }
  };
  plan.legs.forEach((l, leg) => line(l.points, (at) => ({ kind: "leg", leg, at })));
  if (best) return best;
  plan.legs.forEach((l, leg) => {
    if (l.mode !== "auto" || l.state !== "ok") return;
    l.ways.forEach((way, i) => {
      if (i !== l.chosen) line(way.points, () => ({ kind: "way", leg, way: i }));
    });
  });
  return best;
}

/** Is `p` on the boat, for letting the start go there again? */
export function onBoat(v: View, p: XY, touch: boolean, boat: GeoPoint | null): boolean {
  if (!boat) return false;
  const at = toScreen(v, toWorld(boat));
  return Math.hypot(at.x - p.x, at.y - p.y) < (touch ? 24 : 14);
}

/** Is any of `points` outside the part of the pane that shows (px)? */
export function outside(
  v: View,
  points: Iterable<GeoPoint>,
  free: { left: number; top: number; right: number; bottom: number },
): boolean {
  for (const g of points) {
    const w = toWorld(g);
    const x = (w.x + copyOf(v, w.x)) * v.k + v.ox;
    const y = w.y * v.k + v.oy;
    if (x < free.left || x > free.right || y < free.top || y > free.bottom) return true;
  }
  return false;
}
