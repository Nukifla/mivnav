// Autorouting for mivnav — the plugin's frontend half (the host loads it from
// src/plugins.ts). Adds the route planner (./planner: the `route-edit` mode,
// its sheet and its drawing on the chart), the route-test probe (Settings →
// Diagnostics), and the auto-router's server settings (Settings → Routes;
// `config.plugins.autorouting`, ./config.ts).
//
// The host's routes feature keeps the route store, following, the manual
// editor, the leg table, GPX and the straight-line "Go to"; this plugin
// registers the route planner (core/routePlanner.ts), which is what turns the
// host's "Go to" into "Go here" and the route list's open/New into this
// planner. Switched off in Settings → Plugins, none of that is registered and
// the host is exactly the core.

import RouteIcon from "lucide-solid/icons/route";
import Waypoints from "lucide-solid/icons/waypoints";
import { batch, onCleanup } from "solid-js";
import { defineFeature } from "../../../frontend/src/core/chrome/feature";
import { viewport } from "../../../frontend/src/core/media";
import { registerRoutePlanner } from "../../../frontend/src/core/routePlanner";
import { isPhoneShape } from "../../../frontend/src/core/shell/touch/layout";
import type { MivnavPlugin, PluginHost, PluginInstance } from "../../../frontend/src/plugins";
import { plannerCommands } from "./commands";
import { PLUGIN_ID } from "./config";
import { createPlannerChart } from "./planner/chart";
import type { PlannerCtx } from "./planner/ctx";
import { createPlanner, createPlannerMode, ROUTE_EDIT_MODE_ID } from "./planner/engine";
import PlannerSheet from "./planner/sheet";
import { createPlannerUi } from "./planner/ui";
import { createRouteTest, ROUTE_TEST_MODE_ID } from "./routeTest";
import { ROUTING_SECTIONS, ROUTING_SETTINGS } from "./settings";

function setupAutorouting(host: PluginHost): PluginInstance {
  const routes = host.routes.model;
  const ui = createPlannerUi();
  const device: PlannerCtx["device"] = () => {
    const { width, height } = viewport();
    return isPhoneShape(width, height) ? "phone" : host.pointerCoarse() ? "tablet" : "pc";
  };
  const { planner, places, session } = createPlanner({
    signalk: host.signalk,
    client: host.routes.client,
    routes,
    notify: host.notify,
    enterMode: () => host.modes.enter(ROUTE_EDIT_MODE_ID),
    leaveMode: () => host.modes.leave(),
    onOpen: (hasRoute) =>
      batch(() => {
        ui.reset();
        if (hasRoute) ui.openRoute(device() === "phone" ? "closed" : "open");
        else ui.setSheet("open");
      }),
  });
  const ctx: PlannerCtx = {
    planner,
    places,
    ui,
    signalk: host.signalk,
    settings: host.settings,
    palette: () => host.settings().palette,
    density: host.density,
    device,
    now: Date.now,
    notify: host.notify,
    openRouteList: () => {
      planner.close();
      host.routes.openList();
    },
  };
  if (import.meta.env?.DEV || import.meta.env?.VITE_PERF) (globalThis as { __planner?: PlannerCtx }).__planner = ctx;
  const chart = createPlannerChart(ctx);

  // The seams into the host's route feature, undone with the app.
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
    id: PLUGIN_ID,
    overlay: chart.overlay,
    modes: [createPlannerMode(session)],
    commands: (deps) => plannerCommands(deps, planner, session),
    settings: { settings: ROUTING_SETTINGS, sections: ROUTING_SECTIONS },
  });
  const routeTest = createRouteTest();

  return {
    features: [feature, routeTest.feature],
    attachMap: (map) => chart.attachMap(map),
    PaneChrome: () => PlannerSheet({ ctx }),
  };
}

const plugin: MivnavPlugin = {
  id: PLUGIN_ID,
  modeIcons: { [ROUTE_EDIT_MODE_ID]: RouteIcon, [ROUTE_TEST_MODE_ID]: Waypoints },
  setup: setupAutorouting,
};

export default plugin;
