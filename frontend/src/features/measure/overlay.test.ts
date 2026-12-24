/**
 * What reaches the map source, and a regression: `updateMeasureData` must read
 * the model BEFORE it looks for the source. Its first run can come before the
 * source exists, and an effect that returned early never subscribed to the
 * model: the line stood still for the session. See
 * docs/architecture/measure-overlay.md.
 *
 * NB: needs `--conditions=browser` (`bun run test`).
 */

import { describe, expect, test } from "bun:test";
import { createEffect, createRoot, createSignal } from "solid-js";
import type { Map as MLMap } from "maplibre-gl";
import type { SignalKState, Vessel } from "../../core/signalk";
import { createMeasure } from "./index";
import { updateMeasureData } from "./overlay";

const BOAT: Vessel = { lng: 12.6, lat: 55.9, sogMs: 3 };

function fakeSignalK(): SignalKState {
  return { self: () => BOAT, targets: () => [], status: () => "connected", autopilot: () => null };
}

/** A map whose "measure" source starts ABSENT and is installed later, on
 * demand — the exact shape of the real race (`ensureOverlays` adds the source
 * strictly after `setLoaded(true)` has already re-run every subscriber). */
function fakeMap() {
  let installed = false;
  const setDataCalls: GeoJSON.FeatureCollection[] = [];
  const source = { setData: (d: GeoJSON.FeatureCollection) => setDataCalls.push(d) };
  const map = {
    getSource: (id: string) => (id === "measure" && installed ? source : undefined),
  };
  return {
    map: map as unknown as MLMap,
    install: () => (installed = true),
    setDataCalls,
    lastKinds: () => setDataCalls.at(-1)?.features.map((f) => f.properties!.kind as string) ?? [],
  };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("outside the mode", () => {
  test("no ring on the boat: `From boat` draws nothing until measure is entered", () => {
    const { map, install, setDataCalls, lastKinds } = fakeMap();
    install();
    const { model, feature } = createMeasure(fakeSignalK());
    const mode = feature.core.modes![0]!;
    updateMeasureData(map, model);
    expect(lastKinds()).toEqual([]);
    mode.enter!();
    updateMeasureData(map, model);
    expect(lastKinds()).toEqual(["end"]);
    mode.leave!();
    updateMeasureData(map, model);
    expect(lastKinds()).toEqual([]);
    expect(setDataCalls.length).toBe(3);
  });
});

describe("the update effect survives the source-not-installed-yet race", () => {
  test("a move after the late install still reaches the source (regression: it used to go silent forever)", async () => {
    const { map, install, setDataCalls, lastKinds } = fakeMap();
    const { model, feature } = createMeasure(fakeSignalK());
    feature.core.modes![0]!.enter!(); // measuring: nothing is drawn outside the mode
    const [loaded, setLoaded] = createSignal(false);
    let dispose: () => void = () => {};

    createRoot((d) => {
      dispose = d;
      // The exact wiring `wireOverlays` (core/layers/overlay.ts) sets up for
      // every overlay's `update`.
      createEffect(() => {
        if (loaded()) updateMeasureData(map, model);
      });
    });

    // `map.on("load", () => { setLoaded(true); ensureOverlays(); })` — the
    // source is deliberately still uninstalled when this first live run
    // happens.
    setLoaded(true);
    await tick();
    expect(setDataCalls.length).toBe(0); // no source yet — nothing pushed

    // `ensureOverlays()` now adds the source.
    install();

    model.setZoom(12);
    model.move("to", { lng: 12.6, lat: 56.0 });
    await tick();

    // The bug: with the guard-before-read order, the effect's only-ever
    // "live" run (the `setLoaded(true)` above) never touched `a`/`b`/`leg`,
    // so it was never subscribed to them — this move would reach nobody and
    // `setDataCalls` would stay empty forever.
    expect(setDataCalls.length).toBeGreaterThan(0);
    // And it is the real leg, not a stale/partial push: both ends, the leg
    // line, and its label.
    expect([...new Set(lastKinds())].sort()).toEqual(["end", "label", "leg", "tick"]);

    dispose();
  });
});
