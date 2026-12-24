// The planner as a chart mode: open exactly while the mode is on. Taps go to
// the chart's own handler (chart/), which knows what was hit.

import type { Mode } from "../../../../../frontend/src/core/chrome/registry";
import type { PlannerSession } from "./planner";

export const ROUTE_EDIT_MODE_ID = "route-edit";

/** True: the tap was the planner's. */
export type ChartTap = NonNullable<Mode["onClick"]>;

let tap: ChartTap | null = null;

/** Hand chart taps to `fn` while the planner is open; returns the undo. */
export function bindChartTap(fn: ChartTap): () => void {
  tap = fn;
  return () => {
    if (tap === fn) tap = null;
  };
}

export function createPlannerMode(session: PlannerSession): Mode {
  return {
    id: ROUTE_EDIT_MODE_ID,
    label: "Route",
    command: "mode-route",
    solo: true,
    ownsBottomBar: true,
    holdsChart: true,
    enter: session.enter,
    leave: session.leave,
    onClick: (click) => tap?.(click) ?? false,
  };
}
