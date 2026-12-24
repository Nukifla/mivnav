/**
 * Measure (README #6), asserted with no DOM and no map: moves and taps go in as
 * lng/lat, the model comes out. `drag.ts` and `overlay.ts` are the map's side.
 *
 * NB: needs `--conditions=browser` (`bun run test`): bare `bun test` resolves
 * solid-js's SSR build, where the memos here would be asserted vacuously.
 */

import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import type { SignalKState, Vessel } from "../../core/signalk";
import { createMeasure } from "./index";
import { measureCommands } from "./commands";
import { createModeState } from "../../core/chrome/modes";
import { createRegistry, DESK, HELM, type Feature } from "../../core/chrome/registry";
import type { ModeClick } from "../../core/chrome/modes";
import type { CommandDeps } from "../../core/chrome/commands";

const at = (lng: number, lat: number): ModeClick => ({
  point: { x: 0, y: 0 },
  lngLat: { lng, lat },
  radius: 8,
  pick: () => [],
});

const BOAT: Vessel = { lng: 12.6, lat: 55.9, sogMs: 3 };

function fakeSignalK(initial: Vessel | null = BOAT): {
  state: SignalKState;
  setSelf: (v: Vessel | null) => void;
} {
  const [self, setSelf] = createSignal<Vessel | null>(initial);
  return {
    state: { self, targets: () => [], status: () => "connected", autopilot: () => null },
    setSelf: (v) => setSelf(v),
  };
}

/** The tool as the app assembles it: a feature in a registry behind the seam. */
function harness(initial: Vessel | null = BOAT) {
  return createRoot((dispose) => {
    const sk = fakeSignalK(initial);
    const measure = createMeasure(sk.state);
    const modes = createModeState(createRegistry([measure.feature.core]));
    const mode = measure.feature.core.modes![0]!;
    return { ...measure.model, mode, feature: measure.feature.core, modes, sk, dispose };
  });
}

/** In the mode, with the far end 6 nm north of the boat. */
function measuring(initial: Vessel | null = BOAT) {
  const h = harness(initial);
  h.modes.enter("measure");
  h.move("to", { lng: 12.6, lat: 56.0 });
  return h;
}

test("contributes exactly one mode, and no instruments", () => {
  const h = harness();
  expect(h.feature.modes?.map((m) => m.id)).toEqual(["measure"]);
  expect(h.feature.instruments ?? []).toHaveLength(0);
  h.dispose();
});

describe("the ends", () => {
  test("the start is the boat, and the range closes as it sails", () => {
    const h = measuring();
    expect(h.fromBoat()).toBe(true);
    expect(h.leg()!.rangeNm).toBeCloseTo(6, 2);
    expect(h.leg()!.brgDeg).toBeCloseTo(0, 3);
    h.sk.setSelf({ ...BOAT, lat: 55.95 });
    expect(h.a()).toEqual({ lng: 12.6, lat: 55.95 });
    expect(h.leg()!.rangeNm).toBeCloseTo(3, 2);
    h.dispose();
  });

  test("pulled off the boat, the start stays where it was put", () => {
    const h = measuring();
    h.move("from", { lng: 12.6, lat: 55.8 });
    h.sk.setSelf({ ...BOAT, lat: 55.95 });
    expect(h.fromBoat()).toBe(false);
    expect(h.a()).toEqual({ lng: 12.6, lat: 55.8 });
    h.move("from", null); // let go on the boat
    expect(h.fromBoat()).toBe(true);
    expect(h.a()).toEqual({ lng: 12.6, lat: 55.95 });
    h.dispose();
  });

  test("a tap moves the far end and never the start", () => {
    const h = measuring();
    h.move("from", { lng: 12.6, lat: 55.8 });
    expect(h.modes.handleClick(at(13.0, 55.5))).toBe(true);
    expect(h.b()).toEqual({ lng: 13.0, lat: 55.5 });
    expect(h.a()).toEqual({ lng: 12.6, lat: 55.8 });
    h.dispose();
  });

  test("a press on an end is not a tap on the chart beside it", () => {
    const h = measuring();
    h.setGrabbed(true);
    expect(h.modes.handleClick(at(12.6, 55.9))).toBe(true); // still not "what is here?"
    expect(h.b()).toEqual({ lng: 12.6, lat: 56.0 });
    h.setGrabbed(false);
    h.modes.handleClick(at(12.7, 55.9));
    expect(h.b()).toEqual({ lng: 12.7, lat: 55.9 });
    h.dispose();
  });

  test("seeded from a point: that is the start, and the far end is put anew", () => {
    const h = measuring();
    h.seed({ lng: 13.0, lat: 55.5 });
    expect(h.fromBoat()).toBe(false);
    expect(h.a()).toEqual({ lng: 13.0, lat: 55.5 });
    expect(h.b()).toBeNull();
    h.dispose();
  });

  test("a lost fix takes the line away and keeps the far end for its return", () => {
    const h = measuring();
    h.sk.setSelf(null);
    expect(h.leg()).toBeNull();
    expect(h.b()).toEqual({ lng: 12.6, lat: 56.0 });
    h.sk.setSelf(BOAT);
    expect(h.leg()!.rangeNm).toBeCloseTo(6, 2);
    h.dispose();
  });

  test("leaving drops it all, and entering again starts at the boat", () => {
    const h = measuring();
    h.move("from", { lng: 12.6, lat: 55.8 });
    h.modes.leave();
    expect([h.a(), h.b(), h.leg()]).toEqual([null, null, null]);
    expect(h.modes.handleClick(at(12.6, 55.9))).toBe(false);
    h.modes.enter("measure");
    expect(h.fromBoat()).toBe(true);
    expect(h.b()).toBeNull();
    h.dispose();
  });
});

test("a new line points beside the course, and anywhere at rest", () => {
  const h = harness({ ...BOAT, cogDeg: 90 });
  expect(h.course()).toBe(115);
  h.sk.setSelf({ ...BOAT, cogDeg: 90, sogMs: 0.1 });
  expect(h.course()).toBeUndefined();
  h.dispose();
});

test("the ruler marks step with the zoom", () => {
  const h = measuring();
  h.setZoom(10);
  const far = h.step()!;
  h.setZoom(14);
  expect(h.step()!).toBeLessThan(far);
  h.dispose();
});

describe("the pill — only what the chart cannot say", () => {
  const pill = (h: ReturnType<typeof harness>, density = DESK) => h.mode.pill!({ density });

  test("the time to run it, not the range or the bearing", () => {
    const h = measuring(); // 6 nm at 3 m/s ≈ 5.83 kn ≈ 62 min
    expect(pill(h).status).toBe("1h 02 at 5.8 kn");
    // README #7: at helm the widget drops the speed, or the shell would cut it.
    expect(pill(h, HELM).status).toBe("1h 02");
    h.dispose();
  });

  test("lying still there is no time to tell", () => {
    const h = measuring({ ...BOAT, sogMs: 0 });
    expect(pill(h).status).toBeUndefined();
    h.dispose();
  });

  test("From boat is there only while the start is elsewhere", () => {
    const h = measuring();
    expect(pill(h).actions).toEqual([]);
    h.move("from", { lng: 12.6, lat: 55.8 });
    const [action] = pill(h).actions!;
    expect(action!.id).toBe("boat");
    action!.run();
    expect(h.fromBoat()).toBe(true);
    h.move("from", { lng: 12.6, lat: 55.8 });
    h.sk.setSelf(null); // no boat to go back to
    expect(pill(h).actions).toEqual([]);
    h.dispose();
  });
});

// The `M` launcher command belongs to this feature (`measureCommands`), fanned
// into the palette by the composition root via `featureCommands`. These
// assertions moved here from chrome/commands.test.ts so the chrome test — which
// is core — no longer imports a feature.
describe("the M launcher command", () => {
  /** A minimal CommandDeps: `measureCommands` only reads/writes the mode. */
  function launcherDeps() {
    let mode: string | null = null;
    const deps = {
      activeMode: () => mode,
      toggleMode: (id: string) => (mode = mode === id ? null : id),
    } as unknown as CommandDeps;
    return { deps, mode: () => mode };
  }

  function run(cmds: ReturnType<typeof measureCommands>, id: string) {
    const cmd = cmds.find((c) => c.id === id);
    if (!cmd) throw new Error(`no command ${id}`);
    cmd.run({ close: () => {}, prompt: () => {} });
  }

  test("mode-measure toggles the mode and labels itself by active state", () => {
    const h = launcherDeps();
    run(measureCommands(h.deps), "mode-measure");
    expect(h.mode()).toBe("measure");
    expect(measureCommands(h.deps).find((c) => c.id === "mode-measure")!.label).toBe(
      "Stop measuring",
    );
  });

  test("measure carries a first-class M keybinding (the accelerator source)", () => {
    const cmd = measureCommands(launcherDeps().deps).find((c) => c.id === "mode-measure")!;
    expect(cmd.keybinding).toEqual({ key: "m" });
  });
});
