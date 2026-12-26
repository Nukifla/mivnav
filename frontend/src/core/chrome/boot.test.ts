/**
 * The boot path. `chrome/config.test.ts` proves `adoptDefaults` seats a new
 * widget; this file proves what App.tsx does, including a re-enactment of
 * `storedSignal`'s shallow merge, which a test starting from a well-formed
 * config cannot see.
 *
 * NB: needs `--conditions=browser` (the `test` script).
 */

import { describe, expect, test } from "bun:test";
import { bootChrome, seedDefaults } from "./boot";
import { DEFAULT_CHROME, type ChromeConfig } from "./config";
import { bandList, bandOf } from "./bands";
import {
  createRegistry,
  defineFeature,
  DEFAULT_DENSITY,
  type Instrument,
  type Registry,
} from "./registry";

function inst(over: Partial<Instrument> & { id: string }): Instrument {
  return {
    short: over.id.slice(0, 3).toUpperCase(),
    label: over.id,
    maxUrgency: "none",
    read: () => ({ value: "1.0" }),
    ...over,
  };
}

const v1: Registry = createRegistry([
  defineFeature({ id: "core", instruments: [inst({ id: "nav.sog" }), inst({ id: "nav.cog" })] }),
]);

/** The next release adds a widget to core and a whole new feature. */
const v2: Registry = createRegistry([
  defineFeature({
    id: "core",
    instruments: [inst({ id: "nav.sog" }), inst({ id: "nav.cog" }), inst({ id: "dbk" })],
  }),
  defineFeature({
    id: "routes",
    instruments: [inst({ id: "route.xte", band: "top", maxUrgency: "notice" })],
  }),
]);

/**
 * The load half of `persist.ts` storedSignal(). Copied because importing it
 * needs a `localStorage` this runner has not got.
 */
const asStored = (parsed: unknown): ChromeConfig =>
  ({ ...DEFAULT_CHROME, ...(parsed as object) }) as ChromeConfig;

describe("seedDefaults", () => {
  // The pointer guess seeds only `pointerCoarse`: a coarse pointer means
  // gloves, not size. Every device starts at `DEFAULT_CHROME.density`.
  test("a coarse pointer opens the bidding on pointerCoarse, not on size", () => {
    expect(seedDefaults(true).pointerCoarse).toBe(true);
    expect(seedDefaults(false).pointerCoarse).toBe(false);
    expect(seedDefaults(true).density).toBe(DEFAULT_DENSITY);
    expect(seedDefaults(false).density).toBe(DEFAULT_DENSITY);
  });

  test("seeds nothing else — band order is still adoptDefaults' job", () => {
    expect(seedDefaults(true).bands.rail.order).toEqual([]);
    expect(seedDefaults(true).enabled).toEqual({});
  });
});

describe("bootChrome", () => {
  test("a first run seats every widget in its declared home, in feature order", () => {
    const cfg = bootChrome(seedDefaults(false), v2);
    expect(cfg.bands.rail.order).toEqual(["nav.sog", "nav.cog", "dbk"]);
    expect(cfg.bands.top.order).toEqual(["route.xte"]);
  });

  test("an upgrade over storedSignal's merge still sees the new widget", () => {
    // What v1 wrote to localStorage, then what persist.ts hands back on v2.
    const written = JSON.stringify(bootChrome(seedDefaults(true), v1));
    const loaded = asStored(JSON.parse(written));

    // `bands` came back wholesale from the v1 payload, so DEFAULT_CHROME's
    // `bands` contributed nothing. Without bootChrome, `dbk` would never reach
    // this user's rail.
    expect(bandList(v2, loaded, "rail").map((i) => i.id)).toEqual(["nav.sog", "nav.cog"]);

    const cfg = bootChrome(loaded, v2);
    expect(bandList(v2, cfg, "rail").map((i) => i.id)).toEqual(["nav.sog", "nav.cog", "dbk"]);
    expect(bandOf(cfg, "route.xte")).toBe("top");
  });

  test("the upgrade keeps what the user set: density, order and enablement", () => {
    const v1cfg = bootChrome(seedDefaults(true), v1);
    const moved: ChromeConfig = {
      ...v1cfg,
      enabled: { "nav.cog": false },
      bands: { ...v1cfg.bands, rail: { order: ["nav.cog", "nav.sog"] } },
    };
    const cfg = bootChrome(asStored(JSON.parse(JSON.stringify(moved))), v2);

    expect(cfg.density).toBe(DEFAULT_DENSITY);
    // Reordered by hand, and the newcomer went to the end rather than
    // rearranging anything.
    expect(cfg.bands.rail.order).toEqual(["nav.cog", "nav.sog", "dbk"]);
    expect(cfg.enabled["nav.cog"]).toBe(false);
    expect(bandList(v2, cfg, "rail").map((i) => i.id)).toEqual(["nav.sog", "dbk"]);
  });

  test("is idempotent — every boot runs it, and the second must not duplicate", () => {
    const once = bootChrome(seedDefaults(false), v2);
    expect(bootChrome(once, v2)).toEqual(once);
  });

  test("survives a config that was hand-edited into nonsense", () => {
    const junk = { density: "gloves", bands: { rail: {} } } as unknown as ChromeConfig;
    const cfg = bootChrome(junk, v2);
    // Anything that isn't a stored number, including a hand-edited string,
    // falls back to `DEFAULT_DENSITY`. See `config.ts` `normalize`.
    expect(cfg.density).toBe(DEFAULT_DENSITY);
    expect(cfg.bands.rail.order).toEqual(["nav.sog", "nav.cog", "dbk"]);
  });

  test("a downgrade keeps the placement of a widget this build lacks", () => {
    // v2's user opens v1: `dbk` is unknown here, so it is skipped, not pruned —
    // and it is still there when they upgrade back.
    const v2cfg = bootChrome(seedDefaults(false), v2);
    const back = bootChrome(v2cfg, v1);
    expect(back.bands.rail.order).toContain("dbk");
    expect(bandList(v1, back, "rail").map((i) => i.id)).toEqual(["nav.sog", "nav.cog"]);
  });
});

describe("bootChrome — migrating a config from before the dashboard slice existed", () => {
  /** A build with a board tab. The page's members are cog+sog. */
  const withPage: Registry = createRegistry([
    defineFeature({
      id: "core",
      instruments: [inst({ id: "nav.sog" }), inst({ id: "nav.cog" })],
      dashboard: [{ id: "nav", label: "Nav", instruments: ["nav.sog", "nav.cog"] }],
    }),
  ]);

  test("a stored config with no dashboard key gets its tabs seeded, not left blank", () => {
    // What an older release wrote to localStorage: no `dashboard` at all, and a
    // rail the user had reordered.
    const oldStored = {
      density: "helm",
      enabled: {},
      bands: { rail: { order: ["nav.cog", "nav.sog"] }, top: { order: [] } },
    };
    const loaded = asStored(JSON.parse(JSON.stringify(oldStored)));

    // The merge filled the missing top-level `dashboard` from DEFAULT_CHROME,
    // but as the empty default. Without adoptDefaults the board would have no
    // tabs.
    expect(loaded.dashboard.tabs).toEqual([]);

    const cfg = bootChrome(loaded, withPage);
    // Seeded in the order of the user's migrated rail.
    expect(cfg.dashboard.tabs).toEqual([{ id: "nav", label: "Nav", order: ["nav.cog", "nav.sog"] }]);
  });

  test("is idempotent — the second boot after migrating changes nothing", () => {
    const oldStored = { density: "desk", enabled: {}, bands: { rail: { order: [] }, top: { order: [] } } };
    const once = bootChrome(asStored(JSON.parse(JSON.stringify(oldStored))), withPage);
    expect(bootChrome(once, withPage)).toEqual(once);
  });
});
