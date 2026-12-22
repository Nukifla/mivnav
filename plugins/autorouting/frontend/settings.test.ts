// The auto-router's server settings, as the plugin contributes them: they
// join the host's assembled settings surface (the "Routes" pane, after route
// following), read this plugin's slice of the config (`plugins.autorouting`)
// and write a merge patch into it.

import { describe, expect, test } from "bun:test";
import { BOAT_SETTINGS } from "../../../frontend/src/core/settings/boat";
import { COLLISION_SETTINGS } from "../../../frontend/src/core/settings/collision";
import type { SettingsCtx } from "../../../frontend/src/core/settings/ctx";
import { DEVICE_CATEGORIES, DEVICE_SECTIONS, DEVICE_SETTINGS } from "../../../frontend/src/core/settings/device";
import { GNSS_SETTINGS } from "../../../frontend/src/core/settings/gnss";
import { createSettingsRegistry } from "../../../frontend/src/core/settings/registry";
import { BOAT_CATEGORIES, BOAT_SECTIONS } from "../../../frontend/src/core/settings/ServerSettings";
import type { ConfigPatch } from "../../../frontend/src/core/serverConfig";
import { AUTOROUTING_DEFAULTS, autoroutingConfig, coerceAutoroutingConfig } from "./config";
import { ROUTING_SECTIONS, ROUTING_SETTINGS } from "./settings";

const reg = createSettingsRegistry<SettingsCtx>(
  [...DEVICE_SETTINGS, ...BOAT_SETTINGS, ...COLLISION_SETTINGS, ...GNSS_SETTINGS, ...ROUTING_SETTINGS],
  [...DEVICE_SECTIONS, ...BOAT_SECTIONS, ...ROUTING_SECTIONS],
  [...DEVICE_CATEGORIES, ...BOAT_CATEGORIES],
);

describe("the auto-router's settings in the host's surface", () => {
  test("Routes is route following, then the auto-router's three sections", () => {
    expect(reg.sectionsFor("routes").map((s) => s.id)).toEqual([
      "nav",
      "routing",
      "routing-prefs",
      "routing-engines",
    ]);
    // Each routing section carries its own feedback line.
    for (const sec of ["routing", "routing-prefs", "routing-engines"]) {
      expect(reg.settingsFor(sec).at(-1)?.control.kind).toBe("custom");
    }
  });

  test("the router comes first, then building its files, then its automatic switch", () => {
    expect(reg.settingsFor("routing").slice(0, 3).map((s) => s.id)).toEqual([
      "routing.engine",
      "routing.mivnav_build",
      "routing.artifact_auto_build",
    ]);
  });

  test("no section hides itself — the plugin switch is the only gate, and no Beta switch is left", () => {
    expect(ROUTING_SECTIONS.every((s) => s.hidden === undefined)).toBe(true);
    expect(reg.byId("routing.beta_enabled")).toBeUndefined();
    expect(reg.sectionsFor("advanced").map((s) => s.id)).not.toContain("beta");
  });
});

describe("the plugin's config slice", () => {
  const patches: ConfigPatch[] = [];
  const ctxWith = (plugins: Record<string, unknown> | undefined) =>
    ({
      cfg: {
        config: () => ({ plugins }),
        patch: async (p: ConfigPatch) => {
          patches.push(p);
        },
      },
    }) as unknown as SettingsCtx;

  test("a setting reads plugins.autorouting, falling back to the default for an absent field", () => {
    const catzoc = reg.byId("routing.artifact_catzoc_allowance_mode")!;
    expect(catzoc.read!(ctxWith({ autorouting: { artifact_catzoc_allowance_mode: "half" } }))).toBe("half");
    expect(catzoc.read!(ctxWith({ autorouting: {} }))).toBe("off");
    expect(catzoc.read!(ctxWith(undefined))).toBe("off");
  });

  test("a setting writes a merge patch into plugins.autorouting", async () => {
    patches.length = 0;
    await reg.byId("routing.default_draft_m")!.write!(ctxWith({}), 2.4);
    expect(patches).toEqual([{ plugins: { autorouting: { default_draft_m: 2.4 } } }]);
  });

  test("the router picker reads and writes `engine`, standard by default", async () => {
    const engine = reg.byId("routing.engine")!;
    expect(engine.read!(ctxWith(undefined))).toBe("mivnav");
    expect(engine.read!(ctxWith({ autorouting: { engine: "mesh" } }))).toBe("mesh");
    expect(engine.read!(ctxWith({ autorouting: { engine: "raster" } }))).toBe("mivnav");
    patches.length = 0;
    await engine.write!(ctxWith({}), "mesh");
    expect(patches).toEqual([{ plugins: { autorouting: { engine: "mesh" } } }]);
    expect(reg.byId("routing.algorithm")).toBeUndefined();
  });

  test("the mesh router greys out only what it does not read", () => {
    const grey = (engine: string) =>
      ROUTING_SETTINGS.filter((s) => s.disabledWhen?.(ctxWith({ autorouting: { engine } }))).map(
        (s) => s.id,
      );
    expect(grey("mivnav")).toEqual([]);
    expect(grey("mesh").sort()).toEqual([
      "routing.cable_avoidance_weight",
      "routing.fairway_preference_weight",
      "routing.mivnav_beam_m",
      "routing.mivnav_directional_rules",
      "routing.turn_cost_weight",
    ]);
  });

  test("coercion: a junk or partial slice comes back whole and typed", () => {
    expect(coerceAutoroutingConfig(null)).toEqual(AUTOROUTING_DEFAULTS);
    const c = coerceAutoroutingConfig({
      artifact_catzoc_allowance_mode: "nope",
      iala_region: "B",
      default_draft_m: "3",
      lateral_margin_m: 12,
      algorithm: "raster",
      beta_enabled: true,
    });
    expect(c.artifact_catzoc_allowance_mode).toBe("off");
    expect(c.iala_region).toBe("B");
    expect(c.default_draft_m).toBe(AUTOROUTING_DEFAULTS.default_draft_m);
    expect(c.lateral_margin_m).toBe(12);
    expect("algorithm" in c).toBe(false);
    expect("beta_enabled" in c).toBe(false);
    expect(autoroutingConfig(undefined)).toEqual(AUTOROUTING_DEFAULTS);
  });
});
