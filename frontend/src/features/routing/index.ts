// Autorouting (beta): the route planner (./planner: the `route-edit` mode,
// its sheet and its drawing on the chart), the route-test probe (Settings →
// Diagnostics), and the auto-router's server settings (Settings → Routes;
// `config.routing`, ./config.ts). The backend half is mivnav/features/routing.
//
// The routes feature (../route) keeps the route store, following, the leg
// table, GPX and the straight-line "Go to"; this registers the route planner
// (core/routePlanner.ts), which is what turns "Go to" into "Go here" and the
// route list's Edit/New into this planner.

import type { Map as MLMap } from "maplibre-gl";
import { batch, onCleanup, type Accessor, type Component } from "solid-js";
import { defineFeature, type AppFeature } from "../../core/chrome/feature";
import type { Notice } from "../../core/chrome/notices";
import type { Density } from "../../core/chrome/registry";
import { viewport } from "../../core/media";
import { registerRoutePlanner } from "../../core/routePlanner";
import type { RoutesClient } from "../../core/routes";
import { isPhoneShape } from "../../core/shell/touch/layout";
import type { SignalKState } from "../../core/signalk";
import type { ChartSettings } from "../../core/style/settings";
import type { RoutesModel } from "../route";
import { plannerCommands } from "./commands";
import { createPlannerChart } from "./planner/chart";
import type { PlannerCtx } from "./planner/ctx";
import { createPlanner, createPlannerMode, ROUTE_EDIT_MODE_ID } from "./planner/engine";
import PlannerSheet from "./planner/sheet";
import { createPlannerUi } from "./planner/ui";
import { createWeather } from "./planner/weather/store";
import { createRouteTest } from "./routeTest";
import { ROUTING_SECTIONS, ROUTING_SETTINGS } from "./settings";

export interface RoutingDeps {
  settings: Accessor<ChartSettings>;
  signalk: SignalKState;
  notify: (notice: Notice) => void;
  /** The chart-mode state; called from handlers, never during set-up. */
  modes: { enter: (id: string) => void; leave: () => void };
  /** The routes feature: its model, the route store's client, and the
   * saved-routes list. */
  routes: { model: RoutesModel; client: RoutesClient; openList: () => void };
  density: Accessor<Density>;
  /** Is this screen worked with fingers? */
  pointerCoarse: Accessor<boolean>;
}

export interface Routing {
  features: readonly AppFeature[];
  /** Once the map exists, under MapView's owner. */
  attachMap: (map: MLMap) => void;
  /** The planner's sheet, over the chart and the dashboard. */
  Sheet: Component;
}

export function createRouting(deps: RoutingDeps): Routing {
  const routes = deps.routes.model;
  const ui = createPlannerUi();
  const device: PlannerCtx["device"] = () => {
    const { width, height } = viewport();
    return isPhoneShape(width, height) ? "phone" : deps.pointerCoarse() ? "tablet" : "pc";
  };
  const { planner, places, session } = createPlanner({
    signalk: deps.signalk,
    client: deps.routes.client,
    routes,
    notify: deps.notify,
    enterMode: () => deps.modes.enter(ROUTE_EDIT_MODE_ID),
    leaveMode: () => deps.modes.leave(),
    onOpen: (hasRoute) =>
      batch(() => {
        ui.reset();
        if (hasRoute) ui.openRoute("closed");
      }),
  });
  const ctx: PlannerCtx = {
    planner,
    places,
    ui,
    weather: createWeather(planner),
    signalk: deps.signalk,
    settings: deps.settings,
    palette: () => deps.settings().palette,
    density: deps.density,
    device,
    now: Date.now,
    notify: deps.notify,
    openRouteList: () => {
      planner.close();
      deps.routes.openList();
    },
  };
  if (import.meta.env?.DEV || import.meta.env?.VITE_PERF) (globalThis as { __planner?: PlannerCtx }).__planner = ctx;
  const chart = createPlannerChart(ctx);

  // The seams into the route feature, undone with the app.
  const unfade = routes.fadeWhile(() => planner.open());
  const unregister = registerRoutePlanner({
    goTo: async (to, label) => session.goTo(to, label),
    editRoute: (route) =>
      route.id === routes.activeRouteId() ? planner.editSailing() : planner.openSaved(route),
    newRoute: session.openBlank,
  });
  onCleanup(() => {
    unregister();
    unfade();
  });

  const feature = defineFeature({
    id: "routing",
    overlay: chart.overlay,
    modes: [createPlannerMode(session)],
    commands: (deps) => plannerCommands(deps, planner, session),
    settings: { settings: ROUTING_SETTINGS, sections: ROUTING_SECTIONS },
  });
  return {
    features: [feature, createRouteTest().feature],
    attachMap: (map) => chart.attachMap(map),
    Sheet: () => PlannerSheet({ ctx }),
  };
}
