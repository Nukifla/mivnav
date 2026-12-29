// What happens when a place is picked: the same for a row of the list, a tap
// on the chart and a line of the right-click menu.

import { batch } from "solid-js";
import { rangeNm, type GeoPoint } from "../../../../core/chrome/geo";
import type { Route } from "../../../../core/routes";
import type { PlannerCtx } from "../ctx";
import type { Place, PlanStop } from "../types";
import type { SearchFor } from "../ui";

export function boatPlace(ctx: PlannerCtx): Place | null {
  const at = ctx.planner.boatAt();
  return at && { lng: at.lng, lat: at.lat, name: "Boat", boat: true };
}

const asPlace = (s: PlanStop): Place => ({ lng: s.lng, lat: s.lat, name: s.name });

/** Where a new route starts; null: no start chosen and no position either. */
export const startPlace = (ctx: PlannerCtx): Place | null => ctx.ui.from() ?? boatPlace(ctx);

const hasRoute = (ctx: PlannerCtx): boolean => ctx.planner.stops().length > 1;

/** A target picked while there was nowhere to start from. */
const waiting = new WeakMap<PlannerCtx, Place>();

export function openSearch(ctx: PlannerCtx, what: SearchFor): void {
  const { planner, ui } = ctx;
  waiting.delete(ctx);
  batch(() => {
    if (what.kind === "to" && hasRoute(ctx)) {
      const first = planner.stops()[0]!;
      ui.setFrom(first.boat ? null : asPlace(first));
    }
    ui.openSearch(what);
  });
}

/** Back to the plan. A new target shows the chart, not the list; otherwise the
 * list is as it was. */
const showRoute = (ctx: PlannerCtx, chartFirst: boolean): void => ctx.ui.openRoute(chartFirst ? "closed" : undefined);

export function pickPlace(ctx: PlannerCtx, p: Place): void {
  const { planner, places, ui } = ctx;
  const what = ui.searchFor();
  /** Drawn by hand, the first point is only the beginning. */
  const goOn = (): void => void (planner.travel() === "manual" && ui.setByHand(true));
  if (!p.boat && p.kind === "harbour") places.remember(p);
  batch(() => {
    if (what.kind === "from") {
      const target = waiting.get(ctx);
      waiting.delete(ctx);
      if (hasRoute(ctx)) planner.updateStop(planner.stops()[0]!.id, p);
      else if (target) {
        planner.setRoute([p, target]);
        ui.setFrom(null);
        goOn();
      } else {
        ui.openSearch({ kind: "to" });
        ui.setFrom(p.boat ? null : p);
        return;
      }
      return showRoute(ctx, !!target);
    }
    if (what.kind === "to") {
      const from = startPlace(ctx);
      if (!from) {
        ui.openSearch({ kind: "from" });
        waiting.set(ctx, p);
        return;
      }
      planner.setRoute([from, p]);
      ui.setFrom(null);
      goOn();
    } else if (what.kind === "change") planner.updateStop(what.id, p);
    else planner.addStop(p, planner.bestIndex(p));
    showRoute(ctx, what.kind === "to");
  });
}

export function openSavedRoute(ctx: PlannerCtx, r: Route, reversed = false): void {
  batch(() => {
    ctx.planner.openSaved(r, { reversed });
    ctx.ui.setFrom(null);
    showRoute(ctx, true);
  });
}

export function openLastRoute(ctx: PlannerCtx): void {
  batch(() => {
    ctx.planner.openLast();
    ctx.ui.setFrom(null);
    showRoute(ctx, true);
  });
}

/** By hand from "Where to?": the start, then a leg per tap. */
export function startByHand(ctx: PlannerCtx): void {
  batch(() => {
    const from = startPlace(ctx);
    ctx.planner.setTravel("manual");
    ctx.planner.setRoute(from ? [from] : []);
    ctx.ui.setFrom(null);
    showRoute(ctx, true);
    ctx.ui.setByHand(true);
  });
}

/** By hand while there is a route: on and off. */
export function toggleByHand(ctx: PlannerCtx): void {
  const { ui } = ctx;
  if (ui.byHand() && !hasRoute(ctx)) return openSearch(ctx, { kind: "to" });
  batch(() => {
    const on = !ui.byHand();
    ui.select(null);
    ui.setByHand(on);
    if (on) ui.setSheet("closed");
  });
}

/** What an offered point of the chart can become. */
export function takePoint(ctx: PlannerCtx, how: "by" | "on" | "from" | "to", p: Place): void {
  const { planner, ui } = ctx;
  const stops = planner.stops();
  const first = stops[0];
  if (!first) return;
  batch(() => {
    ui.select(null);
    // "Here" on the way stays inside the route; "on to here" makes it longer.
    if (how === "by") planner.addStop(p, Math.max(1, Math.min(planner.bestIndex(p), stops.length - 1)));
    else if (how === "on") planner.addStop(p, stops.length);
    else if (how === "from") planner.updateStop(first.id, p);
    else planner.setRoute([(first.boat && boatPlace(ctx)) || asPlace(first), p]);
  });
}

/** Out of the search, one step: true if there was somewhere to go back to. */
export function leaveSearch(ctx: PlannerCtx): boolean {
  const { ui } = ctx;
  waiting.delete(ctx);
  if (hasRoute(ctx)) ui.openRoute();
  else if (ui.searchFor().kind !== "to") ui.openSearch({ kind: "to" });
  else return false;
  return true;
}

export const isNear = (a: GeoPoint, b: GeoPoint, nm: number): boolean => rangeNm(a, b) < nm;
