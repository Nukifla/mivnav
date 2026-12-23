// The name of the place at a moment on the way: a stop when it is near, else
// what the chart calls it. That is asked only once the slider rests.

import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js";
import { formatCoordinate } from "../../../../../frontend/src/core/coordinate";
import type { GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import type { PlannerCtx } from "../ctx";
import type { PlanStop } from "../types";
import { isNear } from "./pick";

const AT_STOP_NM = 0.15;
const REST_MS = 160;
const REMEMBERED = 200;

/** About 200 m: closer than that is the same place for a name. */
const cellOf = (p: GeoPoint): string => `${Math.round(p.lat * 500)},${Math.round(p.lng * 300)}`;

export const stopNear = (stops: readonly PlanStop[], p: GeoPoint): PlanStop | undefined =>
  stops.find((s, i) => i > 0 && !s.quiet && s.name !== "" && isNear(s, p, AT_STOP_NM));

const names = new WeakMap<PlannerCtx, Map<string, string>>();

/** "" while sliding over water nobody has asked about yet. */
export function createPlaceName(ctx: PlannerCtx, at: Accessor<GeoPoint | null>): Accessor<string> {
  let known = names.get(ctx);
  if (!known) names.set(ctx, (known = new Map()));
  const cache = known;
  const [came, setCame] = createSignal(0);
  const found = createMemo(() => {
    came();
    const p = at();
    if (!p) return "";
    return stopNear(ctx.planner.stops(), p)?.name ?? cache.get(cellOf(p));
  });
  createEffect(() => {
    const p = at();
    if (!p || found() !== undefined) return;
    const timer = setTimeout(() => {
      const keep = (name: string): void => {
        if (cache.size >= REMEMBERED) cache.delete(cache.keys().next().value!);
        cache.set(cellOf(p), name || formatCoordinate(p.lat, p.lng));
        setCame((n) => n + 1);
      };
      // Not remembered when the question failed: the next rest asks again.
      ctx.places.nameAt(p).then(keep, () => {});
    }, REST_MS);
    onCleanup(() => clearTimeout(timer));
  });
  return () => found() ?? "";
}
