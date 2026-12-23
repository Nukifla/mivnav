// Saving the plan and sailing it: which route it becomes, and which of its
// points the boat steers to first. Nothing here runs before Go, Done or Save.

import type { GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import type { Notice } from "../../../../../frontend/src/core/chrome/notices";
import { RouteSaveError, type Route, type RoutesClient, type Waypoint } from "../../../../../frontend/src/core/routes";
import { GO_HERE_ROUTE_ID, wpPoint, type RoutesModel } from "../../../../../frontend/src/features/route";
import { followStartIndex } from "../../../../../frontend/src/features/route/follow";
import { uncheckedTitle } from "../../routing";
import type { PlanLeg, PlanStop } from "../types";
import { distanceToLine } from "./line";
import { clip, isoSeconds, toWaypoints } from "./store";

export interface SailDeps {
  client: RoutesClient;
  routes: Pick<RoutesModel, "follow" | "followGoHere">;
  notify(n: Notice): void;
  mintId(): string;
}

/** The plan as it stands, every leg settled. */
export interface Settled {
  stops: readonly PlanStop[];
  legs: readonly PlanLeg[];
  speedKn: number;
  departMs: number | null;
  nameOf(s: PlanStop): string;
}

export type SaveResult = { saved: Route } | "conflict" | "failed";

/** Beside a saved route the boat may join it; from further off it needs a way there. */
const JOIN_NM = 0.5;

export const besideRoute = (route: Route, boat: GeoPoint | null): boolean =>
  !boat || route.waypoints.length === 0 || distanceToLine(route.waypoints.map(wpPoint), boat) <= JOIN_NM;

/** The points of `wps`, the one steered to first under the id the boat steers
 * to now. The server drops the course of a followed route whose target is
 * gone, and the autopilot would lose it for a moment. */
export function keepTarget(wps: readonly Waypoint[], target: number, activeId: string | null): Waypoint[] {
  return wps.map((w, i) => (i === target && activeId !== null ? { ...w, id: activeId } : w));
}

export function createSail(deps: SailDeps) {
  const { client, notify } = deps;
  // One write at a time, or the second one goes out with an old rev.
  let chain: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const mine = chain.then(run);
    chain = mine.catch(() => {});
    return mine;
  };

  const write = (route: Route): Promise<SaveResult> =>
    inTurn(async () => {
      try {
        return { saved: await client.save(route) };
      } catch (e) {
        if (e instanceof RouteSaveError && e.status === 409) {
          await client.refresh();
          notify({
            id: `route-conflict:${route.id}`,
            title: "Route changed on another device",
            detail: "Showing the latest saved version. Undo brings yours back.",
          });
          return "conflict";
        }
        console.error("route: save failed", e);
        notify({ id: `route-save-failed:${route.id}`, title: "Couldn’t save route", detail: "Your change isn’t saved yet." });
        return "failed";
      }
    });

  const build = (p: Settled, id: string, name: string, rev: number): Route => ({
    id,
    name: clip(name),
    waypoints: toWaypoints(p.stops, p.legs, p.nameOf, deps.mintId),
    plan_speed_kn: p.speedKn,
    depart_at: p.departMs === null ? null : isoSeconds(p.departMs),
    rev,
    updated: 0,
  });

  const warnUnchecked = (legs: readonly PlanLeg[]): void => {
    const flags = legs.filter((l) => l.mode === "auto").flatMap((l) => l.approximate);
    if (!flags.some(Boolean)) {
      if (legs.some((l) => l.checkManually.some(Boolean))) {
        notify({ id: "route-plan-hazard", title: "Check the amber part on the chart" });
      }
      return;
    }
    notify({
      id: "route-plan-hazard",
      title: uncheckedTitle({ approximateLegs: flags }),
      detail: "The dashed parts are not checked against the chart.",
    });
  };

  return {
    save: (p: Settled, id: string, name: string, rev: number): Promise<SaveResult> => write(build(p, id, name, rev)),

    /** The saved route itself, from where the boat is. */
    async followSaved(route: Route): Promise<boolean> {
      const r = await deps.routes.follow(route, { confirmed: true });
      return r === "started" || r === "already";
    },

    /** Follow the plan, as the one route kept for that. */
    async followPlan(p: Settled, boat: GeoPoint | null): Promise<boolean> {
      const route = build(p, GO_HERE_ROUTE_ID, p.nameOf(p.stops[p.stops.length - 1]!), 0);
      const target = followStartIndex(boat, route.waypoints);
      const active = client.active();
      const waypoints = keepTarget(
        route.waypoints,
        target,
        active?.route_id === GO_HERE_ROUTE_ID ? active.waypoint_id : null,
      );
      const ok = await inTurn(() =>
        deps.routes.followGoHere({ route: { ...route, waypoints }, activeWaypointId: waypoints[target]!.id }),
      );
      if (ok) warnUnchecked(p.legs);
      else notify({ id: "route-follow-failed", title: "Couldn’t start the route", detail: "Nothing has changed on board." });
      return ok;
    },

    /** The followed route, changed under way: keeps its id, and what already
     * lies behind if it is one of the user's own. */
    async changeFollowed(p: Settled, was: Route, boat: GeoPoint | null): Promise<SaveResult> {
      const own = was.id !== GO_HERE_ROUTE_ID;
      const now = client.routes().find((r) => r.id === was.id) ?? was;
      const active = client.active();
      const activeId = active?.route_id === was.id ? active.waypoint_id : null;
      const built = build(p, was.id, own ? was.name : p.nameOf(p.stops[p.stops.length - 1]!), was.rev);
      const reached = Math.max(0, now.waypoints.findIndex((w) => w.id === activeId));
      const behind = own ? now.waypoints.slice(0, reached) : [];
      // Joined to what lies behind, the boat's place is a bend, not a stop.
      const ahead = behind.length > 0 ? built.waypoints.map((w, i) => (i === 0 ? { ...w, name: "" } : w)) : built.waypoints;
      const target = followStartIndex(boat, ahead);
      const steered = keepTarget(ahead, target, activeId);
      const result = await write({ ...built, waypoints: [...behind, ...steered] });
      if (typeof result === "string") return result;
      try {
        await client.setActive({ route_id: was.id, waypoint_id: steered[target]!.id });
      } catch (e) {
        console.error("route: could not follow the changed route", e);
        notify({ id: "route-follow-failed", title: "Couldn’t change the followed route", detail: String(e) });
        return "failed";
      }
      warnUnchecked(p.legs);
      return result;
    },
  };
}
