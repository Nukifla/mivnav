// Autorouting for mivnav — the plugin's frontend half (the host loads it from
// src/plugins.ts). Adds the auto-routing route editor (the From/Stop/To
// `route-edit` mode and its sheet), the hazard-avoiding "Go here", the
// route-test probe (Settings → Diagnostics), and the auto-router's server
// settings (Settings → Routes; `config.plugins.autorouting`, ./config.ts).
//
// The host's routes feature keeps the route store, following, the manual
// editor, the leg table, GPX and the straight-line "Go to"; this plugin
// attaches to it as the overlay's edit session and registers the route
// planner (core/routePlanner.ts), which is what turns the host's "Go to" into
// "Go here" and the route list's open/New into this editor. Switched off in
// Settings → Plugins, none of that is registered and the host is exactly the
// core.

import RouteIcon from "lucide-solid/icons/route";
import Waypoints from "lucide-solid/icons/waypoints";
import { onCleanup } from "solid-js";
import { defineFeature } from "../../../frontend/src/core/chrome/feature";
import { registerRoutePlanner } from "../../../frontend/src/core/routePlanner";
import type { MivnavPlugin, PluginHost, PluginInstance } from "../../../frontend/src/plugins";
import { editorCommands } from "./commands";
import { PLUGIN_ID } from "./config";
import { createRouteEditor, ROUTE_EDIT_MODE_ID } from "./editor";
import { createRouteTest, ROUTE_TEST_MODE_ID } from "./routeTest";
import RouteSheet from "./RouteSheet";
import { slotSearchPick } from "./searchPick";
import { ROUTING_SECTIONS, ROUTING_SETTINGS } from "./settings";

function setupAutorouting(host: PluginHost): PluginInstance {
  const routes = host.routes.model;
  const editor = createRouteEditor({
    signalk: host.signalk,
    client: host.routes.client,
    routes,
    notify: host.notify,
  });
  const model = editor.model;
  model.bindExit(() => host.modes.leave());
  model.bindEnter(() => host.modes.enter(ROUTE_EDIT_MODE_ID));
  model.bindOpenManager(() => host.routes.openList());
  model.bindOpenSearchForSlot((target) => host.openSearch(slotSearchPick(model, routes.hasFix, target)));

  // The two seams into the host's route feature, undone with the app.
  const detach = routes.attachEditor(model);
  const unregister = registerRoutePlanner({
    goTo: model.goTo,
    editRoute: model.editRoute,
    newRoute: model.newRoute,
  });
  onCleanup(() => {
    unregister();
    detach();
  });

  const feature = defineFeature({
    id: PLUGIN_ID,
    modes: [editor.mode],
    commands: (deps) => editorCommands(deps, model),
    settings: { settings: ROUTING_SETTINGS, sections: ROUTING_SECTIONS },
  });
  const routeTest = createRouteTest();

  return {
    features: [feature, routeTest.feature],
    RailChrome: () => RouteSheet({ route: model, density: host.density }),
  };
}

const plugin: MivnavPlugin = {
  id: PLUGIN_ID,
  modeIcons: { [ROUTE_EDIT_MODE_ID]: RouteIcon, [ROUTE_TEST_MODE_ID]: Waypoints },
  setup: setupAutorouting,
};

export default plugin;
