// The auto-router's server settings, as its feature contributes them: they
// join the assembled settings surface (the "Routes" pane, after route
// following), read `config.routing` and write a merge patch into it.

import { describe, expect, test } from "bun:test";
import { BOAT_SETTINGS } from "../../core/settings/boat";
import { COLLISION_SETTINGS } from "../../core/settings/collision";
import type { SettingsCtx } from "../../core/settings/ctx";
import { DEVICE_CATEGORIES, DEVICE_SECTIONS, DEVICE_SETTINGS } from "../../core/settings/device";
import { GNSS_SETTINGS } from "../../core/settings/gnss";
import { createSettingsRegistry } from "../../core/settings/registry";
import { BOAT_CATEGORIES, BOAT_SECTIONS } from "../../core/settings/ServerSettings";
import type { ConfigPatch } from "../../core/serverConfig";
import { AUTOROUTING_DEFAULTS, autoroutingConfig, coerceAutoroutingConfig } from "./config";
import { ROUTING_SECTIONS, ROUTING_SETTINGS } from "./settings";

const reg = createSettingsRegistry<SettingsCtx>(
  [...DEVICE_SETTINGS, ...BOAT_SETTINGS, ...COLLISION_SETTINGS, ...GNSS_SETTINGS, ...ROUTING_SETTINGS],
  [...DEVICE_SECTIONS, ...BOAT_SECTIONS, ...ROUTING_SECTIONS],
  [...DEVICE_CATEGORIES, ...BOAT_CATEGORIES],
);

describe("the auto-router's settings in the assembled surface", () => {
  test("Routes is route following, then the auto-router's four sections", () => {
    expect(reg.sectionsFor("routes").map((s) => s.id)).toEqual([
      "nav",
      "routing",
      "routing-wind",
      "routing-prefs",
      "routing-engines",
    ]);
    // Each routing section carries its own feedback line.
    for (const sec of ["routing", "routing-wind", "routing-prefs", "routing-engines"]) {
      expect(reg.settingsFor(sec).at(-1)?.control.kind).toBe("custom");
    }
  });

  test("the routing map comes first, then its automatic switch", () => {
    expect(reg.settingsFor("routing").slice(0, 2).map((s) => s.id)).toEqual([
      "routing.mivnav_build",
      "routing.artifact_auto_build",
    ]);
  });

  test("no section hides itself, and no Beta switch is left", () => {
    expect(ROUTING_SECTIONS.every((s) => s.hidden === undefined)).toBe(true);
    expect(reg.byId("routing.beta_enabled")).toBeUndefined();
    expect(reg.sectionsFor("advanced").map((s) => s.id)).not.toContain("beta");
  });
});

describe("the routing config section", () => {
  const patches: ConfigPatch[] = [];
  const ctxWith = (routing: Record<string, unknown> | undefined) =>
    ({
      cfg: {
        config: () => ({ routing }),
        patch: async (p: ConfigPatch) => {
          patches.push(p);
        },
      },
    }) as unknown as SettingsCtx;

  test("a setting reads config.routing, falling back to the default for an absent field", () => {
    const comfort = reg.byId("routing.sail_comfort")!;
    expect(comfort.read!(ctxWith({ sail_comfort: "fast" }))).toBe("fast");
    expect(comfort.read!(ctxWith({}))).toBe("balanced");
    expect(comfort.read!(ctxWith(undefined))).toBe("balanced");
  });

  test("a setting writes a merge patch into config.routing", async () => {
    patches.length = 0;
    await reg.byId("routing.default_draft_m")!.write!(ctxWith({}), 2.4);
    expect(patches).toEqual([{ routing: { default_draft_m: 2.4 } }]);
  });

  test("coercion: a junk or partial slice comes back whole and typed", () => {
    expect(coerceAutoroutingConfig(null)).toEqual(AUTOROUTING_DEFAULTS);
    const c = coerceAutoroutingConfig({
      sail_comfort: "nope",
      iala_region: "B",
      default_draft_m: "3",
      lateral_margin_m: 12,
      engine: "mesh",
      beta_enabled: true,
    });
    expect(c.sail_comfort).toBe("balanced");
    expect(c.iala_region).toBe("B");
    expect(c.default_draft_m).toBe(AUTOROUTING_DEFAULTS.default_draft_m);
    expect(c.lateral_margin_m).toBe(12);
    expect("engine" in c).toBe(false);
    expect("beta_enabled" in c).toBe(false);
    expect(autoroutingConfig(undefined)).toEqual(AUTOROUTING_DEFAULTS);
  });
});
