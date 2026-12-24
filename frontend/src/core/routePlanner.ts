// The ROUTE PLANNER seam, so core and the routes feature need not know the
// planner (features/routing). Registered, the app's route verbs go through it — "Go
// here" opens it with that target, and it is the only route editor. Absent,
// "Go to" is a straight line and routes can't be edited. Reactive, so what reads it
// (the route list, the info card, the "Go here" button) follows a
// registration.

import { createSignal } from "solid-js";
import type { GeoPoint } from "./chrome/geo";
import type { Route } from "./routes";

export interface RoutePlanner {
  /** "Go here": open the planner with a route from the boat to `to`. Nothing is
   * saved or followed before Go is pressed there. */
  goTo(to: GeoPoint, label?: string): void;
  /** Open a saved route in the planner's editor. */
  editRoute(route: Route): void;
  /** Start a blank new route in the planner's editor. */
  newRoute(): void;
}

const [planner, setPlanner] = createSignal<RoutePlanner | null>(null);

/** The registered planner, or null. */
export const routePlanner = planner;

/** Register `p` as THE route planner (the last registration wins). Returns
 * the un-registration — for a test, since bun shares one module registry
 * across test files, and for the planner's cleanup. */
export function registerRoutePlanner(p: RoutePlanner): () => void {
  setPlanner(() => p);
  return () => {
    if (planner() === p) setPlanner(null);
  };
}
