// The chart moves by itself in two cases only: a new target is fitted once into
// the part that shows, and a route out of sight is shown while its timetable is
// open. Never for an edit.

import type { LngLat, Map as MLMap } from "maplibre-gl";
import { createEffect, on, onCleanup, untrack } from "solid-js";
import type { GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import { chartCover, type Cover } from "../../../../../frontend/src/core/shell/geometry";
import { whenCalm } from "../../../../../frontend/src/core/shell/motion/busy";
import { prefersReducedMotion } from "../../../../../frontend/src/core/media";
import type { PlannerCtx } from "../ctx";
import type { PlanStop } from "../types";
import { outside } from "./hit";
import { viewOf } from "./world";

/** The way is usually there by now; the chart does not wait longer for it. */
const WAIT_FOR_WAY_MS = 350;
/** After that, a way that runs out of sight is still worth one more look. */
const LATE_WAY_MS = 8000;
const DURATION = 550;

/** Other stops altogether: a new target, not a change of the old route. */
export function isNewTarget(before: readonly PlanStop[], now: readonly PlanStop[]): boolean {
  return now.length > 1 && !now.some((s) => before.some((b) => b.id === s.id));
}

export interface Camera {
  /** The next new target is in view already (a finger picked it). */
  keep(): void;
}

export function createCamera(map: MLMap, ctx: PlannerCtx): Camera {
  const { planner, ui } = ctx;
  let touched = false;
  let keep = false;
  // What stood in the middle of the canvas: MapLibre's centre is the middle of
  // the part that shows, and that is another place once the sheet has moved.
  let back: { middle: LngLat; zoom: number } | null = null;
  let timers: ReturnType<typeof setTimeout>[] = [];
  let waiting: (() => void) | null = null;

  const later = (f: () => void, ms: number) => timers.push(setTimeout(() => untrack(f), ms));
  const forget = () => {
    timers.forEach(clearTimeout);
    timers = [];
    waiting = null;
  };

  const points = (): GeoPoint[] => [
    ...planner.stops(),
    ...planner.legs().flatMap((l) => (l.ways.length > 1 ? l.ways.flatMap((w) => [...w.points]) : [...l.points])),
  ];
  const margin = (): number => (ctx.device() === "phone" ? 42 : 60);
  const hidden = (pts: GeoPoint[]): boolean => {
    const c = chartCover();
    const box = map.getContainer();
    return outside(viewOf(map), pts, {
      left: c.left + 4,
      top: c.top + 4,
      right: box.clientWidth - c.right - 4,
      bottom: box.clientHeight - c.bottom - 4,
    });
  };

  const fit = (pts: GeoPoint[]) => {
    if (pts.length === 0) return;
    const lng0 = pts[0]!.lng;
    let [w, e, s, n] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const p of pts) {
      const lng = p.lng + Math.round((lng0 - p.lng) / 360) * 360;
      w = Math.min(w, lng);
      e = Math.max(e, lng);
      s = Math.min(s, p.lat);
      n = Math.max(n, p.lat);
    }
    // MapLibre adds its own padding, which may still be the cover of before.
    const cover = chartCover();
    const now = map.getPadding() as Cover;
    const m = margin();
    const side = (k: keyof Cover): number => cover[k] - (now[k] ?? 0) + m;
    map.fitBounds(
      [
        [w, s],
        [e, n],
      ],
      {
        padding: { top: side("top") + 10, right: side("right"), bottom: side("bottom"), left: side("left") },
        maxZoom: 14,
        duration: prefersReducedMotion() ? 0 : DURATION,
      },
      { planner: true },
    );
  };

  const onMove = (e: { planner?: boolean; mivnavAuto?: boolean }) => {
    if (e.planner || e.mivnavAuto) return;
    touched = true;
    back = null;
  };
  map.on("movestart", onMove as () => void);

  const waysKnown = (): boolean => planner.legs().every((l) => l.state !== "planning");

  let before: readonly PlanStop[] = [];
  createEffect(() => {
    const stops = planner.stops();
    const fresh = isNewTarget(before, stops);
    before = stops;
    if (!planner.open() || !fresh) return;
    forget();
    back = null;
    if (keep) {
      keep = false;
      return;
    }
    touched = false;
    const go = () => {
      if (touched || !waiting) return;
      waiting = null;
      fit(points());
      if (waysKnown()) return;
      waiting = () => {
        if (!touched && waysKnown() && hidden(points())) fit(points());
        if (waysKnown()) forget();
      };
      later(forget, LATE_WAY_MS);
    };
    // One frame at least: the sheet says what it will cover.
    waiting = () => waysKnown() && requestAnimationFrame(() => untrack(go));
    later(go, WAIT_FOR_WAY_MS);
  });
  createEffect(() => {
    planner.legs();
    untrack(() => waiting?.());
  });

  let cancelTurn = (): void => {};
  const turn = (open: boolean) => {
    if (!planner.open()) return;
    if (open) {
      if (waiting || planner.stops().length < 2 || !hidden(points())) return;
      const box = map.getContainer();
      const at = { middle: map.unproject([box.clientWidth / 2, box.clientHeight / 2]), zoom: map.getZoom() };
      fit(points());
      back = at;
    } else if (back && ui.view() === "route") {
      const to = back;
      back = null;
      const p = map.getPadding() as Cover;
      map.easeTo(
        {
          center: to.middle,
          offset: [(p.right - p.left) / 2, (p.bottom - p.top) / 2],
          zoom: to.zoom,
          duration: prefersReducedMotion() ? 0 : DURATION,
        },
        { planner: true },
      );
    }
  };
  createEffect(
    on(
      () => planner.open() && ui.view() === "route" && ui.sheet() === "open",
      (open, was) => {
        if (open === was || !planner.open()) return;
        // The sheet first, then the chart: both at once stutter on a slow
        // screen. A frame later the sheet has said what it covers and is moving.
        cancelTurn();
        const frame = requestAnimationFrame(() => (cancelTurn = whenCalm(() => untrack(() => turn(open)))));
        cancelTurn = () => cancelAnimationFrame(frame);
      },
      { defer: true },
    ),
  );
  createEffect(() => {
    if (planner.open()) return;
    forget();
    back = null;
    keep = false;
  });

  onCleanup(() => {
    forget();
    cancelTurn();
    map.off("movestart", onMove as () => void);
  });
  return { keep: () => (keep = true) };
}
