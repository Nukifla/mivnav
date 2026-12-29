// Playing the trip: the moment looked at runs along it, as if it were slid.

import { batch, createEffect, onCleanup, untrack } from "solid-js";
import { prefersReducedMotion } from "../../../../core/media";
import type { PlannerCtx } from "../ctx";

/** However long the trip is. */
const WHOLE_MS = 22_000;
/** With less motion wanted: in steps, this many in all. */
const STEPS = 44;

/** Start, or stop where it is; at the end it begins anew. */
export function playTrip(ctx: PlannerCtx): void {
  const { ui, planner } = ctx;
  if (ui.playing()) return ui.setPlaying(false);
  const t = planner.timeline();
  if (!t) return;
  const from = ui.at();
  batch(() => {
    if (ui.selection() || ui.spot()) ui.select(null);
    ui.setLeaving(false);
    ui.setAt(from === null || from >= t.t1 - 1000 ? t.t0 : Math.max(t.t0, from));
    ui.setPlaying(true);
  });
}

/** Back to the start of the trip, nothing looked at. */
export function stopLooking(ctx: PlannerCtx): void {
  batch(() => {
    ctx.ui.setPlaying(false);
    ctx.ui.setAt(null);
  });
}

/** Call once, in a reactive owner. */
export function bindPlay(ctx: PlannerCtx): void {
  const { ui, planner } = ctx;
  createEffect(() => {
    if (!ui.playing() || !planner.open()) return;
    const slow = prefersReducedMotion();
    let frame = 0;
    let last = performance.now();
    const step = (now: number): void => {
      frame = requestAnimationFrame(step);
      const gone = now - last;
      if (gone < (slow ? WHOLE_MS / STEPS : 30)) return;
      last = now;
      untrack(() => {
        const t = planner.timeline();
        if (!t) return ui.setPlaying(false);
        // A tab that slept does not jump ahead.
        const at = (ui.at() ?? t.t0) + (Math.min(gone, slow ? 600 : 100) / WHOLE_MS) * (t.t1 - t.t0);
        ui.setAt(Math.min(at, t.t1));
        if (at >= t.t1) ui.setPlaying(false);
      });
    };
    frame = requestAnimationFrame(step);
    onCleanup(() => cancelAnimationFrame(frame));
  });
}
