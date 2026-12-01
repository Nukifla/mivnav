// The plugin's setup against a fake host: it registers the route planner and
// attaches its editor to the host's routes feature, contributes the editor
// mode, the route-test probe and the settings, and undoes both seams when
// the app's owner goes away (bun shares one module registry across test
// files, so nothing may outlive this test).

import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import { routePlanner } from "../../../frontend/src/core/routePlanner";
import type { ActiveLeg, Route, RoutesClient } from "../../../frontend/src/core/routes";
import type { SignalKState } from "../../../frontend/src/core/signalk";
import { DEFAULT_SETTINGS } from "../../../frontend/src/core/style/settings";
import { DESK } from "../../../frontend/src/core/chrome/registry";
import { createRoutes } from "../../../frontend/src/features/route";
import type { PluginHost } from "../../../frontend/src/plugins";
import plugin from "./index";
import { CHOOSE_ON_MAP_RESULT, slotSearchPick, USE_BOAT_POSITION_RESULT } from "./searchPick";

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

describe("the autorouting plugin's setup", () => {
  test("registers the planner and the edit session, and undoes both on dispose", () => {
    const signalk = { self: () => ({ lng: 0, lat: 0 }), course: () => null } as unknown as SignalKState;
    const client = fakeClient();
    const entered: string[] = [];
    let routes!: ReturnType<typeof createRoutes>;
    createRoot((dispose) => {
      routes = createRoutes({ signalk, client, mintId: () => "d" });
      const host: PluginHost = {
        settings: () => DEFAULT_SETTINGS,
        setSettings: () => {},
        toggleWindUnit: () => {},
        modes: { active: () => null, enter: (id) => entered.push(id), leave: () => {} },
        signalk,
        notify: () => {},
        routes: { model: routes.model, client, openList: () => {} },
        density: () => DESK,
        openSearch: () => {},
      };
      expect(routePlanner()).toBeNull();
      const instance = plugin.setup!(host);

      expect(instance.features!.map((f) => f.core.id)).toEqual(["autorouting", "routeTest"]);
      expect(instance.features![0]!.core.modes!.map((m) => m.id)).toEqual(["route-edit"]);
      expect(instance.features![0]!.settings!.sections!.map((s) => s.id)).toEqual([
        "routing",
        "routing-prefs",
        "routing-engines",
      ]);
      expect(instance.RailChrome).toBeDefined();

      // The planner is the editor: "New route" enters the route-edit mode.
      const planner = routePlanner();
      expect(planner).not.toBeNull();
      planner!.newRoute();
      expect(entered).toEqual(["route-edit"]);

      // The editor is the overlay's edit session: its draft is what is drawn.
      const mode = instance.features![0]!.core.modes![0]!;
      mode.enter!();
      expect(routes.model.editing()).toBe(true);
      mode.leave!();
      expect(routes.model.editing()).toBe(false);

      dispose();
    });
    expect(routePlanner()).toBeNull();
  });
});

describe("slotSearchPick", () => {
  test("pinned rows and where a pick goes", () => {
    const calls: string[] = [];
    const model = {
      beginPickOnMap: (t: unknown) => calls.push(`map:${JSON.stringify(t)}`),
      setToBoat: () => calls.push("toBoat"),
      setFromBoat: () => calls.push("fromBoat"),
      insertStop: async (id: string) => (calls.push(`insert:${id}`), true),
      setStop: async (slot: { kind: string }) => (calls.push(`set:${slot.kind}`), true),
    };
    let fix = true;
    const from = slotSearchPick(model, () => fix, { kind: "from" });
    expect(from.pinned!()).toEqual([USE_BOAT_POSITION_RESULT, CHOOSE_ON_MAP_RESULT]);
    fix = false;
    expect(from.pinned!()).toEqual([CHOOSE_ON_MAP_RESULT]);
    const insert = slotSearchPick(model, () => true, { kind: "insert", beforeId: "x" });
    expect(insert.pinned!()).toEqual([CHOOSE_ON_MAP_RESULT]);

    from.onSelect(USE_BOAT_POSITION_RESULT);
    slotSearchPick(model, () => true, { kind: "to" }).onSelect(USE_BOAT_POSITION_RESULT);
    insert.onSelect(CHOOSE_ON_MAP_RESULT);
    insert.onSelect({ ...CHOOSE_ON_MAP_RESULT, source: "poi", lat: 1, lon: 2, title: "Fuel" });
    from.onSelect({ ...CHOOSE_ON_MAP_RESULT, source: "poi", lat: 1, lon: 2, title: "Fuel" });
    expect(calls).toEqual([
      "fromBoat",
      "toBoat",
      'map:{"kind":"insert","beforeId":"x"}',
      "insert:x",
      "set:from",
    ]);
  });
});
