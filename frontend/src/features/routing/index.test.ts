// The feature's setup against a fake app: it registers the route planner,
// contributes its mode, commands and sheet, the route-test probe and the
// settings, and undoes the registration when
// the app's owner goes away (bun shares one module registry across test
// files, so nothing may outlive this test).

import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import { routePlanner } from "../../core/routePlanner";
import type { ActiveLeg, Route, RoutesClient } from "../../core/routes";
import type { SignalKState } from "../../core/signalk";
import { DEFAULT_SETTINGS } from "../../core/style/settings";
import { DESK } from "../../core/chrome/registry";
import { createRoutes } from "../route";
import { createRouting } from "./index";
import { plannerCommands } from "./commands";

function fakeClient(): RoutesClient {
  const [routes, setRoutes] = createSignal<Route[]>([]);
  const [active, setActive] = createSignal<ActiveLeg | null>(null);
  return {
    routes,
    active,
    refresh: async () => {},
    save: async (r) => {
      const saved = { ...r, rev: r.rev + 1 };
      setRoutes((rs) => [saved, ...rs.filter((x) => x.id !== r.id)]);
      return saved;
    },
    remove: async (id) => setRoutes((rs) => rs.filter((r) => r.id !== id)),
    setActive: async (leg) => void setActive(leg),
  };
}

describe("the routing feature's setup", () => {
  test("registers the planner, and undoes it on dispose", () => {
    const signalk = { self: () => ({ lng: 0, lat: 0 }), course: () => null } as unknown as SignalKState;
    const client = fakeClient();
    const entered: string[] = [];
    let routes!: ReturnType<typeof createRoutes>;
    createRoot((dispose) => {
      routes = createRoutes({ signalk, client, mintId: () => "d" });
      const deps: Parameters<typeof createRouting>[0] = {
        settings: () => DEFAULT_SETTINGS,
        modes: { enter: (id) => entered.push(id), leave: () => {} },
        signalk,
        notify: () => {},
        routes: { model: routes.model, client, openList: () => {} },
        density: () => DESK,
        pointerCoarse: () => false,
      };
      expect(routePlanner()).toBeNull();
      const routing = createRouting(deps);

      expect(routing.features.map((f) => f.core.id)).toEqual(["routing", "routeTest"]);
      expect(routing.features[0]!.core.modes!.map((m) => m.id)).toEqual(["route-edit"]);
      expect(routing.features[0]!.settings!.sections!.map((s) => s.id)).toEqual([
        "routing",
        "routing-wind",
        "routing-prefs",
        "routing-engines",
      ]);
      expect(routing.Sheet).toBeDefined();

      const planner = routePlanner();
      expect(planner).not.toBeNull();
      planner!.newRoute();
      expect(entered).toEqual(["route-edit"]);

      dispose();
    });
    expect(routePlanner()).toBeNull();
  });
});

describe("the commands", () => {
  const commands = (mode: string | null, stops: number, problem: unknown = null) => {
    const calls: string[] = [];
    const list = plannerCommands(
      { activeMode: () => mode, toggleMode: (id: string) => calls.push(`toggle ${id}`) } as never,
      { stops: () => Array(stops), summary: () => ({ problem }), go: async () => (calls.push("go"), true) } as never,
      { openBlank: () => calls.push("blank") } as never,
    );
    const get = (id: string) => list.find((c) => c.id === id)!;
    return { calls, get, run: (id: string) => get(id).run({ close: () => {} } as never) };
  };

  test("one opens and closes the planner, one starts a new route", () => {
    expect(commands(null, 0).get("mode-route").label).toBe("Plan route");
    const c = commands("route-edit", 0);
    expect(c.get("mode-route").label).toBe("Close route planner");
    c.run("mode-route");
    c.run("route-new");
    expect(c.calls).toEqual(["toggle route-edit", "blank"]);
  });

  test("Go only with a route that leads there, and without a key", () => {
    const enabled = (...a: Parameters<typeof commands>): boolean => commands(...a).get("route-go").enabled!(undefined as never);
    expect([enabled("route-edit", 2), enabled("route-edit", 1), enabled(null, 2), enabled("route-edit", 2, {})]).toEqual([true, false, false, false]);
    expect(commands("route-edit", 2).get("route-go").keybinding).toBeUndefined();
  });
});
